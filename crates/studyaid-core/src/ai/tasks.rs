//! The AI jobs and their instructions. Every provider gets the same plain,
//! model-neutral instructions, and structured answers are checked before
//! they are used, so all models behave the same way from the app's side.

use std::collections::hash_map::DefaultHasher;
use std::collections::HashSet;
use std::hash::{Hash, Hasher};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::grading::Grading;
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

// ---- Diagrams ---------------------------------------------------------------

const DIAGRAM_SYSTEM: &str = "You draw one diagram for a student's notes, from their description, as a Mermaid block (see \"Drawing graphs, charts and diagrams\" below; only the diagram part applies).

Answer with only the diagram: one fenced code block with the language \"mermaid\", nothing before or after it. Pick the kind that fits (usually a flowchart; a mindmap for how ideas branch from one topic; a timeline for dates). If the student gives a diagram to change, keep what they didn't ask to change. Be accurate: use the surrounding note for the facts and the student's own terms, and fix steps that are plainly wrong.";

/// Asks for a Mermaid diagram from a description, optionally changing an
/// existing one and using the note around it for context.
pub fn diagram_request(description: &str, current: &str, context: &str) -> ChatRequest {
    let current = current.trim();
    let current = if current.is_empty() {
        String::new()
    } else {
        format!("\n\nThe diagram so far, to change:\n<diagram>\n{current}\n</diagram>")
    };
    let context = context.trim();
    let context = if context.is_empty() {
        String::new()
    } else {
        // The note can be long; its start says what it's about.
        let cut: String = context.chars().take(12_000).collect();
        format!("\n\nThe note it goes in:\n<note>\n{cut}\n</note>")
    };
    ChatRequest {
        system: graphs::with_guide(DIAGRAM_SYSTEM),
        user: format!("Draw: {}{current}{context}", description.trim()),
        max_tokens: 2_000,
        json_schema: None,
        quick: true,
        images: vec![],
    }
}

/// The Mermaid source in a model's answer: the first mermaid block, or the
/// whole answer when it's bare Mermaid.
pub fn parse_diagram(text: &str) -> Result<String, String> {
    let t = text.trim();
    let body = if let Some(at) = t.find("```") {
        let rest = &t[at + 3..];
        let rest = rest.split_once('\n').map(|(_, r)| r).unwrap_or("");
        rest.split("```").next().unwrap_or("")
    } else {
        t
    };
    let body = body.trim_matches('\n').trim_end();
    let first = body.split_whitespace().next().unwrap_or("");
    const KINDS: [&str; 12] = [
        "flowchart",
        "graph",
        "mindmap",
        "timeline",
        "sequenceDiagram",
        "stateDiagram",
        "stateDiagram-v2",
        "classDiagram",
        "erDiagram",
        "journey",
        "pie",
        "gantt",
    ];
    if KINDS.contains(&first) {
        Ok(body.to_string())
    } else {
        Err("it didn't contain a diagram".into())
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
    /// For a code question: the programming language.
    #[serde(default)]
    pub language: Option<String>,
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
                        "kind": {"type": "string", "enum": ["multiple-choice", "true-false", "short-answer", "fill-blank", "template", "code"]},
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
                        "unit": {"type": "string"},
                        "language": {"type": "string"}
                    },
                    "required": ["kind", "prompt", "choices", "answer", "explanation", "variables", "conditions", "decimals", "unit", "language"],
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
- "code": the student writes code in a code box. "prompt" says exactly what to write (a function, a few lines, a command or a query), with its inputs and expected behavior, and any starter code or example in a fenced code block. "answer" is a correct, idiomatic solution: just the code, with no fence around it. "language" is the language in lower case, as in a code fence: "python", "cpp", "c", "java", "javascript", "typescript", "csharp", "sql", "bash" and so on. Use "code" only for programming material. Every other kind leaves "language" "".

When the material is about programming (a language such as Python or C++, an algorithm, a library, the command line, SQL), test it the way a programming course does: mix "code" questions that ask for a short function, a few lines or a command with questions about reading code: show a short snippet (under about 15 lines) in a fenced code block with its language, and ask what it prints or returns ("short-answer", "fill-blank" or "multiple-choice"), what it does in words ("short-answer"), or where the bug is and how to fix it. Snippets must be correct and runnable as shown unless the question is about a bug, and an output asked for must be exactly what the code prints.

Answer with JSON only, in exactly this shape:
{"questions": [{"kind": "...", "prompt": "...", "choices": [{"text": "...", "correct": false}], "answer": "...", "explanation": "...", "variables": [], "conditions": [], "decimals": 0, "unit": "", "language": ""}]}"#;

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
            "code",
        ];
    }
    let mut template_note = String::new();
    if kinds.contains(&"template") {
        template_note.push_str(" Use \"template\" only for problems that involve calculating a number.");
    }
    if kinds.contains(&"code") {
        template_note.push_str(" Use \"code\" only if the material is about programming.");
    }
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
    if q.kind == QuestionKind::Code {
        q.language = crate::questions::clean_language(q.language.as_deref());
        q.answer = crate::questions::unfence(&q.answer);
    } else {
        q.language = None;
    }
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

Copy every question on the paper, in order. Keep the wording, numbers and choices as printed; fix only obvious scanning errors. Make one entry for each part that has its own answer, numbered as on the paper ("3", "3b", "4ii"). When parts share a setup (a passage, table or scenario), repeat what each part needs in its prompt. If a question shows a graph of functions or a chart of data, redraw it with a "plot" or "chart" block (see "Drawing graphs, charts and diagrams" below), reading the functions, points and axis ranges off the paper as closely as you can. If it shows a flowchart, tree or other boxes-and-arrows diagram, redraw it with a "mermaid" block. If it depends on any other diagram or picture you can't reproduce, describe what it shows in the prompt, in square brackets. Leave out instructions to the candidate, mark allocations and blank answer lines.

Take each answer from the answer key, matched by question number. If the key has no answer for a question, or there is no key, work out the answer yourself and begin the explanation with "Not in the answer key." Keep explanations short: why the answer is right, using the key's working when it shows some.

Kinds, and which fields each uses (leave the others empty: "" or [] or 0):
- "multiple-choice": "choices" as printed and in the same order, without their letters, with "correct": true on the right one (on several only if the question asks for more than one).
- "true-false": "answer" is "True" or "False".
- "fill-blank": the blank is written in "prompt" as {{answer}}, with accepted alternatives separated by |.
- "template": a question whose answer is one number. "answer" is that number, or a plain calculation such as 3/4; "variables" and "conditions" stay empty; "decimals" is how many decimal places it should be checked to (0 for whole numbers); "unit" is its unit, or "".
- "code": a question that asks the student to write code (a function, a program, a command or a query). "answer" is the key's code with no fence around it; "language" is its language in lower case ("python", "cpp", "java", "sql"...). Code shown in a question goes in a fenced code block with its language, exactly as printed.
- "short-answer": anything else, such as an explanation, a proof, several values or a multi-step answer. "answer" is the model answer from the key, including the key's working.

Every kind but "code" leaves "language" "".

"topic" is the topic from the list that the question tests, copied exactly, or "" if none fits.

Use Markdown, and LaTeX between $...$ (inline) or $$...$$ (display) for math.

Answer with JSON only, in exactly this shape:
{"questions": [{"number": "1", "topic": "...", "kind": "...", "prompt": "...", "choices": [{"text": "...", "correct": false}], "answer": "...", "explanation": "...", "variables": [], "conditions": [], "decimals": 0, "unit": "", "language": ""}]}"#;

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
        make_markable(q);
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

When a problem is a calculation with a single numeric answer, prefer "template", so its numbers change each time it is practiced. Otherwise use the example's own kind.

"#;

/// Asks for `count` new problems modeled on `examples`, filed under
/// `topics`.
pub fn modeled_request(examples: &[ExampleQuestion], topics: &[String], count: u32) -> ChatRequest {
    let count = count.clamp(1, MAX_MODELED);
    let kinds_at = QUESTIONS_SYSTEM.find("Kinds, and which fields").unwrap_or(0);
    let kinds_end = QUESTIONS_SYSTEM.find("Answer with JSON only").unwrap_or(QUESTIONS_SYSTEM.len());
    let system = graphs::with_guide(&format!(
        "{MODELED_SYSTEM}{}Answer with JSON only, in exactly this shape:\n{{\"questions\": [{{\"number\": \"1\", \"topic\": \"...\", \"kind\": \"...\", \"prompt\": \"...\", \"choices\": [{{\"text\": \"...\", \"correct\": false}}], \"answer\": \"...\", \"explanation\": \"...\", \"variables\": [], \"conditions\": [], \"decimals\": 0, \"unit\": \"\", \"language\": \"\"}}]}}",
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
    /// When the answer is code: its language.
    #[serde(default)]
    pub language: Option<String>,
    /// A blank or a number the app marked wrong because it didn't match
    /// exactly: the AI decides whether it's the same answer anyway.
    #[serde(default)]
    pub recheck: bool,
}

const GRADE_SYSTEM: &str = "You grade a student's answers to practice questions.

For each answer, decide how much of it is right, from 0 to 1. Compare against the model answer when there is one, but accept other correct answers too.

<<standard>>

An answer marked recheck=\"yes\" was typed into a blank or a number box and didn't match the expected answer exactly. Decide whether it's the same answer: a clear misspelling, a synonym that means the same here, an equivalent form, units typed with it, or rounding. If it's a different term or a different value, it's wrong, even if it's close or related. With several blanks, the score is the share that are right.

When the student's answer is code, judge whether it would compile or run and do what was asked, for the inputs the question implies: accept any correct approach, naming and style, and treat something that doesn't change what it does (a missing semicolon or import) as a small slip. Code that wouldn't work, or gives wrong results for some inputs, is mostly wrong; say which line or case fails.

Write feedback to the student in one to three sentences. Use Markdown, and LaTeX between $...$ for math; put code in backticks or a fenced code block.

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
pub fn grade_request(answers: &[WrittenAnswer], grading: Grading) -> ChatRequest {
    let mut user = format!("Grade these {} answers.\n", answers.len());
    for (i, a) in answers.iter().enumerate() {
        let expected = if a.expected.trim().is_empty() {
            "(none given)".to_string()
        } else {
            a.expected.trim().to_string()
        };
        let code = a
            .language
            .as_deref()
            .and_then(|l| crate::questions::clean_language(Some(l)))
            .map(|l| format!(" code=\"{l}\""))
            .unwrap_or_default();
        let recheck = if a.recheck { " recheck=\"yes\"" } else { "" };
        user.push_str(&format!(
            "\n<answer number=\"{}\"{code}{recheck}>\n<question>\n{}\n</question>\n<model_answer>\n{expected}\n</model_answer>\n<student_answer>\n{}\n</student_answer>\n</answer>\n",
            i + 1,
            a.question.trim(),
            a.given.trim(),
        ));
    }
    ChatRequest {
        system: GRADE_SYSTEM.replace("<<standard>>", &grading.scoring()),
        user,
        max_tokens: 1_000 + 500 * answers.len() as u32,
        json_schema: Some(grades_schema()),
        quick: false,
        images: vec![],
    }
}

fn clean_grade(score: f64, feedback: String) -> Grade {
    let score = if score.is_finite() {
        score.clamp(0.0, 1.0)
    } else {
        0.0
    };
    Grade {
        // The score decides, so half an answer never counts as right.
        correct: Some(score >= 0.7),
        score,
        expected: String::new(),
        feedback: feedback.trim().to_string(),
    }
}

pub fn parse_grades(text: &str, count: usize) -> Result<Vec<Grade>, String> {
    #[derive(Deserialize)]
    struct One {
        score: f64,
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
        .map(|g| clean_grade(g.score, g.feedback))
        .collect())
}

const PHOTO_SYSTEM: &str = "You grade a photo of a student's handwritten work on one problem.

First read the work in the photo and write it out (\"transcription\"), using LaTeX between $...$ for math. Then check every step, not just the final answer, and score it from 0 to 1.

<<standard>>

Handwriting is easy to misread: when a symbol is unclear, read it the way that fits the rest of their work. A right answer with short or missing working still counts, unless the question asks for the working or the working shown is wrong.

In \"feedback\", speak to the student in a few sentences: if it's not fully right, name the first step that goes wrong (if any) and why, and what the correct step is. If the photo is unreadable or shows a different problem, say so and score 0.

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
pub fn photo_grade_request(question: &str, expected: &str, images: Vec<Image>, grading: Grading) -> ChatRequest {
    let expected = if expected.trim().is_empty() {
        "(none given)".to_string()
    } else {
        expected.trim().to_string()
    };
    ChatRequest {
        system: PHOTO_SYSTEM.replace("<<standard>>", &grading.scoring()),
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
        #[serde(default)]
        feedback: String,
    }
    let a: Answer = serde_json::from_str(strip_fence(text))
        .map_err(|e| format!("the answer wasn't valid grading JSON ({e})"))?;
    Ok(PhotoGrade {
        transcription: a.transcription.trim().to_string(),
        grade: clean_grade(a.score, a.feedback),
    })
}

// ---- Worksheets -----------------------------------------------------------

/// One question on a worksheet, as it was printed, with its right answer.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorksheetQuestion {
    /// Its number on the worksheet.
    pub number: String,
    pub kind: QuestionKind,
    /// The question as printed (template numbers filled in, blanks numbered).
    pub prompt: String,
    /// Multiple choice: the choices as printed, in order (A, B, C...).
    #[serde(default)]
    pub choices: Vec<String>,
    /// Fill in the blank: how many blanks.
    #[serde(default)]
    pub blanks: usize,
    pub expected: String,
    #[serde(default)]
    pub language: Option<String>,
}

/// What the AI read and judged for one worksheet question.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorksheetAnswer {
    pub number: String,
    /// The student's final answer, as written ("" if blank).
    pub answer: String,
    /// Their working, briefly ("" if none).
    #[serde(default)]
    pub working: String,
    /// Multiple choice and true/false: the letters (or True/False) marked.
    #[serde(default)]
    pub choices: Vec<String>,
    /// Fill in the blank: what was written in each blank, in order.
    #[serde(default)]
    pub blanks: Vec<String>,
    #[serde(flatten)]
    pub grade: Grade,
}

const WORKSHEET_SYSTEM: &str = r#"You grade a student's worksheet. The app printed it; the student worked on it on paper or a tablet, and the pictures attached are their solved pages, in order. The questions, as printed and numbered, and their correct answers are listed in <questions>.

For every question in the list, find the student's work for it by its number and report:
- "number": the question's number, as listed.
- "answer": the student's final answer, as written (use LaTeX between $...$ for math, and keep code exactly as written, with its line breaks). "" if they left it blank.
- "working": their working or reasoning, briefly, or "".
- "choices": for multiple choice, the letters they circled, ticked or wrote ("B", or several for "select all"); for true/false, "True" or "False". [] otherwise or if none is marked.
- "blanks": for fill in the blank, what they wrote in each numbered blank, in order. [] otherwise.
- "score": from 0 to 1, by the grading standard below. Compare with the correct answer, but accept other correct answers. For a problem with working, check the steps too; a right answer with short or missing working still counts, unless the question asks for the working or the working shown is wrong. Code is right when it would run and do what was asked; something that doesn't change what it does is a small slip. Blank or unreadable is 0.
- "correct": true when the score is 0.7 or more.
- "feedback": one to three sentences to the student; when something is wrong, say where (the first wrong step, or the line of code at fault). If you couldn't find or read their work for it, say so.

<<standard>>

Report every listed question once, in order, even if you can't find its work. Don't grade anything that isn't listed.

Answer with JSON only, in exactly this shape:
{"answers": [{"number": "1", "answer": "...", "working": "...", "choices": [], "blanks": [], "score": 0.5, "correct": false, "feedback": "..."}]}"#;

fn worksheet_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "answers": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "number": {"type": "string"},
                        "answer": {"type": "string"},
                        "working": {"type": "string"},
                        "choices": {"type": "array", "items": {"type": "string"}},
                        "blanks": {"type": "array", "items": {"type": "string"}},
                        "score": {"type": "number"},
                        "correct": {"type": "boolean"},
                        "feedback": {"type": "string"}
                    },
                    "required": ["number", "answer", "working", "choices", "blanks", "score", "correct", "feedback"],
                    "additionalProperties": false
                }
            }
        },
        "required": ["answers"],
        "additionalProperties": false
    })
}

/// Grades a solved worksheet from pictures of its pages. `work` is any text
/// the uploaded files had, which says where each picture comes from.
pub fn worksheet_grade_request(questions: &[WorksheetQuestion], work: ExamPart, grading: Grading) -> ChatRequest {
    let mut listed = String::new();
    for q in questions {
        let mut block = format!(
            "<question number=\"{}\" kind=\"{}\"{}>\n{}\n",
            q.number.trim(),
            q.kind.id(),
            q.language
                .as_deref()
                .and_then(|l| crate::questions::clean_language(Some(l)))
                .map(|l| format!(" language=\"{l}\""))
                .unwrap_or_default(),
            q.prompt.trim()
        );
        for (i, c) in q.choices.iter().enumerate() {
            let letter = (b'A' + (i as u8).min(25)) as char;
            block.push_str(&format!("{letter}. {}\n", c.trim()));
        }
        if q.blanks > 0 {
            block.push_str(&format!("({} numbered blanks)\n", q.blanks));
        }
        let expected = if q.expected.trim().is_empty() { "(none given)" } else { q.expected.trim() };
        block.push_str(&format!("<correct_answer>\n{expected}\n</correct_answer>\n</question>\n\n"));
        listed.push_str(&block);
    }
    let pictures = work.images.len();
    let text = work.text.trim();
    ChatRequest {
        system: WORKSHEET_SYSTEM.replace("<<standard>>", &grading.scoring()),
        user: format!(
            "<questions>\n{listed}</questions>\n\nThe student's solved worksheet is in the {pictures} attached picture{}, in order.{}",
            if pictures == 1 { "" } else { "s" },
            if text.is_empty() { String::new() } else { format!("\n\n<uploaded_files>\n{text}\n</uploaded_files>") }
        ),
        max_tokens: (2_000 + 450 * questions.len() as u32).min(32_000),
        json_schema: Some(worksheet_schema()),
        quick: false,
        images: work.images,
    }
}

/// Reads the grades, one per question in `questions` order; a question the
/// model left out counts as not found (score 0).
pub fn parse_worksheet_grades(text: &str, questions: &[WorksheetQuestion]) -> Result<Vec<WorksheetAnswer>, String> {
    #[derive(Deserialize)]
    struct One {
        #[serde(default)]
        number: String,
        #[serde(default)]
        answer: String,
        #[serde(default)]
        working: String,
        #[serde(default)]
        choices: Vec<String>,
        #[serde(default)]
        blanks: Vec<String>,
        #[serde(default)]
        score: f64,
        #[serde(default)]
        feedback: String,
    }
    #[derive(Deserialize)]
    struct Answer {
        answers: Vec<One>,
    }
    let a: Answer = serde_json::from_str(strip_fence(text))
        .map_err(|e| format!("the answer wasn't valid grading JSON ({e})"))?;
    if a.answers.is_empty() {
        return Err("no answers were found on the worksheet".into());
    }
    let norm = |n: &str| n.trim().trim_end_matches(['.', ')']).trim().to_ascii_lowercase();
    let mut out = Vec::new();
    for (i, q) in questions.iter().enumerate() {
        let found = a
            .answers
            .iter()
            .find(|x| norm(&x.number) == norm(&q.number))
            .or_else(|| a.answers.get(i).filter(|x| x.number.trim().is_empty()));
        out.push(match found {
            Some(x) => WorksheetAnswer {
                number: q.number.clone(),
                answer: x.answer.trim().to_string(),
                working: x.working.trim().to_string(),
                choices: x.choices.iter().map(|c| c.trim().to_string()).filter(|c| !c.is_empty()).collect(),
                blanks: x.blanks.iter().map(|b| b.trim().to_string()).collect(),
                grade: Grade {
                    expected: q.expected.clone(),
                    ..clean_grade(x.score, x.feedback.clone())
                },
            },
            None => WorksheetAnswer {
                number: q.number.clone(),
                answer: String::new(),
                working: String::new(),
                choices: vec![],
                blanks: vec![],
                grade: Grade {
                    correct: Some(false),
                    score: 0.0,
                    expected: q.expected.clone(),
                    feedback: "Your work for this question wasn't found on the pages you uploaded.".into(),
                },
            },
        });
    }
    Ok(out)
}

// ---- Problems from a textbook ---------------------------------------------

/// Most problems copied from a textbook in one request.
pub const MAX_TEXTBOOK_PROBLEMS: u32 = 25;

/// A problem printed in a textbook, copied as a question.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextbookProblem {
    /// The book's number for it ("3.12", "Exercise 4"), or "".
    #[serde(default)]
    pub number: String,
    /// The page it's printed on (0 when unknown).
    #[serde(default)]
    pub page: u32,
    #[serde(default)]
    pub topic: String,
    #[serde(flatten)]
    pub question: GeneratedQuestion,
}

const TEXTBOOK_SYSTEM: &str = r#"You copy practice problems out of a student's textbook, so their exams can use only the book's own problems.

You get the text of some pages of the book (scanned pages come as pictures). Copy the problems the book itself sets for students: exercises, problems, review and practice questions, "check your understanding" and end-of-section or end-of-chapter questions. Don't copy worked examples whose solution is printed right after them, and don't write problems of your own. Keep each problem's wording, numbers and choices as printed; fix only obvious scanning errors. When problems share a setup (a passage, table, figure or "Problems 3 to 5 use..."), repeat what each needs in its prompt. If one depends on a figure, redraw graphs and charts with a "plot" or "chart" block and flowcharts or trees with a "mermaid" block (see "Drawing graphs, charts and diagrams" below), and describe any other figure in square brackets. Code shown in a problem goes in a fenced code block with its language.

Spread your picks over the pages and kinds of problem, and prefer ones whose answer can be checked. Take each answer from the book's answer section or solutions when they are in the pages given; otherwise work it out yourself and begin the explanation with "Not in the book's answers." Keep explanations short.

"number" is the book's number for the problem as printed ("12", "3.4", "Review 7"), or "". "page" is the page number it's printed on, from the page markers in the text. "topic" is the topic from the list that it tests, copied exactly, or "".

"#;

/// Asks for up to `count` problems copied from the pages in `pages`.
pub fn textbook_request(book: &str, topics: &[String], pages: ExamPart, count: u32) -> ChatRequest {
    let count = count.clamp(1, MAX_TEXTBOOK_PROBLEMS);
    let kinds_at = QUESTIONS_SYSTEM.find("Kinds, and which fields").unwrap_or(0);
    let kinds_end = QUESTIONS_SYSTEM.find("Answer with JSON only").unwrap_or(QUESTIONS_SYSTEM.len());
    let system = graphs::with_guide(&format!(
        "{TEXTBOOK_SYSTEM}{}Answer with JSON only, in exactly this shape:\n{{\"questions\": [{{\"number\": \"3.4\", \"page\": 41, \"topic\": \"...\", \"kind\": \"...\", \"prompt\": \"...\", \"choices\": [{{\"text\": \"...\", \"correct\": false}}], \"answer\": \"...\", \"explanation\": \"...\", \"variables\": [], \"conditions\": [], \"decimals\": 0, \"unit\": \"\", \"language\": \"\"}}]}}",
        &QUESTIONS_SYSTEM[kinds_at..kinds_end]
    ));
    let mut schema = exam_schema(false);
    let item = &mut schema["properties"]["questions"]["items"];
    item["properties"]["page"] = json!({"type": "integer"});
    item["required"].as_array_mut().expect("required is a list").insert(0, json!("page"));
    let topic_list = topics
        .iter()
        .map(|t| format!("- {}", t.trim_matches('/')))
        .collect::<Vec<_>>()
        .join("\n");
    let pictures = pages.images.len();
    let mut user = format!(
        "Topics:\n{topic_list}\n\nCopy up to {count} problems from these pages of {book}. Fewer is fine if the pages have fewer.\n\n<textbook_pages>\n{}\n</textbook_pages>\n",
        pages.text.trim()
    );
    if pictures > 0 {
        user.push_str(&format!(
            "\n{pictures} scanned page{} attached as pictures, in order; the text says which page each is.\n",
            if pictures == 1 { " is" } else { "s are" }
        ));
    }
    ChatRequest {
        system,
        user,
        max_tokens: 2_000 + 700 * count,
        json_schema: Some(schema),
        quick: false,
        images: pages.images,
    }
}

/// Reads the copied problems. Like an uploaded exam's, one that can't be
/// marked automatically becomes a short answer rather than being dropped.
pub fn parse_textbook(text: &str, topics: &[String], max: u32) -> Result<Vec<TextbookProblem>, String> {
    #[derive(Deserialize)]
    struct Answer {
        questions: Vec<TextbookProblem>,
    }
    let answer: Answer = serde_json::from_str(strip_fence(text))
        .map_err(|e| format!("the answer wasn't valid question JSON ({e})"))?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for mut p in answer.questions {
        let q = &mut p.question;
        q.variables.clear();
        q.conditions.clear();
        clean_question(q);
        if q.prompt.is_empty() || !seen.insert(q.prompt.to_lowercase()) {
            continue;
        }
        make_markable(q);
        p.number = p.number.trim().trim_end_matches(['.', ')']).trim().to_string();
        let t = p.topic.trim().trim_matches('/');
        p.topic = topics.iter().find(|x| x.as_str() == t).cloned().unwrap_or_default();
        out.push(p);
        if out.len() >= max.clamp(1, MAX_TEXTBOOK_PROBLEMS) as usize {
            break;
        }
    }
    if out.is_empty() {
        return Err("no problems were found on those pages".into());
    }
    Ok(out)
}

/// Turns a copied question the app couldn't mark (a multiple choice with
/// no right choice, a fill-in with no blanks) into a short answer.
fn make_markable(q: &mut GeneratedQuestion) {
    if Question::preview(q).validate().is_ok() {
        return;
    }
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
                language: None,
                recheck: false,
            },
            WrittenAnswer {
                question: "Q2".into(),
                expected: String::new(),
                given: "?".into(),
                language: None,
                recheck: false,
            },
        ];
        let r = grade_request(&answers, Grading::Understanding);
        assert!(r.system.contains("grade what the answer shows") && !r.system.contains("<<"));
        assert!(!r.user.contains("recheck"));
        assert!(grade_request(&answers, Grading::Exact).system.contains("asked for exact grading"));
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
        let p = photo_grade_request("Solve x^2 = 4", "x = ±2", vec![img.clone(), img], Grading::Understanding);
        assert!(p.system.contains("grade what the answer shows") && !p.system.contains("<<"));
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
        assert_eq!(pg.grade.correct, Some(false), "half right isn't right, whatever the flag says");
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
    #[test]
    fn worksheet_grades_line_up_with_the_questions() {
        let qs = vec![
            WorksheetQuestion { number: "1".into(), kind: QuestionKind::MultipleChoice, prompt: "Pick".into(), choices: vec!["x".into(), "y".into()], blanks: 0, expected: "y".into(), language: None },
            WorksheetQuestion { number: "2".into(), kind: QuestionKind::Code, prompt: "Write add".into(), choices: vec![], blanks: 0, expected: "def add(a, b): return a + b".into(), language: Some("Python".into()) },
            WorksheetQuestion { number: "3".into(), kind: QuestionKind::ShortAnswer, prompt: "Why?".into(), choices: vec![], blanks: 0, expected: "".into(), language: None },
        ];
        let r = worksheet_grade_request(&qs, ExamPart { text: String::new(), images: vec![] }, Grading::Exact);
        assert!(r.system.contains("asked for exact grading") && !r.system.contains("<<"));
        assert!(r.user.contains("A. x\nB. y"));
        assert!(r.user.contains("kind=\"code\" language=\"python\""));
        let g = parse_worksheet_grades(
            r#"{"answers":[{"number":"2.","answer":"def add(a,b): return a+b","working":"","choices":[],"blanks":[],"score":0.9,"correct":true,"feedback":"Good."},{"number":"1","answer":"B","working":"","choices":["B"],"blanks":[],"score":1,"correct":true,"feedback":""}]}"#,
            &qs,
        )
        .unwrap();
        assert_eq!(g.len(), 3);
        assert_eq!(g[0].choices, vec!["B".to_string()]);
        assert_eq!(g[1].grade.correct, Some(true));
        assert_eq!(g[1].grade.expected, "def add(a, b): return a + b");
        assert_eq!(g[2].grade.correct, Some(false), "a question left out counts as not found");
        assert!(parse_worksheet_grades(r#"{"answers":[]}"#, &qs).is_err());
    }

    #[test]
    fn textbook_problems_are_copied_and_kept_markable() {
        let topics = vec!["Physics/Motion".to_string()];
        let r = textbook_request("Physics.pdf", &topics, ExamPart { text: "--- page 41 ---\n1. A car...".into(), images: vec![] }, 100);
        assert!(r.user.contains("up to 25 problems"));
        assert!(r.json_schema.unwrap()["properties"]["questions"]["items"]["required"].as_array().unwrap().contains(&json!("page")));
        let ps = parse_textbook(
            r#"{"questions":[
                {"number":"3.4.","page":41,"topic":"Physics/Motion","kind":"multiple-choice","prompt":"Which is a vector?","choices":[{"text":"Speed","correct":false},{"text":"Velocity","correct":false}],"answer":"","explanation":"","variables":[],"conditions":[],"decimals":0,"unit":"","language":""},
                {"number":"5","page":42,"topic":"Nope","kind":"template","prompt":"A car goes 100 km in 2 h. Speed?","choices":[],"answer":"50","explanation":"","variables":[],"conditions":[],"decimals":0,"unit":"km/h","language":""}
            ]}"#,
            &topics,
            10,
        )
        .unwrap();
        assert_eq!(ps.len(), 2);
        assert_eq!(ps[0].number, "3.4");
        assert_eq!(ps[0].page, 41);
        assert_eq!(ps[0].question.kind, QuestionKind::ShortAnswer, "no right choice: kept as a short answer");
        assert!(ps[0].question.prompt.contains("B. Velocity"));
        assert_eq!(ps[1].topic, "");
    }

    #[test]
    fn programming_material_gets_code_questions() {
        let r = questions_request("Python lists", "Python", 5, &[]);
        assert!(r.user.contains("code") && r.system.contains("\"code\": the student writes code"));
        let qs = parse_questions(
            r#"{"questions":[{"kind":"code","prompt":"Write a function that doubles x.","choices":[],"answer":"```python\ndef double(x):\n    return 2 * x\n```","explanation":"","variables":[],"conditions":[],"decimals":0,"unit":"","language":"Python"},
            {"kind":"short-answer","prompt":"What does `print(1+1)` print?","choices":[],"answer":"2","explanation":"","variables":[],"conditions":[],"decimals":0,"unit":"","language":"python"}]}"#,
            5,
        )
        .unwrap();
        assert_eq!(qs[0].language.as_deref(), Some("python"));
        assert_eq!(qs[0].answer, "def double(x):\n    return 2 * x");
        assert_eq!(qs[1].language, None);
        let g = grade_request(&[WrittenAnswer { question: "Q".into(), expected: "A".into(), given: "B".into(), language: Some("C++".into()), recheck: true }], Grading::Understanding);
        assert!(g.user.contains("recheck=\"yes\""));
        assert!(g.user.contains("code=\"cpp\""));
    }

    #[test]
    fn diagrams_come_out_of_the_answer() {
        let fenced =
            "Here you go:\n\n```mermaid\nflowchart TD\n  A[\"x\"] --> B[\"y\"]\n```\nDone.";
        assert_eq!(
            parse_diagram(fenced).unwrap(),
            "flowchart TD\n  A[\"x\"] --> B[\"y\"]"
        );
        assert_eq!(
            parse_diagram("mindmap\n  root((\"Cells\"))").unwrap(),
            "mindmap\n  root((\"Cells\"))"
        );
        assert!(parse_diagram("Sorry, I can't.").is_err());
        let r = diagram_request("the water cycle", "flowchart LR\n A --> B", "# Weather");
        assert!(r.system.contains("```mermaid"));
        assert!(r.user.contains("<diagram>") && r.user.contains("<note>"));
    }
}
