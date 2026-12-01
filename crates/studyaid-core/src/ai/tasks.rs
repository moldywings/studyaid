//! The AI jobs and their instructions. Every provider gets the same plain,
//! model-neutral instructions, and structured answers are checked before
//! they are used, so all models behave the same way from the app's side.

use std::collections::hash_map::DefaultHasher;
use std::collections::HashSet;
use std::hash::{Hash, Hasher};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::pricing::estimate_tokens;
use super::provider::{ChatRequest, Image};
use crate::questions::{Choice, Grade, Question, QuestionKind};

/// The largest request the app sends, in (estimated) tokens. Bigger material
/// has to be split by the user, so nothing is silently cut off.
pub const MAX_INPUT_TOKENS: u64 = 30_000;
pub const MAX_CARDS: u32 = 30;

/// Which model a job uses: the cheaper "fast" one or the stronger one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Tier {
    Fast,
    Smart,
}

pub fn fingerprint(task: &str, model: &str, req: &ChatRequest) -> u64 {
    let mut h = DefaultHasher::new();
    task.hash(&mut h);
    model.hash(&mut h);
    req.system.hash(&mut h);
    req.user.hash(&mut h);
    req.images.hash(&mut h);
    h.finish()
}

/// What one picture is counted as, on the high side. Providers charge
/// roughly 1,000 to 5,000 tokens for a photo depending on its size, and
/// the app shrinks photos to at most 1,600 pixels before sending them.
pub const IMAGE_TOKENS: u64 = 5_000;
/// Photos per request, and the largest photo accepted (base64 bytes).
pub const MAX_IMAGES: usize = 4;
pub const MAX_IMAGE_BYTES: usize = 6_000_000;

pub fn input_estimate(req: &ChatRequest) -> u64 {
    let schema = req
        .json_schema
        .as_ref()
        .map(|s| s.to_string())
        .unwrap_or_default();
    estimate_tokens(&req.system)
        + estimate_tokens(&req.user)
        + estimate_tokens(&schema)
        + IMAGE_TOKENS * req.images.len() as u64
}

pub fn check_size(req: &ChatRequest) -> Result<(), String> {
    if req.images.len() > MAX_IMAGES {
        return Err(format!("Send at most {MAX_IMAGES} photos at a time."));
    }
    if req.images.iter().any(|i| i.data.len() > MAX_IMAGE_BYTES) {
        return Err("That photo is too large. Try a smaller one.".into());
    }
    let n = input_estimate(req);
    if n > MAX_INPUT_TOKENS {
        Err(format!(
            "That's too much text for one request (about {} words; the limit is about {}). Select a smaller part and try again.",
            n * 3 / 4 / 1000 * 1000,
            MAX_INPUT_TOKENS * 3 / 4 / 1000 * 1000,
        ))
    } else {
        Ok(())
    }
}

pub fn test_request() -> ChatRequest {
    ChatRequest {
        system: "You are checking that a connection works. Reply with the single word OK.".into(),
        user: "Connection test.".into(),
        max_tokens: 512,
        json_schema: None,
        quick: true,
        images: vec![],
    }
}

// ---- Flashcards -----------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GeneratedCard {
    pub front: String,
    pub back: String,
}

fn cards_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "cards": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "front": {"type": "string"},
                        "back": {"type": "string"}
                    },
                    "required": ["front", "back"],
                    "additionalProperties": false
                }
            }
        },
        "required": ["cards"],
        "additionalProperties": false
    })
}

const CARDS_SYSTEM: &str = "You write flashcards for a student's spaced-repetition deck.

Write cards only from the material the student gives you. Each card tests one idea: a clear question or prompt on the front, and a short, complete answer on the back. Prefer understanding (why, how, what happens if) over trivia, and skip anything that isn't worth remembering. Don't repeat the same fact on two cards. Keep the student's terms and notation. Use Markdown, and LaTeX between $...$ (inline) or $$...$$ (display) for math.

Answer with JSON only, in exactly this shape:
{\"cards\": [{\"front\": \"...\", \"back\": \"...\"}]}";

pub fn cards_request(material: &str, topic: &str, count: u32) -> ChatRequest {
    let count = count.clamp(1, MAX_CARDS);
    ChatRequest {
        system: CARDS_SYSTEM.into(),
        user: format!(
            "Topic: {topic}\nWrite up to {count} flashcards from this material. Fewer is fine if the material is short.\n\n<material>\n{}\n</material>",
            material.trim()
        ),
        max_tokens: 1_500 + 350 * count,
        json_schema: Some(cards_schema()),
        quick: true,
        images: vec![],
    }
}

/// Some models wrap JSON in a Markdown code fence even when asked not to.
fn strip_fence(text: &str) -> &str {
    let t = text.trim();
    let Some(rest) = t.strip_prefix("```") else {
        return t;
    };
    let rest = rest.trim_start_matches(|c: char| c.is_ascii_alphabetic());
    rest.trim_end().strip_suffix("```").unwrap_or(rest).trim()
}

pub fn parse_cards(text: &str, max: u32) -> Result<Vec<GeneratedCard>, String> {
    #[derive(Deserialize)]
    struct Answer {
        cards: Vec<GeneratedCard>,
    }
    let answer: Answer = serde_json::from_str(strip_fence(text))
        .map_err(|e| format!("the answer wasn't valid card JSON ({e})"))?;
    let mut seen = HashSet::new();
    let cards: Vec<GeneratedCard> = answer
        .cards
        .into_iter()
        .map(|c| GeneratedCard {
            front: c.front.trim().to_string(),
            back: c.back.trim().to_string(),
        })
        .filter(|c| !c.front.is_empty() && !c.back.is_empty())
        .filter(|c| seen.insert(c.front.to_lowercase()))
        .take(max.clamp(1, MAX_CARDS) as usize)
        .collect();
    if cards.is_empty() {
        return Err("the answer had no usable cards".into());
    }
    Ok(cards)
}

// ---- Explain this ---------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExplainStyle {
    Simpler,
    Example,
    Analogy,
}

const EXPLAIN_SYSTEM: &str = "You help a student understand a passage from their own study material.

Be accurate and brief: a few short paragraphs at most. Build on what the student is reading rather than going off on tangents, and say so if the passage looks wrong or unclear. Use Markdown, and LaTeX between $...$ (inline) or $$...$$ (display) for math. Don't start with a preamble such as \"Sure\" or restate the question.";

pub fn explain_request(passage: &str, context: &str, style: ExplainStyle) -> ChatRequest {
    let ask = match style {
        ExplainStyle::Simpler => "Explain this passage in simpler words.",
        ExplainStyle::Example => {
            "Give a concrete worked example that shows what this passage means."
        }
        ExplainStyle::Analogy => {
            "Explain this passage with an everyday analogy, then say where the analogy breaks down."
        }
    };
    let context = context.trim();
    let context = if context.is_empty() {
        String::new()
    } else {
        format!("\n\nSurrounding text, for context:\n<context>\n{context}\n</context>")
    };
    ChatRequest {
        system: EXPLAIN_SYSTEM.into(),
        user: format!(
            "{ask}\n\n<passage>\n{}\n</passage>{context}",
            passage.trim()
        ),
        max_tokens: 3_000,
        json_schema: None,
        quick: true,
        images: vec![],
    }
}

// ---- Practice questions ---------------------------------------------------

pub const MAX_QUESTIONS: u32 = 20;

/// A question as the model writes it. It has the same fields as the
/// question editor, so the student can review and edit it before saving.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedQuestion {
    pub kind: QuestionKind,
    pub prompt: String,
    #[serde(default)]
    pub choices: Vec<Choice>,
    #[serde(default)]
    pub answer: String,
    #[serde(default)]
    pub explanation: String,
    #[serde(default)]
    pub variables: Vec<String>,
    #[serde(default)]
    pub conditions: Vec<String>,
    #[serde(default)]
    pub decimals: Option<u32>,
    #[serde(default)]
    pub unit: Option<String>,
}

fn questions_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "questions": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "kind": {"type": "string", "enum": ["multiple-choice", "true-false", "short-answer", "fill-blank", "template"]},
                        "prompt": {"type": "string"},
                        "choices": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {"text": {"type": "string"}, "correct": {"type": "boolean"}},
                                "required": ["text", "correct"],
                                "additionalProperties": false
                            }
                        },
                        "answer": {"type": "string"},
                        "explanation": {"type": "string"},
                        "variables": {"type": "array", "items": {"type": "string"}},
                        "conditions": {"type": "array", "items": {"type": "string"}},
                        "decimals": {"type": "integer"},
                        "unit": {"type": "string"}
                    },
                    "required": ["kind", "prompt", "choices", "answer", "explanation", "variables", "conditions", "decimals", "unit"],
                    "additionalProperties": false
                }
            }
        },
        "required": ["questions"],
        "additionalProperties": false
    })
}

const QUESTIONS_SYSTEM: &str = r#"You write practice questions for a student, from their own study material.

Write questions only from the material given. Each question tests one idea, has one defensible answer, and comes with a short explanation of why the answer is right (and, for multiple choice, why the tempting wrong choices are wrong). Prefer questions that check understanding and application over recall of trivia. Use Markdown, and LaTeX between $...$ (inline) or $$...$$ (display) for math.

Kinds, and which fields each uses (leave the others empty: "" or [] or 0):
- "multiple-choice": "choices" has 3 to 5 options with "correct": true on the right one (on several only if the question says "select all that apply"). Wrong options should be plausible.
- "true-false": "answer" is "True" or "False". Make about half of them false.
- "short-answer": "answer" is a model answer of one to three sentences that a grader can compare against.
- "fill-blank": the blank is written in "prompt" as {{answer}}, with accepted alternatives separated by |, as in "Cells divide by {{mitosis}}." Use short, unambiguous blanks.
- "template": a calculation problem whose numbers change each time it is shown.
  - In "prompt", write each changing number as a placeholder {{name}}. A placeholder can hold a formula, as in {{2*a}}.
  - "variables" lists one variable per item: "name: 2 to 20" (whole numbers), "name: 0.5 to 5 step 0.5", "name: one of 2, 3, 5", or a derived value "name = a * b".
  - "conditions" (optional) lists formulas that must hold, such as "b^2 - 4*a*c >= 0" or "a != b".
  - "answer" is a formula using the variables, such as "d / t".
  - "decimals" is how many decimal places the answer is checked to (0 for whole numbers). "unit" is the answer's unit, or "".
  - Formulas use + - * / ^ ( ), comparisons, and sqrt, abs, sin, cos, tan (radians), sind, cosd, tand (degrees), asin, acos, atan, ln, log10, log(x, base), exp, round(x, places), floor, ceil, min, max, gcd, lcm, pi and e.
  - Choose ranges that give sensible, realistic numbers, and add conditions to rule out impossible cases such as dividing by zero.
  - In "explanation", show the method using placeholders, as in "Speed = {{d}} / {{t}} = {{d/t}} km/h."

Answer with JSON only, in exactly this shape:
{"questions": [{"kind": "...", "prompt": "...", "choices": [{"text": "...", "correct": false}], "answer": "...", "explanation": "...", "variables": [], "conditions": [], "decimals": 0, "unit": ""}]}"#;

pub fn questions_request(
    material: &str,
    topic: &str,
    count: u32,
    kinds: &[QuestionKind],
) -> ChatRequest {
    let count = count.clamp(1, MAX_QUESTIONS);
    let mut kinds: Vec<&str> = kinds.iter().map(|k| k.id()).collect();
    if kinds.is_empty() {
        kinds = vec![
            "multiple-choice",
            "true-false",
            "short-answer",
            "fill-blank",
            "template",
        ];
    }
    let template_note = if kinds.contains(&"template") {
        " Use \"template\" only for problems that involve calculating a number."
    } else {
        ""
    };
    ChatRequest {
        system: QUESTIONS_SYSTEM.into(),
        user: format!(
            "Topic: {topic}\nWrite up to {count} practice questions from this material, mixing these kinds: {}.{template_note} Fewer is fine if the material is short.\n\n<material>\n{}\n</material>",
            kinds.join(", "),
            material.trim()
        ),
        max_tokens: 2_000 + 600 * count,
        json_schema: Some(questions_schema()),
        quick: true,
        images: vec![],
    }
}

/// Reads the model's questions and keeps only those the app can show and
/// mark, so a broken template never reaches the student.
pub fn parse_questions(text: &str, max: u32) -> Result<Vec<GeneratedQuestion>, String> {
    #[derive(Deserialize)]
    struct Answer {
        questions: Vec<GeneratedQuestion>,
    }
    let answer: Answer = serde_json::from_str(strip_fence(text))
        .map_err(|e| format!("the answer wasn't valid question JSON ({e})"))?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for mut q in answer.questions {
        q.prompt = q.prompt.trim().to_string();
        q.answer = q.answer.trim().to_string();
        q.explanation = q.explanation.trim().to_string();
        q.choices.retain(|c| !c.text.trim().is_empty());
        q.variables.retain(|v| !v.trim().is_empty());
        q.conditions.retain(|c| !c.trim().is_empty());
        q.unit = q.unit.filter(|u| !u.trim().is_empty());
        if q.kind != QuestionKind::Template {
            q.variables.clear();
            q.conditions.clear();
            q.decimals = None;
            q.unit = None;
        }
        if q.kind != QuestionKind::MultipleChoice {
            q.choices.clear();
        }
        if !seen.insert(q.prompt.to_lowercase()) {
            continue;
        }
        if Question::preview(&q).validate().is_ok() {
            out.push(q);
        }
        if out.len() >= max.clamp(1, MAX_QUESTIONS) as usize {
            break;
        }
    }
    if out.is_empty() {
        return Err("the answer had no usable questions".into());
    }
    Ok(out)
}

// ---- Grading --------------------------------------------------------------

/// One written answer to mark.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WrittenAnswer {
    pub question: String,
    /// The model answer, if the question has one.
    #[serde(default)]
    pub expected: String,
    pub given: String,
}

const GRADE_SYSTEM: &str = "You grade a student's answers to practice questions.

For each answer, decide how much of it is right, from 0 (wrong or blank) to 1 (fully right). Judge the meaning, not the wording: different phrasing, spelling slips and extra correct detail are fine. Compare against the model answer when there is one, but accept other correct answers too. An answer counts as correct when its score is 0.7 or more.

Write feedback to the student in one to three sentences: what was right, what was missing or wrong, and the key point to remember. Use Markdown, and LaTeX between $...$ for math.

Answer with JSON only, in exactly this shape, with one grade per answer in the same order:
{\"grades\": [{\"score\": 0.5, \"correct\": false, \"feedback\": \"...\"}]}";

fn grades_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "grades": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "score": {"type": "number"},
                        "correct": {"type": "boolean"},
                        "feedback": {"type": "string"}
                    },
                    "required": ["score", "correct", "feedback"],
                    "additionalProperties": false
                }
            }
        },
        "required": ["grades"],
        "additionalProperties": false
    })
}

/// Grades several written answers in one request.
pub fn grade_request(answers: &[WrittenAnswer]) -> ChatRequest {
    let mut user = format!("Grade these {} answers.\n", answers.len());
    for (i, a) in answers.iter().enumerate() {
        let expected = if a.expected.trim().is_empty() {
            "(none given)".to_string()
        } else {
            a.expected.trim().to_string()
        };
        user.push_str(&format!(
            "\n<answer number=\"{}\">\n<question>\n{}\n</question>\n<model_answer>\n{expected}\n</model_answer>\n<student_answer>\n{}\n</student_answer>\n</answer>\n",
            i + 1,
            a.question.trim(),
            a.given.trim(),
        ));
    }
    ChatRequest {
        system: GRADE_SYSTEM.into(),
        user,
        max_tokens: 1_000 + 500 * answers.len() as u32,
        json_schema: Some(grades_schema()),
        quick: false,
        images: vec![],
    }
}

fn clean_grade(score: f64, correct: bool, feedback: String) -> Grade {
    let score = if score.is_finite() {
        score.clamp(0.0, 1.0)
    } else {
        0.0
    };
    Grade {
        // Trust the score over the flag when they disagree.
        correct: Some((correct && score >= 0.5) || score >= 0.7),
        score,
        expected: String::new(),
        feedback: feedback.trim().to_string(),
    }
}

pub fn parse_grades(text: &str, count: usize) -> Result<Vec<Grade>, String> {
    #[derive(Deserialize)]
    struct One {
        score: f64,
        correct: bool,
        #[serde(default)]
        feedback: String,
    }
    #[derive(Deserialize)]
    struct Answer {
        grades: Vec<One>,
    }
    let answer: Answer = serde_json::from_str(strip_fence(text))
        .map_err(|e| format!("the answer wasn't valid grading JSON ({e})"))?;
    if answer.grades.len() != count {
        return Err(format!(
            "expected {count} grades but got {}",
            answer.grades.len()
        ));
    }
    Ok(answer
        .grades
        .into_iter()
        .map(|g| clean_grade(g.score, g.correct, g.feedback))
        .collect())
}

const PHOTO_SYSTEM: &str = "You grade a photo of a student's handwritten work on one problem.

First read the work in the photo and write it out (\"transcription\"), using LaTeX between $...$ for math. Then check every step, not just the final answer. Score from 0 to 1: full marks need a correct method and a correct final answer; give partial credit for a sound method with a slip, and little for a right answer with no valid working. An answer counts as correct when its score is 0.7 or more.

In \"feedback\", speak to the student in a few sentences: name the first step that goes wrong (if any) and why, and what the correct step is. If the photo is unreadable or shows a different problem, say so and score 0.

Answer with JSON only, in exactly this shape:
{\"transcription\": \"...\", \"score\": 0.5, \"correct\": false, \"feedback\": \"...\"}";

fn photo_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "transcription": {"type": "string"},
            "score": {"type": "number"},
            "correct": {"type": "boolean"},
            "feedback": {"type": "string"}
        },
        "required": ["transcription", "score", "correct", "feedback"],
        "additionalProperties": false
    })
}

/// Grades handwritten working from one or more photos.
pub fn photo_grade_request(question: &str, expected: &str, images: Vec<Image>) -> ChatRequest {
    let expected = if expected.trim().is_empty() {
        "(none given)".to_string()
    } else {
        expected.trim().to_string()
    };
    ChatRequest {
        system: PHOTO_SYSTEM.into(),
        user: format!(
            "<question>\n{}\n</question>\n<correct_answer>\n{expected}\n</correct_answer>\nThe student's working is in the attached photo{}.",
            question.trim(),
            if images.len() > 1 { "s, in order" } else { "" },
        ),
        max_tokens: 4_000,
        json_schema: Some(photo_schema()),
        quick: false,
        images,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoGrade {
    pub transcription: String,
    #[serde(flatten)]
    pub grade: Grade,
}

pub fn parse_photo_grade(text: &str) -> Result<PhotoGrade, String> {
    #[derive(Deserialize)]
    struct Answer {
        #[serde(default)]
        transcription: String,
        score: f64,
        correct: bool,
        #[serde(default)]
        feedback: String,
    }
    let a: Answer = serde_json::from_str(strip_fence(text))
        .map_err(|e| format!("the answer wasn't valid grading JSON ({e})"))?;
    Ok(PhotoGrade {
        transcription: a.transcription.trim().to_string(),
        grade: clean_grade(a.score, a.correct, a.feedback),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cards_with_or_without_a_fence() {
        let plain = r#"{"cards":[{"front":"Q1","back":"A1"},{"front":" q1 ","back":"dup"},{"front":"","back":"x"},{"front":"Q2","back":"A2"}]}"#;
        let cards = parse_cards(plain, 10).unwrap();
        assert_eq!(cards.len(), 2);
        assert_eq!(
            cards[1],
            GeneratedCard {
                front: "Q2".into(),
                back: "A2".into()
            }
        );

        let fenced = format!("```json\n{plain}\n```");
        assert_eq!(parse_cards(&fenced, 1).unwrap().len(), 1);

        assert!(parse_cards("Sure! Here are cards", 5).is_err());
        assert!(parse_cards(r#"{"cards":[]}"#, 5).is_err());
    }

    #[test]
    fn card_request_scales_its_output_limit() {
        let r = cards_request("Mitosis has four phases.", "Cell Biology", 10);
        assert_eq!(r.max_tokens, 5_000);
        assert!(r.user.contains("up to 10 flashcards"));
        assert!(r.json_schema.is_some());
        assert_eq!(
            cards_request("x", "t", 500).max_tokens,
            1_500 + 350 * MAX_CARDS
        );
    }

    #[test]
    fn generated_questions_are_checked_before_use() {
        let text = r#"{"questions":[
            {"kind":"multiple-choice","prompt":"Which is a vector?","choices":[{"text":"Speed","correct":false},{"text":"Velocity","correct":true}],"answer":"","explanation":"Direction.","variables":["junk"],"conditions":[],"decimals":0,"unit":"x"},
            {"kind":"multiple-choice","prompt":"No right choice","choices":[{"text":"A","correct":false},{"text":"B","correct":false}],"answer":"","explanation":"","variables":[],"conditions":[],"decimals":0,"unit":""},
            {"kind":"template","prompt":"A car goes {{d}} km in {{t}} h. Speed?","choices":[],"answer":"d / t","explanation":"{{d}}/{{t}}","variables":["d: 60 to 300 step 10","t: 2 to 5"],"conditions":[],"decimals":1,"unit":"km/h"},
            {"kind":"template","prompt":"Broken {{x}}","choices":[],"answer":"x / y","explanation":"","variables":["x: 1 to 5"],"conditions":[],"decimals":0,"unit":""},
            {"kind":"fill-blank","prompt":"Cells divide by {{mitosis}}.","choices":[],"answer":"","explanation":"","variables":[],"conditions":[],"decimals":0,"unit":""},
            {"kind":"true-false","prompt":"which is a vector?","choices":[],"answer":"True","explanation":"","variables":[],"conditions":[],"decimals":0,"unit":""}
        ]}"#;
        let qs = parse_questions(text, 10).unwrap();
        let prompts: Vec<&str> = qs.iter().map(|q| q.prompt.as_str()).collect();
        assert_eq!(
            prompts,
            vec![
                "Which is a vector?",
                "A car goes {{d}} km in {{t}} h. Speed?",
                "Cells divide by {{mitosis}}."
            ]
        );
        // Fields that don't belong to a kind are cleared.
        assert!(qs[0].variables.is_empty() && qs[0].unit.is_none());
        assert_eq!(qs[1].decimals, Some(1));
        assert_eq!(qs[1].unit.as_deref(), Some("km/h"));
        assert_eq!(parse_questions(text, 1).unwrap().len(), 1);
        assert!(parse_questions(r#"{"questions":[]}"#, 5).is_err());

        let r = questions_request(
            "Speed is distance over time.",
            "Motion",
            50,
            &[QuestionKind::MultipleChoice],
        );
        assert!(r.user.contains("up to 20 practice questions"));
        assert!(r.user.contains("multiple-choice") && !r.user.contains("template"));
        assert_eq!(r.max_tokens, 2_000 + 600 * MAX_QUESTIONS);
    }

    #[test]
    fn grades_are_read_and_kept_in_range() {
        let answers = vec![
            WrittenAnswer {
                question: "Q1".into(),
                expected: "A1".into(),
                given: "a1".into(),
            },
            WrittenAnswer {
                question: "Q2".into(),
                expected: String::new(),
                given: "?".into(),
            },
        ];
        let r = grade_request(&answers);
        assert!(r.user.contains("<answer number=\"2\">") && r.user.contains("(none given)"));
        assert!(!r.quick);
        let g = parse_grades(r#"{"grades":[{"score":1.4,"correct":true,"feedback":" Good. "},{"score":0.8,"correct":false,"feedback":"Mostly."}]}"#, 2).unwrap();
        assert_eq!(g[0].score, 1.0);
        assert_eq!(g[0].correct, Some(true));
        assert_eq!(g[0].feedback, "Good.");
        assert_eq!(
            g[1].correct,
            Some(true),
            "a high score counts even if the flag says no"
        );
        assert!(parse_grades(r#"{"grades":[]}"#, 2).is_err());

        let img = Image {
            media_type: "image/jpeg".into(),
            data: "QUJD".into(),
        };
        let p = photo_grade_request("Solve x^2 = 4", "x = ±2", vec![img.clone(), img]);
        assert_eq!(p.images.len(), 2);
        assert!(p.user.contains("photos, in order"));
        assert_eq!(
            input_estimate(&p),
            input_estimate(&ChatRequest {
                images: vec![],
                ..p.clone()
            }) + 2 * IMAGE_TOKENS
        );
        let pg = parse_photo_grade(
            r#"{"transcription":"x = 2","score":0.5,"correct":true,"feedback":"Missed -2."}"#,
        )
        .unwrap();
        assert_eq!(pg.grade.correct, Some(true));
        assert_eq!(pg.transcription, "x = 2");
        let too_many = ChatRequest {
            images: vec![
                Image {
                    media_type: "image/png".into(),
                    data: String::new()
                };
                MAX_IMAGES + 1
            ],
            ..Default::default()
        };
        assert!(check_size(&too_many).is_err());
    }

    #[test]
    fn oversized_requests_are_refused_not_truncated() {
        let big = "lorem ipsum ".repeat(10_000);
        assert!(check_size(&cards_request(&big, "t", 5)).is_err());
        assert!(check_size(&cards_request("small", "t", 5)).is_ok());
    }

    #[test]
    fn fingerprints_differ_by_content() {
        let a = explain_request("a", "", ExplainStyle::Simpler);
        let b = explain_request("b", "", ExplainStyle::Simpler);
        assert_ne!(
            fingerprint("explain", "m", &a),
            fingerprint("explain", "m", &b)
        );
        assert_eq!(
            fingerprint("explain", "m", &a),
            fingerprint("explain", "m", &a.clone())
        );
    }
}
