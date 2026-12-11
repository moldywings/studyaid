//! The AI jobs and their instructions. Every provider gets the same plain,
//! model-neutral instructions, and structured answers are checked before
//! they are used, so all models behave the same way from the app's side.

use std::collections::hash_map::DefaultHasher;
use std::collections::HashSet;
use std::hash::{Hash, Hasher};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::graphs;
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
/// Pictures per request (pages of a scanned exam, or photos of working),
/// and the largest picture accepted (base64 bytes).
pub const MAX_IMAGES: usize = 20;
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
        return Err(format!("Send at most {MAX_IMAGES} pages or photos at a time."));
    }
    if req.images.iter().any(|i| i.data.len() > MAX_IMAGE_BYTES) {
        return Err("That photo is too large. Try a smaller one.".into());
    }
    // Pictures are limited by count above; this limits the text.
    let n = input_estimate(req) - IMAGE_TOKENS * req.images.len() as u64;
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
        system: graphs::with_guide(CARDS_SYSTEM),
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
        system: graphs::with_guide(EXPLAIN_SYSTEM),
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

Write questions only from the material given. Each question tests one idea, has one defensible answer, and comes with a short explanation of why the answer is right (and, for multiple choice, why the tempting wrong choices are wrong). Prefer questions that check understanding and application over recall of trivia. Where the material involves graphs of functions or data (slopes, intercepts, shapes, trends), include questions that show a drawn graph to read or interpret. Use Markdown, and LaTeX between $...$ (inline) or $$...$$ (display) for math.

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
        system: graphs::with_guide(QUESTIONS_SYSTEM),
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

/// Trims a question's fields and empties the ones its kind doesn't use.
fn clean_question(q: &mut GeneratedQuestion) {
    q.prompt = q.prompt.trim().to_string();
    q.answer = q.answer.trim().to_string();
    q.explanation = q.explanation.trim().to_string();
    q.choices.retain(|c| !c.text.trim().is_empty());
    q.variables.retain(|v| !v.trim().is_empty());
    q.conditions.retain(|c| !c.trim().is_empty());
    q.unit = q.unit.take().filter(|u| !u.trim().is_empty());
    if q.kind != QuestionKind::Template {
        q.variables.clear();
        q.conditions.clear();
        q.decimals = None;
        q.unit = None;
    }
    if q.kind != QuestionKind::MultipleChoice {
        q.choices.clear();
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
        clean_question(&mut q);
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

// ---- Uploaded exams -------------------------------------------------------

/// Most questions read from one exam.
pub const MAX_EXAM_QUESTIONS: usize = 150;

/// A question read from an uploaded exam, with its number on the paper and
/// the topic it tests ("" when none fits).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExamQuestion {
    #[serde(default)]
    pub number: String,
    #[serde(default)]
    pub topic: String,
    /// For graded work: what the student wrote, as it appears on the paper.
    #[serde(default)]
    pub my_answer: String,
    /// For graded work: marks given and marks possible, when shown.
    #[serde(default)]
    pub earned: Option<f64>,
    #[serde(default)]
    pub possible: Option<f64>,
    /// For graded work: the grader's comments.
    #[serde(default)]
    pub feedback: String,
    /// For graded work: why marks were lost, in plain words ("" if none were).
    #[serde(default)]
    pub why: String,
    /// For graded work marked against an earlier exam: the number of the
    /// question there that this is ("" when it isn't one of them). Such a
    /// problem isn't copied; its result is recorded against that question.
    #[serde(default)]
    pub same_as: String,
    #[serde(flatten)]
    pub question: GeneratedQuestion,
}

/// A question from an exam uploaded earlier, used as a graded paper's
/// answer key.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyQuestion {
    pub number: String,
    pub prompt: String,
    #[serde(default)]
    pub answer: String,
}

/// Key questions are cut to about this many characters in all.
const KEY_QUESTION_CHARS: usize = 30_000;

/// Text from the exam paper or its answer key. Scanned pages are sent as
/// pictures; the text says where they go.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExamPart {
    pub text: String,
    #[serde(default)]
    pub images: Vec<Image>,
}

fn exam_schema(graded: bool) -> Value {
    let mut schema = questions_schema();
    let item = &mut schema["properties"]["questions"]["items"];
    item["properties"]["number"] = json!({"type": "string"});
    item["properties"]["topic"] = json!({"type": "string"});
    if graded {
        item["properties"]["myAnswer"] = json!({"type": "string"});
        item["properties"]["earned"] = json!({"type": "number"});
        item["properties"]["possible"] = json!({"type": "number"});
        item["properties"]["feedback"] = json!({"type": "string"});
        item["properties"]["why"] = json!({"type": "string"});
        item["properties"]["sameAs"] = json!({"type": "string"});
    }
    let required = item["required"].as_array_mut().expect("required is a list");
    if graded {
        for k in ["sameAs", "why", "feedback", "possible", "earned", "myAnswer"] {
            required.insert(0, json!(k));
        }
    }
    required.insert(0, json!("topic"));
    required.insert(0, json!("number"));
    schema
}

const GRADED_SYSTEM: &str = r#"

This paper is the student's own work, already graded by their teacher: their answers, the teacher's marks, score and comments are on it. Don't grade it again. The point is to find out which problems the student got wrong and why, so their weak areas can be found. For each problem, also report:
- "myAnswer": what the student wrote, briefly (their final answer and the key step), or "" if they left it blank.
- "earned" and "possible": the marks the teacher gave and what the problem was worth, as numbers, read from the paper (a tick with no number is full marks; a cross or a correction with no number is 0). A problem with no mark at all counts as right. If the paper shows marks but not per problem, use 1 for "possible", and 1 or 0 for "earned" from the ticks and crosses. Use -1 for both only if you can't tell at all.
- "feedback": the teacher's comments on that problem, copied, or "".
- "why": for a problem that lost marks, one or two plain sentences on what went wrong (the mistake or misunderstanding, such as "Forgot the chain rule on the inner function" or "Sign error when moving terms"), from the teacher's marks and comments and the correct answer. "" if it got full marks.
- "sameAs": "" unless the problems from an earlier exam are listed below (see there).
"answer" and "explanation" are still the correct answer and why, from the key or the teacher's corrections, not the student's answer."#;

const SAME_AS_SYSTEM: &str = r#"

The answer key is an exam the student uploaded earlier; its problems are listed in <key_questions>, each with its number. For each problem on the graded paper that is one of those (the same problem, even if worded or numbered a little differently), set "sameAs" to that problem's number in <key_questions>, and leave "prompt", "answer" and "explanation" empty and "kind" as "short-answer": it isn't copied again, and its result is recorded against the earlier problem. Only problems that aren't in <key_questions> get "sameAs" "" and the full question."#;

const EXAM_SYSTEM: &str = r#"You turn a student's exam or quiz, and its answer key, into questions for their study app, so they can take it again and have it graded.

Copy every question on the paper, in order. Keep the wording, numbers and choices as printed; fix only obvious scanning errors. Make one entry for each part that has its own answer, numbered as on the paper ("3", "3b", "4ii"). When parts share a setup (a passage, table or scenario), repeat what each part needs in its prompt. If a question shows a graph of functions or a chart of data, redraw it with a "plot" or "chart" block (see "Drawing graphs and charts" below), reading the functions, points and axis ranges off the paper as closely as you can. If it depends on any other diagram or picture you can't reproduce, describe what it shows in the prompt, in square brackets. Leave out instructions to the candidate, mark allocations and blank answer lines.

Take each answer from the answer key, matched by question number. If the key has no answer for a question, or there is no key, work out the answer yourself and begin the explanation with "Not in the answer key." Keep explanations short: why the answer is right, using the key's working when it shows some.

Kinds, and which fields each uses (leave the others empty: "" or [] or 0):
- "multiple-choice": "choices" as printed and in the same order, without their letters, with "correct": true on the right one (on several only if the question asks for more than one).
- "true-false": "answer" is "True" or "False".
- "fill-blank": the blank is written in "prompt" as {{answer}}, with accepted alternatives separated by |.
- "template": a question whose answer is one number. "answer" is that number, or a plain calculation such as 3/4; "variables" and "conditions" stay empty; "decimals" is how many decimal places it should be checked to (0 for whole numbers); "unit" is its unit, or "".
- "short-answer": anything else, such as an explanation, a proof, several values or a multi-step answer. "answer" is the model answer from the key, including the key's working.

"topic" is the topic from the list that the question tests, copied exactly, or "" if none fits.

Use Markdown, and LaTeX between $...$ (inline) or $$...$$ (display) for math.

Answer with JSON only, in exactly this shape:
{"questions": [{"number": "1", "topic": "...", "kind": "...", "prompt": "...", "choices": [{"text": "...", "correct": false}], "answer": "...", "explanation": "...", "variables": [], "conditions": [], "decimals": 0, "unit": ""}]}"#;

/// Reads an uploaded exam and its answer key into questions. `topics` are
/// the topics a question can be filed under.
pub fn exam_request(
    owner: &str,
    topics: &[String],
    paper: ExamPart,
    key: Option<ExamPart>,
    graded: bool,
    existing: &[KeyQuestion],
) -> ChatRequest {
    let topic_list = if topics.is_empty() {
        format!("- {owner}")
    } else {
        topics.iter().map(|t| format!("- {t}")).collect::<Vec<_>>().join("\n")
    };
    let (paper_pics, key_pics) = (paper.images.len(), key.as_ref().map_or(0, |k| k.images.len()));
    let key_text = match &key {
        Some(k) if !k.text.trim().is_empty() || !k.images.is_empty() => k.text.trim().to_string(),
        _ if graded && !existing.is_empty() => "(The answer key is the earlier exam in <key_questions>.)".to_string(),
        _ => "(No answer key was uploaded. If the paper itself shows answers, use those.)".to_string(),
    };
    let same_as = graded && !existing.is_empty();
    let mut user = format!(
        "This exam belongs to the topic {owner}. Its topics:\n{topic_list}\n\n<exam_paper>\n{}\n</exam_paper>\n\n<answer_key>\n{key_text}\n</answer_key>\n",
        paper.text.trim(),
    );
    if same_as {
        let mut listed = String::new();
        for q in existing {
            let line = format!(
                "[{}] {}\nAnswer: {}\n\n",
                q.number.trim(),
                q.prompt.trim(),
                q.answer.trim()
            );
            if listed.len() + line.len() > KEY_QUESTION_CHARS {
                listed.push_str("[The rest are left out.]\n");
                break;
            }
            listed.push_str(&line);
        }
        user.push_str(&format!("\n<key_questions>\n{}</key_questions>\n", listed));
    }
    if paper_pics + key_pics > 0 {
        user.push_str(&format!(
            "\nScanned pages and photos are attached as pictures, in order: {}. The text says where each one goes (\"paper picture 2\" is the second picture from the paper).\n",
            [
                (paper_pics, "from the exam paper"),
                (key_pics, "from the answer key"),
            ]
            .iter()
            .filter(|(n, _)| *n > 0)
            .map(|(n, what)| format!("{n} {what}"))
            .collect::<Vec<_>>()
            .join(", then ")
        ));
    }
    let mut images = paper.images;
    images.extend(key.map(|k| k.images).unwrap_or_default());
    let exam = graphs::with_guide(EXAM_SYSTEM);
    let system = if same_as {
        format!("{exam}{GRADED_SYSTEM}{SAME_AS_SYSTEM}")
    } else if graded {
        format!("{exam}{GRADED_SYSTEM}")
    } else {
        exam
    };
    ChatRequest {
        system,
        user,
        max_tokens: 16_000,
        json_schema: Some(exam_schema(graded)),
        quick: false,
        images,
    }
}

/// Reads the model's exam questions. Unlike generated questions, none are
/// dropped for being imperfect: one that can't be marked automatically
/// becomes a short-answer question, since the student reviews them all.
pub fn parse_exam_questions(text: &str, topics: &[String], existing: &[KeyQuestion]) -> Result<Vec<ExamQuestion>, String> {
    #[derive(Deserialize)]
    struct Answer {
        questions: Vec<ExamQuestion>,
    }
    let answer: Answer = serde_json::from_str(strip_fence(text))
        .map_err(|e| format!("the answer wasn't valid question JSON ({e})"))?;
    let mut out = Vec::new();
    for mut e in answer.questions.into_iter().take(MAX_EXAM_QUESTIONS) {
        // A problem from the earlier exam keeps only its result.
        let same = e.same_as.trim().trim_end_matches(['.', ')']).trim().to_string();
        e.same_as = existing
            .iter()
            .find(|k| k.number.trim().eq_ignore_ascii_case(&same))
            .map(|k| k.number.clone())
            .unwrap_or_default();
        e.why = e.why.trim().to_string();
        if !e.same_as.is_empty() {
            e.number = e.number.trim().trim_end_matches(['.', ')']).trim().to_string();
            e.my_answer = e.my_answer.trim().to_string();
            e.feedback = e.feedback.trim().to_string();
            check_marks(&mut e);
            let t = e.topic.trim().trim_matches('/');
            e.topic = topics.iter().find(|x| x.as_str() == t).cloned().unwrap_or_default();
            out.push(e);
            continue;
        }
        let q = &mut e.question;
        // Exam questions keep the paper's numbers.
        q.variables.clear();
        q.conditions.clear();
        clean_question(q);
        if q.prompt.is_empty() {
            continue;
        }
        if Question::preview(q).validate().is_err() {
            if q.kind == QuestionKind::MultipleChoice {
                let letters = "ABCDEFGHIJ".chars();
                let listed: Vec<String> = q
                    .choices
                    .iter()
                    .zip(letters)
                    .map(|(c, l)| format!("{l}. {}", c.text))
                    .collect();
                if q.answer.is_empty() {
                    q.answer = q
                        .choices
                        .iter()
                        .filter(|c| c.correct)
                        .map(|c| c.text.clone())
                        .collect::<Vec<_>>()
                        .join("; ");
                }
                if !listed.is_empty() {
                    q.prompt = format!("{}\n\n{}", q.prompt, listed.join("\n"));
                }
            } else if q.kind == QuestionKind::FillBlank {
                q.prompt = q.prompt.replace("{{", "").replace("}}", "");
            }
            q.kind = QuestionKind::ShortAnswer;
            clean_question(q);
        }
        e.number = e.number.trim().trim_end_matches(['.', ')']).trim().to_string();
        e.my_answer = e.my_answer.trim().to_string();
        e.feedback = e.feedback.trim().to_string();
        check_marks(&mut e);
        let t = e.topic.trim().trim_matches('/');
        e.topic = topics.iter().find(|x| x.as_str() == t).cloned().unwrap_or_default();
        out.push(e);
    }
    if out.is_empty() {
        return Err("no questions were found in the exam".into());
    }
    // Numbers as the paper has them, but in one tidy form, none missing.
    let mut numbers: Vec<String> = out.iter().map(|e| e.number.clone()).collect();
    crate::exams::tidy_numbers(&mut numbers);
    for (e, n) in out.iter_mut().zip(numbers) {
        e.number = n;
    }
    Ok(out)
}

/// Keeps marks only when both make sense.
fn check_marks(e: &mut ExamQuestion) {
    match (e.earned, e.possible) {
        (Some(got), Some(of)) if of > 0.0 && got >= 0.0 && got.is_finite() && of.is_finite() => {
            e.earned = Some(got.min(of));
        }
        _ => {
            e.earned = None;
            e.possible = None;
        }
    }
}

// ---- New problems modeled on past exams -----------------------------------

/// Most new problems written in one request.
pub const MAX_MODELED: u32 = 20;
/// Example problems are cut to about this many characters in all.
const MODELED_EXAMPLE_CHARS: usize = 40_000;

/// A problem from one of the student's uploaded or past exams, shown to the
/// model as an example to write new problems like.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExampleQuestion {
    /// Where it's from, such as "Midterm 2025, question 3".
    pub label: String,
    pub topic: String,
    pub kind: QuestionKind,
    pub prompt: String,
    #[serde(default)]
    pub answer: String,
}

const MODELED_SYSTEM: &str = r#"You write new exam problems for a student, closely modeled on problems from their real exams (past exams, their own quizzes and graded work), so practice exams feel like the real thing.

You get example problems, numbered. For each new problem, take one example as its model: keep the kind of question, its structure, the skill it tests, its difficulty and the style of its wording, but change the specifics (the numbers, functions, substances, objects or scenario) so it is a genuinely new problem, not a copy. Spread the new problems over the examples and their topics; base at most two new problems on the same example. Every problem needs a correct answer and a short explanation that shows the method.

Write each problem as it would appear on an exam: don't mention in the problem, answer or explanation that it is modeled on, adapted from or taken from a past exam or example (the app shows where it came from after it's graded).

Set "number" to the number of the example it's modeled on, and "topic" to that example's topic, copied exactly from the list of topics.

When an example has a graph or chart (a "plot" or "chart" block, or a graph described in words or [brackets]), the new problem draws its own graph with a block, changed to match its new specifics; never describe it in words.

When a problem is a calculation with a single numeric answer, prefer "template", so its numbers change each time it is practised. Otherwise use the example's own kind.

"#;

/// Asks for `count` new problems modeled on `examples`, filed under
/// `topics`.
pub fn modeled_request(examples: &[ExampleQuestion], topics: &[String], count: u32) -> ChatRequest {
    let count = count.clamp(1, MAX_MODELED);
    let kinds_at = QUESTIONS_SYSTEM.find("Kinds, and which fields").unwrap_or(0);
    let kinds_end = QUESTIONS_SYSTEM.find("Answer with JSON only").unwrap_or(QUESTIONS_SYSTEM.len());
    let system = graphs::with_guide(&format!(
        "{MODELED_SYSTEM}{}Answer with JSON only, in exactly this shape:\n{{\"questions\": [{{\"number\": \"1\", \"topic\": \"...\", \"kind\": \"...\", \"prompt\": \"...\", \"choices\": [{{\"text\": \"...\", \"correct\": false}}], \"answer\": \"...\", \"explanation\": \"...\", \"variables\": [], \"conditions\": [], \"decimals\": 0, \"unit\": \"\"}}]}}",
        &QUESTIONS_SYSTEM[kinds_at..kinds_end]
    ));
    let mut used = 0;
    let mut shown = Vec::new();
    for (i, e) in examples.iter().enumerate() {
        let answer = if e.answer.trim().is_empty() {
            String::new()
        } else {
            format!("\nAnswer: {}", e.answer.trim())
        };
        let block = format!(
            "<example number=\"{}\" topic=\"{}\" kind=\"{}\" from=\"{}\">\n{}{answer}\n</example>",
            i + 1,
            e.topic.trim_matches('/'),
            e.kind.id(),
            e.label.replace('"', "'"),
            e.prompt.trim()
        );
        if used + block.len() > MODELED_EXAMPLE_CHARS && !shown.is_empty() {
            break;
        }
        used += block.len();
        shown.push(block);
    }
    let topic_list = topics
        .iter()
        .map(|t| format!("- {}", t.trim_matches('/')))
        .collect::<Vec<_>>()
        .join("\n");
    ChatRequest {
        system,
        user: format!(
            "Topics:\n{topic_list}\n\nWrite {count} new problems modeled on these examples.\n\n{}",
            shown.join("\n\n")
        ),
        max_tokens: 2_000 + 700 * count,
        json_schema: Some(exam_schema(false)),
        quick: false,
        images: vec![],
    }
}

/// Reads the new problems, keeping only those the app can show and mark.
/// `number` stays the example each was modeled on ("" if unknown).
pub fn parse_modeled(text: &str, topics: &[String], examples: usize, max: u32) -> Result<Vec<ExamQuestion>, String> {
    #[derive(Deserialize)]
    struct Answer {
        questions: Vec<ExamQuestion>,
    }
    let answer: Answer = serde_json::from_str(strip_fence(text))
        .map_err(|e| format!("the answer wasn't valid question JSON ({e})"))?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for mut e in answer.questions {
        clean_question(&mut e.question);
        if !seen.insert(e.question.prompt.to_lowercase()) {
            continue;
        }
        if Question::preview(&e.question).validate().is_err() {
            continue;
        }
        let n = e.number.trim().trim_end_matches(['.', ')']).trim();
        e.number = n
            .parse::<usize>()
            .ok()
            .filter(|&n| n >= 1 && n <= examples)
            .map(|n| n.to_string())
            .unwrap_or_default();
        let t = e.topic.trim().trim_matches('/');
        e.topic = topics.iter().find(|x| x.as_str() == t).cloned().unwrap_or_default();
        e.my_answer.clear();
        e.feedback.clear();
        e.earned = None;
        e.possible = None;
        out.push(e);
        if out.len() >= max.clamp(1, MAX_MODELED) as usize {
            break;
        }
    }
    if out.is_empty() {
        return Err("the answer had no usable problems".into());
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

    #[test]
    fn exam_request_lists_topics_and_pictures() {
        let topics = vec!["Biology/Cells".to_string(), "Biology/Genetics".to_string()];
        let pic = Image { media_type: "image/jpeg".into(), data: "abc".into() };
        let req = exam_request(
            "Biology",
            &topics,
            ExamPart { text: "1. What is a cell?\n[page 2 is a picture]".into(), images: vec![pic.clone()] },
            Some(ExamPart { text: "1. The unit of life".into(), images: vec![pic.clone(), pic] }),
            false,
            &[],
        );
        assert!(req.user.contains("- Biology/Genetics"));
        assert!(req.user.contains("<answer_key>\n1. The unit of life"));
        assert!(req.user.contains("1 from the exam paper, then 2 from the answer key"));
        assert_eq!(req.images.len(), 3);
        assert!(check_size(&req).is_ok());
        let schema = req.json_schema.unwrap();
        assert_eq!(schema["properties"]["questions"]["items"]["required"][0], "number");
        assert!(schema["properties"]["questions"]["items"]["properties"].get("earned").is_none());
        assert!(!req.system.contains("already graded"));

        let no_key = exam_request("Biology", &[], ExamPart { text: "Q".into(), images: vec![] }, None, false, &[]);
        assert!(no_key.user.contains("No answer key was uploaded"));
        assert!(no_key.user.contains("- Biology"));

        let graded = exam_request("Biology", &[], ExamPart { text: "Q".into(), images: vec![] }, None, true, &[]);
        assert!(graded.system.contains("already graded"));
        assert!(graded.system.contains("Don't grade it again"));
        assert!(!graded.system.contains("<key_questions>"));
        let items = &graded.json_schema.unwrap()["properties"]["questions"]["items"];
        assert_eq!(items["properties"]["earned"]["type"], "number");
        assert!(items["required"].as_array().unwrap().contains(&json!("myAnswer")));
        assert!(items["required"].as_array().unwrap().contains(&json!("why")));

        // Marked against an earlier exam: its problems are listed, not copied.
        let key = vec![KeyQuestion { number: "2".into(), prompt: "Differentiate $x^2$".into(), answer: "$2x$".into() }];
        let against = exam_request("Math", &[], ExamPart { text: "Q".into(), images: vec![] }, None, true, &key);
        assert!(against.user.contains("<key_questions>\n[2] Differentiate $x^2$\nAnswer: $2x$"));
        assert!(against.user.contains("The answer key is the earlier exam"));
        assert!(against.system.contains("\"sameAs\" to that problem's number"));
        let text = r#"{"questions":[
            {"number":"1","topic":"","sameAs":"2.","myAnswer":"x","earned":0,"possible":2,"feedback":"no","why":"Forgot the power rule.","kind":"short-answer","prompt":"","choices":[],"answer":"","explanation":"","variables":[],"conditions":[],"decimals":0,"unit":""},
            {"number":"2","topic":"","sameAs":"9","myAnswer":"","earned":1,"possible":1,"feedback":"","why":"","kind":"short-answer","prompt":"New one","choices":[],"answer":"a","explanation":"","variables":[],"conditions":[],"decimals":0,"unit":""}]}"#;
        let qs = parse_exam_questions(text, &[], &key).unwrap();
        assert_eq!(qs.len(), 2);
        assert_eq!(qs[0].same_as, "2");
        assert_eq!(qs[0].why, "Forgot the power rule.");
        assert_eq!(qs[1].same_as, "", "an unknown number is a new problem");
        assert_eq!(qs[1].question.prompt, "New one");
    }

    #[test]
    fn modeled_problems_follow_the_examples() {
        let ex = |label: &str, topic: &str, prompt: &str| ExampleQuestion {
            label: label.into(),
            topic: topic.into(),
            kind: QuestionKind::ShortAnswer,
            prompt: prompt.into(),
            answer: "2x".into(),
        };
        let examples = vec![
            ex("Midterm, question 1", "Calc/Derivatives", "Differentiate $x^2$."),
            ex("Quiz \"3\", question 2", "Calc/Limits", "Find $\\lim_{x\\to 0} \\frac{\\sin x}{x}$."),
        ];
        let topics = vec!["Calc/Derivatives".to_string(), "Calc/Limits".to_string()];
        let req = modeled_request(&examples, &topics, 50);
        assert!(req.user.contains("Write 20 new problems"));
        assert!(req.user.contains(r#"<example number="2" topic="Calc/Limits" kind="short-answer" from="Quiz '3', question 2">"#));
        assert!(req.user.contains("Answer: 2x"));
        assert!(req.system.contains("Kinds, and which fields") && req.system.contains("\"number\": \"1\""));
        assert!(!req.system.contains("from their own study material"));
        assert!(check_size(&req).is_ok());

        let text = r#"{"questions":[
          {"number":"1","topic":"Calc/Derivatives","kind":"short-answer","prompt":"Differentiate $x^3$.","choices":[],"answer":"3x^2","explanation":"Power rule.","variables":[],"conditions":[],"decimals":0,"unit":""},
          {"number":"9","topic":"Elsewhere","kind":"template","prompt":"Slope of {{a}}x at any point?","choices":[],"answer":"a","explanation":"","variables":["a: 2 to 9"],"conditions":[],"decimals":0,"unit":""},
          {"number":"2","topic":"Calc/Limits","kind":"template","prompt":"Broken {{b}}","choices":[],"answer":"q","explanation":"","variables":[],"conditions":[],"decimals":0,"unit":""},
          {"number":"1","topic":"Calc/Derivatives","kind":"short-answer","prompt":"differentiate $x^3$.","choices":[],"answer":"3x^2","explanation":"","variables":[],"conditions":[],"decimals":0,"unit":""}
        ]}"#;
        let qs = parse_modeled(text, &topics, examples.len(), 10).unwrap();
        assert_eq!(qs.len(), 2, "broken templates and repeats are dropped");
        assert_eq!((qs[0].number.as_str(), qs[0].topic.as_str()), ("1", "Calc/Derivatives"));
        assert_eq!((qs[1].number.as_str(), qs[1].topic.as_str()), ("", ""), "unknown example and topic");
        assert_eq!(qs[1].question.variables, vec!["a: 2 to 9".to_string()]);
        assert!(parse_modeled(r#"{"questions":[]}"#, &topics, 2, 5).is_err());
    }

    #[test]
    fn graded_marks_are_checked() {
        let q = |n: &str, earned: &str, possible: &str| {
            format!(r#"{{"number":"{n}","topic":"","kind":"short-answer","prompt":"Explain {n}","choices":[],"answer":"x","explanation":"","variables":[],"conditions":[],"decimals":0,"unit":"","myAnswer":" y ","earned":{earned},"possible":{possible},"feedback":" Show work "}}"#)
        };
        let text = format!(r#"{{"questions":[{},{},{},{}]}}"#, q("1", "3", "5"), q("2", "-1", "-1"), q("3", "7", "5"), q("4", "1", "0"));
        let qs = parse_exam_questions(&text, &[], &[]).unwrap();
        assert_eq!((qs[0].earned, qs[0].possible), (Some(3.0), Some(5.0)));
        assert_eq!((qs[0].my_answer.as_str(), qs[0].feedback.as_str()), ("y", "Show work"));
        assert_eq!((qs[1].earned, qs[1].possible), (None, None));
        assert_eq!((qs[2].earned, qs[2].possible), (Some(5.0), Some(5.0)), "capped at the marks possible");
        assert_eq!((qs[3].earned, qs[3].possible), (None, None));
        // Ungraded answers have none of these.
        let plain = parse_exam_questions(r#"{"questions":[{"number":"1","topic":"","kind":"short-answer","prompt":"P","choices":[],"answer":"a","explanation":"","variables":[],"conditions":[],"decimals":0,"unit":""}]}"#, &[], &[]).unwrap();
        assert_eq!(plain[0].earned, None);
    }

    #[test]
    fn exam_questions_are_kept_and_downgraded_when_needed() {
        let topics = vec!["Biology/Cells".to_string()];
        let text = r#"{"questions":[
          {"number":"1.","topic":"Biology/Cells","kind":"multiple-choice","prompt":"Powerhouse?","choices":[{"text":"Nucleus","correct":false},{"text":"Mitochondria","correct":true}],"answer":"","explanation":"","variables":[],"conditions":[],"decimals":0,"unit":""},
          {"number":"2a","topic":"Nowhere","kind":"template","prompt":"How many chromosomes?","choices":[],"answer":"46","explanation":"","variables":["x: 1 to 3"],"conditions":[],"decimals":0,"unit":""},
          {"number":"2b","topic":"","kind":"multiple-choice","prompt":"Pick one","choices":[{"text":"Red","correct":false},{"text":"Blue","correct":false}],"answer":"Blue","explanation":"","variables":[],"conditions":[],"decimals":0,"unit":""},
          {"number":"3","topic":"","kind":"template","prompt":"Explain osmosis","choices":[],"answer":"water moves","explanation":"","variables":[],"conditions":[],"decimals":0,"unit":""},
          {"number":"4","topic":"","kind":"short-answer","prompt":"  ","choices":[],"answer":"","explanation":"","variables":[],"conditions":[],"decimals":0,"unit":""}
        ]}"#;
        let qs = parse_exam_questions(text, &topics, &[]).unwrap();
        assert_eq!(qs.len(), 4);
        assert_eq!((qs[0].number.as_str(), qs[0].topic.as_str()), ("1", "Biology/Cells"));
        assert_eq!(qs[1].topic, "", "unknown topics are dropped");
        assert_eq!(qs[1].question.kind, QuestionKind::Template);
        assert!(qs[1].question.variables.is_empty(), "the paper's numbers are kept");
        // No right choice ticked: becomes a written question with the choices listed.
        assert_eq!(qs[2].question.kind, QuestionKind::ShortAnswer);
        assert!(qs[2].question.prompt.contains("A. Red\nB. Blue"));
        assert_eq!(qs[2].question.answer, "Blue");
        // Not a number: written answer.
        assert_eq!(qs[3].question.kind, QuestionKind::ShortAnswer);
        assert_eq!(qs[3].question.answer, "water moves");
    }
}
