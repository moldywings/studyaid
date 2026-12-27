//! Practice questions, one per file in a topic's `Questions` folder, written
//! so they read naturally in any text editor or in Obsidian.
//!
//! ```text
//! ---
//! id: 7b1e...
//! type: question
//! kind: multiple-choice
//! created: 2026-12-01
//! source: "[[Lecture 3.pdf#page=4]]"
//! ---
//! Which organelle makes most of the cell's ATP?
//!
//! ## Choices
//! - [ ] Ribosome
//! - [x] Mitochondrion
//! - [ ] Golgi apparatus
//!
//! ## Explanation
//! Mitochondria run cellular respiration.
//! ```
//!
//! Kinds and the sections they use:
//!
//! - `multiple-choice`: `## Choices`, a task list with the right ones ticked
//!   (more than one ticked means "select all that apply").
//! - `true-false`: `## Answer` is `True` or `False`.
//! - `short-answer`: `## Answer` holds a model answer; grading needs AI, or
//!   the student marks it themselves.
//! - `fill-blank`: blanks are written in the question as `{{answer}}`, with
//!   alternatives as `{{colour|color}}`.
//! - `template`: a problem with `{{name}}` placeholders, a `## Variables` list
//!   (`- d: 50 to 300 step 10`, `- k: one of 2, 3, 5`, `- v = d / t`), an
//!   optional `## Conditions` list, and an answer formula in `## Answer`.
//!   Placeholders can hold whole expressions such as `{{2*a}}`. The app makes
//!   fresh numbers each time and checks answers itself.
//!
//! - `code`: the student writes code. `## Answer` holds a model solution in
//!   a fenced code block, and the `language` property names the language
//!   (`python`, `cpp`, ...). Grading needs AI, or the student marks it.
//!
//! Every kind may have a `## Explanation`, shown after a wrong answer.

use std::collections::HashMap;
use std::fs;
use std::io::Write;

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::error::IoContext;
use crate::expr::{self, format_number};
use crate::frontmatter::Document;
use crate::vault::{unique_path, write_atomic, Vault, QUESTIONS_DIR};
use crate::{paths, Error, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum QuestionKind {
    MultipleChoice,
    TrueFalse,
    ShortAnswer,
    FillBlank,
    Template,
    Code,
}

impl QuestionKind {
    pub fn id(self) -> &'static str {
        match self {
            QuestionKind::MultipleChoice => "multiple-choice",
            QuestionKind::TrueFalse => "true-false",
            QuestionKind::ShortAnswer => "short-answer",
            QuestionKind::FillBlank => "fill-blank",
            QuestionKind::Template => "template",
            QuestionKind::Code => "code",
        }
    }

    pub fn from_id(s: &str) -> Option<QuestionKind> {
        Some(
            match s
                .trim()
                .to_ascii_lowercase()
                .replace([' ', '_'], "-")
                .as_str()
            {
                "multiple-choice" | "mc" | "choice" => QuestionKind::MultipleChoice,
                "true-false" | "tf" | "true-or-false" => QuestionKind::TrueFalse,
                "short-answer" | "short" | "written" => QuestionKind::ShortAnswer,
                "fill-blank" | "fill-in-the-blank" | "cloze" => QuestionKind::FillBlank,
                "template" | "templated" | "problem" => QuestionKind::Template,
                "code" | "coding" | "programming" | "write-code" => QuestionKind::Code,
                _ => return None,
            },
        )
    }

    /// Whether the app can mark it without AI.
    pub fn grades_offline(self) -> bool {
        !matches!(self, QuestionKind::ShortAnswer | QuestionKind::Code)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Choice {
    pub text: String,
    pub correct: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub id: String,
    pub path: String,
    pub topic: String,
    pub kind: QuestionKind,
    pub prompt: String,
    pub choices: Vec<Choice>,
    /// The right answer for true/false, the model answer for short answers,
    /// or the answer formula for templates.
    pub answer: String,
    pub explanation: String,
    /// Template variable lines, as written (`d: 50 to 300 step 10`).
    pub variables: Vec<String>,
    pub conditions: Vec<String>,
    /// Decimal places a template answer is checked to.
    pub decimals: u32,
    pub unit: Option<String>,
    pub source: Option<String>,
    pub created: Option<NaiveDate>,
    /// For a question in an uploaded exam: the exam's folder. `topic` is
    /// then the topic the question tests (its `covers` property), or the
    /// topic the exam belongs to.
    pub exam: Option<String>,
    /// The question's number on the exam paper, such as "4" or "4b".
    pub number: Option<String>,
    /// For a code question: the programming language, such as "python".
    pub language: Option<String>,
}

/// What the editor sends when a question is created or changed.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionInput {
    pub path: Option<String>,
    pub topic: String,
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
    #[serde(default)]
    pub source: Option<String>,
    /// For a question in an uploaded exam (`topic` is then the exam's
    /// folder): the topic it tests.
    #[serde(default)]
    pub covers: Option<String>,
    #[serde(default)]
    pub number: Option<String>,
    /// For a code question: the programming language.
    #[serde(default)]
    pub language: Option<String>,
}

pub const DEFAULT_DECIMALS: u32 = 2;

const SECTIONS: &[&str] = &[
    "choices",
    "answer",
    "explanation",
    "variables",
    "conditions",
];

fn bad(msg: impl Into<String>) -> Error {
    Error::InvalidName(msg.into())
}

/// Splits a body into the question text and its `## Section` parts.
fn split_sections(body: &str) -> (String, HashMap<&'static str, String>) {
    let mut prompt = Vec::new();
    let mut sections: HashMap<&'static str, Vec<&str>> = HashMap::new();
    let mut current: Option<&'static str> = None;
    let mut in_fence = false;
    for line in body.lines() {
        let t = line.trim();
        if t.starts_with("```") || t.starts_with("~~~") {
            in_fence = !in_fence;
        }
        if !in_fence {
            if let Some(h) = t.strip_prefix("## ") {
                let name = h.trim().trim_end_matches(':').to_ascii_lowercase();
                if let Some(s) = SECTIONS.iter().find(|s| **s == name) {
                    current = Some(s);
                    sections.entry(s).or_default();
                    continue;
                }
            }
        }
        match current {
            Some(s) => sections.entry(s).or_default().push(line),
            None => prompt.push(line),
        }
    }
    let sections = sections
        .into_iter()
        .map(|(k, v)| (k, v.join("\n").trim().to_string()))
        .collect();
    (prompt.join("\n").trim().to_string(), sections)
}

/// Lines of a `- item` list, without the bullets. Lines that aren't list
/// items are taken as they are.
fn list_items(text: &str) -> Vec<String> {
    text.lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .map(|l| {
            l.strip_prefix("- ")
                .or_else(|| l.strip_prefix("* "))
                .or_else(|| l.strip_prefix("+ "))
                .unwrap_or(l)
                .trim()
                .to_string()
        })
        .collect()
}

fn parse_choices(text: &str) -> Vec<Choice> {
    let mut out = Vec::new();
    for line in text.lines() {
        let t = line.trim();
        let Some(rest) = t.strip_prefix("- ").or_else(|| t.strip_prefix("* ")) else {
            // A continuation line belongs to the previous choice.
            if let Some(last) = out.last_mut() {
                let last: &mut Choice = last;
                if !t.is_empty() {
                    last.text.push('\n');
                    last.text.push_str(t);
                }
            }
            continue;
        };
        let rest = rest.trim_start();
        let (correct, text) = if let Some(r) = rest
            .strip_prefix("[x]")
            .or_else(|| rest.strip_prefix("[X]"))
        {
            (true, r)
        } else if let Some(r) = rest.strip_prefix("[ ]") {
            (false, r)
        } else {
            (false, rest)
        };
        out.push(Choice {
            text: text.trim().to_string(),
            correct,
        });
    }
    out
}

fn parse_bool(s: &str) -> Option<bool> {
    match s.trim().trim_end_matches('.').to_ascii_lowercase().as_str() {
        "true" | "t" | "yes" | "right" | "correct" => Some(true),
        "false" | "f" | "no" | "wrong" | "incorrect" => Some(false),
        _ => None,
    }
}

impl Question {
    /// A question that isn't saved yet (one the AI wrote), so it can be
    /// checked and previewed before the student keeps it.
    pub fn preview(g: &crate::ai::tasks::GeneratedQuestion) -> Question {
        Question {
            id: format!("preview-{}", hash(&g.prompt)),
            path: String::new(),
            topic: String::new(),
            kind: g.kind,
            prompt: g.prompt.clone(),
            choices: g.choices.clone(),
            answer: g.answer.clone(),
            explanation: g.explanation.clone(),
            variables: g.variables.clone(),
            conditions: g.conditions.clone(),
            decimals: g.decimals.unwrap_or(DEFAULT_DECIMALS).min(10),
            unit: g.unit.clone(),
            source: None,
            created: None,
            exam: None,
            number: None,
            language: clean_language(g.language.as_deref()),
        }
    }

    fn from_markdown(path: &str, text: &str) -> Result<Question> {
        let doc = Document::parse(text).map_err(|e| Error::BadCard {
            path: path.to_string(),
            reason: e.to_string(),
        })?;
        let (prompt, sections) = split_sections(&doc.body);
        let section = |k: &str| sections.get(k).cloned().unwrap_or_default();
        let choices = parse_choices(&section("choices"));
        let variables = list_items(&section("variables"));
        let mut answer = section("answer");
        let kind = doc
            .get_str("kind")
            .and_then(|k| QuestionKind::from_id(&k))
            .unwrap_or_else(|| {
                if !choices.is_empty() {
                    QuestionKind::MultipleChoice
                } else if !variables.is_empty() {
                    QuestionKind::Template
                } else if !blanks(&prompt).is_empty() {
                    QuestionKind::FillBlank
                } else if parse_bool(&answer).is_some() {
                    QuestionKind::TrueFalse
                } else {
                    QuestionKind::ShortAnswer
                }
            });
        let date = |key: &str| {
            doc.get_str(key)
                .and_then(|s| NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok())
        };
        if kind == QuestionKind::Code {
            answer = unfence(&answer);
        }
        let location = paths::parent(paths::parent(path));
        let (topic, exam) = match crate::exams::exam_owner(location) {
            Some(owner) => (
                doc.get_str("covers")
                    .map(|c| c.trim().trim_matches('/').to_string())
                    .filter(|c| !c.is_empty())
                    .unwrap_or_else(|| owner.to_string()),
                Some(location.to_string()),
            ),
            None => (location.to_string(), None),
        };
        Ok(Question {
            id: doc.get_str("id").unwrap_or_else(|| path.to_string()),
            path: path.to_string(),
            topic,
            kind,
            prompt,
            choices,
            answer,
            explanation: section("explanation"),
            variables,
            conditions: list_items(&section("conditions")),
            decimals: doc.get_u32("decimals").unwrap_or(DEFAULT_DECIMALS).min(10),
            unit: doc.get_str("unit").filter(|s| !s.trim().is_empty()),
            source: doc.get_str("source").filter(|s| !s.trim().is_empty()),
            created: date("created"),
            exam,
            number: doc
                .get_str("number")
                .map(|n| n.trim().to_string())
                .filter(|n| !n.is_empty()),
            language: if kind == QuestionKind::Code {
                clean_language(doc.get_str("language").as_deref())
            } else {
                None
            },
        })
    }

    /// A one-line label for lists.
    pub fn label(&self) -> String {
        let first = self
            .prompt
            .lines()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("");
        let shown = readable_prompt(self.kind, first);
        let t: String = shown.chars().take(120).collect();
        t.trim().to_string()
    }

    /// Makes a version to show: fills in template values, shuffles choices
    /// and numbers the blanks. The same seed always gives the same version.
    pub fn instance(&self, seed: u64) -> std::result::Result<Instance, String> {
        let mut rng = Rng::new(seed ^ hash(&self.id));
        let mut inst = Instance {
            seed,
            prompt: self.prompt.clone(),
            choices: Vec::new(),
            multiple: false,
            blanks: 0,
            explanation: self.explanation.clone(),
            unit: self.unit.clone(),
        };
        match self.kind {
            QuestionKind::MultipleChoice => {
                let order = self.choice_order(&mut rng);
                inst.choices = order
                    .iter()
                    .map(|&i| self.choices[i].text.clone())
                    .collect();
                inst.multiple = self.choices.iter().filter(|c| c.correct).count() > 1;
            }
            QuestionKind::TrueFalse => {
                inst.choices = vec!["True".into(), "False".into()];
            }
            QuestionKind::FillBlank => {
                let (text, n) = number_blanks(&self.prompt);
                inst.prompt = text;
                inst.blanks = n;
            }
            QuestionKind::Template => {
                let t = self.template()?;
                let vars = t.sample(&mut rng)?;
                inst.prompt = fill_placeholders(&self.prompt, &vars)?;
                inst.explanation = fill_placeholders(&self.explanation, &vars)?;
            }
            QuestionKind::ShortAnswer | QuestionKind::Code => {}
        }
        Ok(inst)
    }

    fn choice_order(&self, rng: &mut Rng) -> Vec<usize> {
        let mut order: Vec<usize> = (0..self.choices.len()).collect();
        // Exam papers keep their A, B, C, D order.
        if self.exam.is_some() {
            return order;
        }
        // "All of the above" style choices stay where they were written.
        let pinned = |t: &str| {
            let t = t.to_ascii_lowercase();
            t.contains("of the above") || t.starts_with("both ")
        };
        if !self.choices.iter().any(|c| pinned(&c.text)) {
            rng.shuffle(&mut order);
        }
        order
    }

    fn template(&self) -> std::result::Result<Template, String> {
        Template::parse(&self.variables, &self.conditions, &self.answer)
    }

    /// The right answer for a version, as it would be written.
    pub fn expected(&self, seed: u64) -> std::result::Result<String, String> {
        let mut rng = Rng::new(seed ^ hash(&self.id));
        Ok(match self.kind {
            QuestionKind::MultipleChoice => {
                let right: Vec<String> = self
                    .choices
                    .iter()
                    .filter(|c| c.correct)
                    .map(|c| c.text.clone())
                    .collect();
                right.join("; ")
            }
            QuestionKind::TrueFalse => match parse_bool(&self.answer) {
                Some(true) => "True".into(),
                Some(false) => "False".into(),
                None => self.answer.clone(),
            },
            QuestionKind::ShortAnswer | QuestionKind::Code => self.answer.clone(),
            QuestionKind::FillBlank => blanks(&self.prompt)
                .iter()
                .map(|alts| alts.first().cloned().unwrap_or_default())
                .collect::<Vec<_>>()
                .join("; "),
            QuestionKind::Template => {
                let t = self.template()?;
                let vars = t.sample(&mut rng)?;
                let v = t.answer.eval(&vars)?;
                let mut s = format_number(v, self.decimals);
                if let Some(u) = &self.unit {
                    s.push(' ');
                    s.push_str(u);
                }
                s
            }
        })
    }

    /// Marks an answer. Short answers come back ungraded (`correct: None`):
    /// they need AI or the student's own judgment.
    pub fn grade(&self, seed: u64, response: &Response) -> std::result::Result<Grade, String> {
        let expected = self.expected(seed)?;
        let correct = match self.kind {
            QuestionKind::MultipleChoice => {
                let mut rng = Rng::new(seed ^ hash(&self.id));
                let order = self.choice_order(&mut rng);
                let mut picked: Vec<usize> = response
                    .choices
                    .iter()
                    .filter_map(|&shown| order.get(shown).copied())
                    .collect();
                picked.sort_unstable();
                picked.dedup();
                let right: Vec<usize> = (0..self.choices.len())
                    .filter(|&i| self.choices[i].correct)
                    .collect();
                Some(!picked.is_empty() && picked == right)
            }
            QuestionKind::TrueFalse => {
                let given = response
                    .choices
                    .first()
                    .map(|&i| i == 0)
                    .or_else(|| parse_bool(&response.text));
                Some(given.is_some() && given == parse_bool(&self.answer))
            }
            QuestionKind::FillBlank => {
                let want = blanks(&self.prompt);
                Some(
                    !want.is_empty()
                        && want.len() == response.blanks.len()
                        && want
                            .iter()
                            .zip(&response.blanks)
                            .all(|(alts, given)| alts.iter().any(|a| same_text(a, given))),
                )
            }
            QuestionKind::Template => {
                let mut rng = Rng::new(seed ^ hash(&self.id));
                let t = self.template()?;
                let vars = t.sample(&mut rng)?;
                let want = t.answer.eval(&vars)?;
                Some(
                    match expr::read_answer(&strip_unit(&response.text, self.unit.as_deref())) {
                        Ok(given) => numbers_match(given, want, self.decimals),
                        Err(_) => false,
                    },
                )
            }
            QuestionKind::ShortAnswer | QuestionKind::Code => None,
        };
        Ok(Grade {
            correct,
            score: match correct {
                Some(true) => 1.0,
                _ => 0.0,
            },
            expected,
            feedback: String::new(),
        })
    }

    /// Checks that a question can be shown and marked, with a message saying
    /// what to fix if not.
    pub fn validate(&self) -> std::result::Result<(), String> {
        if self.prompt.trim().is_empty() {
            return Err("Write the question first.".into());
        }
        match self.kind {
            QuestionKind::MultipleChoice => {
                if self
                    .choices
                    .iter()
                    .filter(|c| !c.text.trim().is_empty())
                    .count()
                    < 2
                {
                    return Err("A multiple choice question needs at least two choices.".into());
                }
                if !self.choices.iter().any(|c| c.correct) {
                    return Err("Tick the right choice.".into());
                }
            }
            QuestionKind::TrueFalse => {
                if parse_bool(&self.answer).is_none() {
                    return Err("Choose whether the statement is true or false.".into());
                }
            }
            QuestionKind::FillBlank => {
                if blanks(&self.prompt).is_empty() {
                    return Err("Mark each blank with double braces, like {{answer}}.".into());
                }
            }
            QuestionKind::Template => {
                if self.answer.trim().is_empty() {
                    return Err("Write the answer formula.".into());
                }
                // Try a spread of versions so a formula that only sometimes
                // fails is caught now rather than in an exam.
                for seed in 0..25 {
                    self.instance(seed)?;
                    self.expected(seed)?;
                }
            }
            QuestionKind::ShortAnswer | QuestionKind::Code => {}
        }
        Ok(())
    }
}

/// A version of a question as shown to the student.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Instance {
    pub seed: u64,
    pub prompt: String,
    /// Choices in the order shown (multiple choice and true/false).
    pub choices: Vec<String>,
    /// More than one choice is right ("select all that apply").
    pub multiple: bool,
    /// How many blanks to fill, numbered (1), (2)… in the prompt.
    pub blanks: usize,
    pub explanation: String,
    pub unit: Option<String>,
}

/// What the student answered.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Response {
    /// Indexes into [`Instance::choices`].
    #[serde(default)]
    pub choices: Vec<usize>,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub blanks: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Grade {
    /// `None` when it couldn't be marked offline.
    pub correct: Option<bool>,
    /// From 0 to 1; partial credit only comes from AI grading.
    pub score: f64,
    pub expected: String,
    pub feedback: String,
}

/// The question text without its `{{…}}` markup, for lists: blanks become
/// a line and template placeholders show their names (`{{d}}` → `d`).
pub fn readable_prompt(kind: QuestionKind, text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find("{{") {
        let Some(len) = rest[start + 2..].find("}}") else {
            break;
        };
        out.push_str(&rest[..start]);
        let inner = rest[start + 2..start + 2 + len].trim();
        out.push_str(if kind == QuestionKind::FillBlank { "___" } else { inner });
        rest = &rest[start + 2 + len + 2..];
    }
    out.push_str(rest);
    out
}

/// `{{answer}}` blanks in a fill-in-the-blank question, each with its
/// accepted spellings.
pub fn blanks(prompt: &str) -> Vec<Vec<String>> {
    let mut out = Vec::new();
    let mut rest = prompt;
    while let Some(start) = rest.find("{{") {
        let Some(len) = rest[start + 2..].find("}}") else {
            break;
        };
        let inner = &rest[start + 2..start + 2 + len];
        let alts: Vec<String> = inner
            .split('|')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if !alts.is_empty() {
            out.push(alts);
        }
        rest = &rest[start + 2 + len + 2..];
    }
    out
}

fn number_blanks(prompt: &str) -> (String, usize) {
    let mut out = String::new();
    let mut n = 0;
    let mut rest = prompt;
    while let Some(start) = rest.find("{{") {
        let Some(len) = rest[start + 2..].find("}}") else {
            break;
        };
        n += 1;
        out.push_str(&rest[..start]);
        out.push_str(&format!("**({n})** \\_\\_\\_\\_\\_"));
        rest = &rest[start + 2 + len + 2..];
    }
    out.push_str(rest);
    (out, n)
}

/// Compares typed text loosely: case, extra spaces, surrounding punctuation
/// and a leading "the"/"a"/"an" don't matter, and numbers compare by value.
fn same_text(want: &str, given: &str) -> bool {
    fn norm(s: &str) -> String {
        let s = s.trim().to_lowercase();
        let s: String = s
            .trim_matches(|c: char| c.is_ascii_punctuation() && c != '-' && c != '+')
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        for article in ["the ", "a ", "an "] {
            if let Some(r) = s.strip_prefix(article) {
                return r.to_string();
            }
        }
        s
    }
    let (w, g) = (norm(want), norm(given));
    if w == g {
        return true;
    }
    match (expr::read_answer(&w), expr::read_answer(&g)) {
        (Ok(a), Ok(b)) if w.chars().any(|c| c.is_ascii_digit()) => numbers_match(b, a, 6),
        _ => false,
    }
}

fn strip_unit(text: &str, unit: Option<&str>) -> String {
    let t = text.trim();
    match unit {
        Some(u) if !u.trim().is_empty() => t
            .strip_suffix(u.trim())
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|| t.to_string()),
        _ => t.to_string(),
    }
}

/// A typed number counts as right when it rounds to the expected value at
/// the question's precision.
pub fn numbers_match(given: f64, want: f64, decimals: u32) -> bool {
    let tolerance = 0.5 * 10f64.powi(-(decimals as i32)) + 1e-9 * want.abs().max(1.0);
    (given - want).abs() <= tolerance
}

/// Replaces `{{expression}}` with its value.
fn fill_placeholders(
    text: &str,
    vars: &HashMap<String, f64>,
) -> std::result::Result<String, String> {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find("{{") {
        let Some(len) = rest[start + 2..].find("}}") else {
            break;
        };
        out.push_str(&rest[..start]);
        let inner = &rest[start + 2..start + 2 + len];
        let v = expr::eval(inner, vars).map_err(|e| format!("In {{{{{inner}}}}}: {e}"))?;
        out.push_str(&format_number(v, 6));
        rest = &rest[start + 2 + len + 2..];
    }
    out.push_str(rest);
    Ok(out)
}

#[derive(Debug, Clone)]
enum VarSpec {
    Range { min: f64, max: f64, step: f64 },
    OneOf(Vec<f64>),
    Formula(expr::Expr),
}

#[derive(Debug, Clone)]
struct Template {
    vars: Vec<(String, VarSpec)>,
    conditions: Vec<expr::Expr>,
    answer: expr::Expr,
}

fn decimals_in(s: &str) -> u32 {
    s.trim()
        .split_once('.')
        .map(|(_, f)| f.len() as u32)
        .unwrap_or(0)
}

fn parse_var(line: &str) -> std::result::Result<(String, VarSpec), String> {
    let valid_name = |n: &str| {
        !n.is_empty()
            && n.chars()
                .next()
                .is_some_and(|c| c.is_alphabetic() || c == '_')
            && n.chars().all(|c| c.is_alphanumeric() || c == '_')
    };
    // `v = d / t` is worked out from the others.
    let colon = line.find(':');
    let equals = line.find('=');
    if let Some(eq) = equals.filter(|e| colon.is_none_or(|c| *e < c)) {
        let name = line[..eq].trim();
        if !valid_name(name) {
            return Err(format!("\"{name}\" can't be a variable name"));
        }
        let f = expr::parse(&line[eq + 1..]).map_err(|e| format!("In {name}: {e}"))?;
        return Ok((name.to_string(), VarSpec::Formula(f)));
    }
    let Some(c) = colon else {
        return Err(format!(
            "Write \"{line}\" as name: 1 to 10, or name = formula"
        ));
    };
    let name = line[..c].trim();
    if !valid_name(name) {
        return Err(format!("\"{name}\" can't be a variable name"));
    }
    let spec = line[c + 1..].trim();
    if let Some(f) = spec.strip_prefix('=') {
        let f = expr::parse(f).map_err(|e| format!("In {name}: {e}"))?;
        return Ok((name.to_string(), VarSpec::Formula(f)));
    }
    let lower = spec.to_ascii_lowercase();
    let num = |s: &str| -> std::result::Result<f64, String> {
        expr::eval(s.trim(), &HashMap::new()).map_err(|e| format!("In {name}: {e}"))
    };
    if let Some((lo, rest)) = lower.split_once(" to ").or_else(|| lower.split_once("..")) {
        let (hi, step) = match rest.split_once("step") {
            Some((h, s)) => (h, Some(s)),
            None => (rest, None),
        };
        let (min, max) = (num(lo)?, num(hi)?);
        if min > max {
            return Err(format!("In {name}: the range starts above where it ends"));
        }
        let step = match step {
            Some(s) => num(s)?,
            None => {
                let d = decimals_in(lo).max(decimals_in(hi));
                10f64.powi(-(d as i32))
            }
        };
        if step <= 0.0 || !step.is_finite() {
            return Err(format!("In {name}: the step must be above zero"));
        }
        if (max - min) / step > 1e7 {
            return Err(format!("In {name}: the step is too small for that range"));
        }
        return Ok((name.to_string(), VarSpec::Range { min, max, step }));
    }
    let list = lower.strip_prefix("one of").unwrap_or(&lower);
    let values = list
        .split(',')
        .map(num)
        .collect::<std::result::Result<Vec<_>, _>>()?;
    if values.is_empty() {
        return Err(format!("In {name}: no values given"));
    }
    Ok((name.to_string(), VarSpec::OneOf(values)))
}

impl Template {
    fn parse(
        vars: &[String],
        conditions: &[String],
        answer: &str,
    ) -> std::result::Result<Template, String> {
        let vars = vars
            .iter()
            .filter(|l| !l.trim().is_empty())
            .map(|l| parse_var(l))
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let conditions = conditions
            .iter()
            .filter(|l| !l.trim().is_empty())
            .map(|c| expr::parse(c).map_err(|e| format!("In the condition \"{c}\": {e}")))
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let answer = expr::parse(answer.lines().next().unwrap_or("").trim())
            .map_err(|e| format!("In the answer formula: {e}"))?;
        Ok(Template {
            vars,
            conditions,
            answer,
        })
    }

    /// Picks values that meet every condition and give a usable answer.
    fn sample(&self, rng: &mut Rng) -> std::result::Result<HashMap<String, f64>, String> {
        let mut last_err =
            String::from("No values met the conditions. Widen the ranges or relax a condition.");
        for _ in 0..500 {
            let mut vals = HashMap::new();
            let mut ok = true;
            for (name, spec) in &self.vars {
                let v = match spec {
                    VarSpec::Range { min, max, step } => {
                        let n = ((max - min) / step + 1e-9).floor() as u64;
                        let k = rng.below(n + 1);
                        let v = min + k as f64 * step;
                        // Keep decimal steps tidy (0.1 * 3 is 0.30000000000000004).
                        (v * 1e9).round() / 1e9
                    }
                    VarSpec::OneOf(list) => list[rng.below(list.len() as u64) as usize],
                    VarSpec::Formula(f) => match f.eval(&vals) {
                        Ok(v) if v.is_finite() => v,
                        Ok(_) => {
                            ok = false;
                            break;
                        }
                        Err(e) => return Err(format!("In {name}: {e}")),
                    },
                };
                vals.insert(name.clone(), v);
            }
            if !ok {
                continue;
            }
            let mut pass = true;
            for c in &self.conditions {
                if c.eval(&vals)? == 0.0 {
                    pass = false;
                    break;
                }
            }
            if !pass {
                continue;
            }
            match self.answer.eval(&vals) {
                Ok(v) if v.is_finite() => return Ok(vals),
                Ok(_) => last_err = "The answer formula gives no number for some values (such as dividing by zero). Add a condition to rule those out.".into(),
                Err(e) => return Err(format!("In the answer formula: {e}")),
            }
        }
        Err(last_err)
    }
}

/// A small, fast random generator (SplitMix64). Templates only need values
/// that look random and repeat for the same seed.
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Rng {
        Rng(seed ^ 0x9E37_79B9_7F4A_7C15)
    }

    pub fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// A number from 0 up to (not including) `n`.
    pub fn below(&mut self, n: u64) -> u64 {
        if n == 0 {
            0
        } else {
            self.next_u64() % n
        }
    }

    pub fn shuffle<T>(&mut self, items: &mut [T]) {
        for i in (1..items.len()).rev() {
            let j = self.below(i as u64 + 1) as usize;
            items.swap(i, j);
        }
    }
}

/// A stable hash (FNV-1a), so a question's versions don't change between
/// runs or app versions.
pub fn hash(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

/// A language name as written in a code fence: lower case, one word
/// (`C++` becomes `cpp`, `C#` becomes `csharp`).
pub fn clean_language(lang: Option<&str>) -> Option<String> {
    let l = lang?.trim().trim_start_matches("```").trim().to_ascii_lowercase();
    let l = match l.as_str() {
        "c++" | "cplusplus" | "c plus plus" => "cpp".to_string(),
        "c#" | "c sharp" => "csharp".to_string(),
        "js" | "node" | "nodejs" => "javascript".to_string(),
        "ts" => "typescript".to_string(),
        "py" | "python3" => "python".to_string(),
        "shell" | "sh" | "terminal" => "bash".to_string(),
        _ => l.split_whitespace().next().unwrap_or("").to_string(),
    };
    let ok = !l.is_empty() && l.len() <= 20 && l.chars().all(|c| c.is_ascii_alphanumeric() || "+#-_.".contains(c));
    ok.then_some(l)
}

/// Code without the fence around it, if the whole text is one fenced block.
pub fn unfence(text: &str) -> String {
    let t = text.trim();
    for fence in ["~~~~", "```", "~~~"] {
        if let Some(rest) = t.strip_prefix(fence) {
            if let Some(body) = rest.strip_suffix(fence) {
                if let Some(nl) = body.find('\n') {
                    let inner = &body[nl + 1..];
                    if !inner.contains(&format!("\n{fence}")) {
                        return inner.trim_end_matches(['\n', '\r']).to_string();
                    }
                }
            }
        }
    }
    text.trim_matches('\n').to_string()
}

fn slug(text: &str) -> String {
    let mut out = String::new();
    for c in text.chars() {
        if c.is_alphanumeric() {
            out.extend(c.to_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
        if out.chars().count() >= 40 {
            break;
        }
    }
    let out = out.trim_end_matches('-').to_string();
    if out.is_empty() {
        "question".into()
    } else {
        out
    }
}

fn body_of(input: &QuestionInput) -> String {
    let mut s = input.prompt.trim().to_string();
    s.push('\n');
    let section = |s: &mut String, name: &str, text: &str| {
        let text = text.trim();
        if !text.is_empty() {
            s.push_str(&format!("\n## {name}\n{text}\n"));
        }
    };
    match input.kind {
        QuestionKind::MultipleChoice => {
            let list = input
                .choices
                .iter()
                .filter(|c| !c.text.trim().is_empty())
                .map(|c| {
                    let text = c.text.trim().replace('\n', " ");
                    format!("- [{}] {text}", if c.correct { "x" } else { " " })
                })
                .collect::<Vec<_>>()
                .join("\n");
            section(&mut s, "Choices", &list);
        }
        QuestionKind::TrueFalse => {
            let a = match parse_bool(&input.answer) {
                Some(true) => "True",
                Some(false) => "False",
                None => "",
            };
            section(&mut s, "Answer", a);
        }
        QuestionKind::ShortAnswer => section(&mut s, "Answer", &input.answer),
        QuestionKind::Code => {
            let code = unfence(&input.answer);
            if !code.trim().is_empty() {
                let lang = clean_language(input.language.as_deref()).unwrap_or_default();
                let fence = if code.contains("```") { "~~~~" } else { "```" };
                section(&mut s, "Answer", &format!("{fence}{lang}\n{}\n{fence}", code.trim_end()));
            }
        }
        QuestionKind::FillBlank => {}
        QuestionKind::Template => {
            let bullets = |lines: &[String]| {
                lines
                    .iter()
                    .map(|l| l.trim())
                    .filter(|l| !l.is_empty())
                    .map(|l| format!("- {}", l.trim_start_matches("- ")))
                    .collect::<Vec<_>>()
                    .join("\n")
            };
            section(&mut s, "Variables", &bullets(&input.variables));
            section(&mut s, "Conditions", &bullets(&input.conditions));
            section(&mut s, "Answer", input.answer.lines().next().unwrap_or(""));
        }
    }
    section(&mut s, "Explanation", &input.explanation);
    s
}

/// One answer, appended to `.studyaid/attempts.jsonl` for the weak-areas
/// view and stats.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attempt {
    pub path: String,
    pub correct: bool,
    #[serde(default)]
    pub score: Option<f64>,
    /// "quiz" or "exam".
    pub mode: String,
    #[serde(default)]
    pub exam: Option<String>,
    /// For graded work: why it lost marks, and what was written.
    #[serde(default)]
    pub why: Option<String>,
    #[serde(default)]
    pub my_answer: Option<String>,
    /// The on-screen quiz it's part of, so scrapping the quiz can take it
    /// back out.
    #[serde(default)]
    pub quiz: Option<String>,
}

impl Vault {
    /// Questions in a topic, and in all its subtopics when `recursive` is
    /// set. Files that can't be read as questions are skipped.
    pub fn list_questions(&self, topic: &str, recursive: bool) -> Result<Vec<Question>> {
        let dir = self.abs(topic)?;
        if !dir.is_dir() {
            return Err(Error::NotFound(topic.to_string()));
        }
        let mut out = Vec::new();
        let walker = walkdir::WalkDir::new(&dir)
            .max_depth(if recursive { usize::MAX } else { 2 })
            .into_iter()
            .filter_entry(|e| {
                // Uploaded exams are kept apart from a topic's own questions.
                e.depth() == 0
                    || !(e.file_name().to_string_lossy().starts_with('.')
                        || e.file_type().is_dir() && crate::exams::is_exams_dir(e.path()))
            });
        for entry in walker.flatten() {
            let p = entry.path();
            let in_dir = p
                .parent()
                .and_then(|d| d.file_name())
                .is_some_and(|n| n == QUESTIONS_DIR);
            if !entry.file_type().is_file() || !in_dir || p.extension().is_none_or(|e| e != "md") {
                continue;
            }
            let Some(rel) = self.rel(p) else { continue };
            let Ok(text) = fs::read_to_string(p) else {
                continue;
            };
            if let Ok(mut q) = Question::from_markdown(&rel, &text) {
                self.settle_topic(&mut q);
                out.push(q);
            }
        }
        // Exam questions go in paper order (2 before 10, 4a before 4b).
        out.sort_by(|a, b| {
            let num = |q: &Question| q.number.as_deref().map(crate::exams::natural_key);
            match (num(a), num(b)) {
                (Some(x), Some(y)) => x.cmp(&y),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => std::cmp::Ordering::Equal,
            }
            .then(a.created.cmp(&b.created))
            .then_with(|| a.path.cmp(&b.path))
        });
        Ok(out)
    }

    pub fn read_question(&self, path: &str) -> Result<Question> {
        if paths::file_name(paths::parent(path)) != QUESTIONS_DIR {
            return Err(Error::InvalidPath(path.to_string()));
        }
        let mut q = Question::from_markdown(path, &self.read_text(path)?)?;
        self.settle_topic(&mut q);
        Ok(q)
    }

    /// Creates a question, or rewrites an existing one. Extra properties
    /// added by hand are kept.
    pub fn save_question(&self, input: &QuestionInput, today: NaiveDate) -> Result<Question> {
        if input.prompt.trim().is_empty() {
            return Err(bad("Write the question first."));
        }
        let (rel, mut doc) = match &input.path {
            Some(path) => {
                if paths::parent(paths::parent(path)) != input.topic.trim_matches('/')
                    || paths::file_name(paths::parent(path)) != QUESTIONS_DIR
                    || !path.ends_with(".md")
                {
                    return Err(Error::InvalidPath(path.clone()));
                }
                (path.clone(), Document::parse(&self.read_text(path)?)?)
            }
            None => {
                let topic_dir = self.abs(&input.topic)?;
                if !topic_dir.is_dir() || input.topic.trim_matches('/').is_empty() {
                    return Err(Error::NotFound(input.topic.clone()));
                }
                let dir = topic_dir.join(QUESTIONS_DIR);
                let id = uuid::Uuid::new_v4().to_string();
                let name = format!("{}-{}.md", slug(&input.prompt), &id[..8]);
                let file = unique_path(&dir, &name);
                let rel = self.rel(&file).unwrap_or_default();
                let mut doc = Document::default();
                doc.set("id", id);
                doc.set("type", "question");
                doc.set("created", today.format("%Y-%m-%d").to_string());
                (rel, doc)
            }
        };
        doc.set("kind", input.kind.id());
        let owner = crate::exams::exam_owner(input.topic.trim_matches('/'));
        match (owner, input.covers.as_deref().map(|c| c.trim().trim_matches('/'))) {
            (Some(owner), Some(c)) if !c.is_empty() && c != owner => doc.set("covers", c.to_string()),
            _ => doc.remove("covers"),
        }
        match input.number.as_deref().map(str::trim) {
            Some(n) if !n.is_empty() && owner.is_some() => doc.set("number", n.to_string()),
            _ => doc.remove("number"),
        }
        match input.source.as_deref().map(str::trim) {
            Some(s) if !s.is_empty() => doc.set("source", s.to_string()),
            _ => doc.remove("source"),
        }
        if input.kind == QuestionKind::Template {
            doc.set(
                "decimals",
                input.decimals.unwrap_or(DEFAULT_DECIMALS).min(10) as u64,
            );
            match input.unit.as_deref().map(str::trim) {
                Some(u) if !u.is_empty() => doc.set("unit", u.to_string()),
                _ => doc.remove("unit"),
            }
        } else {
            doc.remove("decimals");
            doc.remove("unit");
        }
        match clean_language(input.language.as_deref()) {
            Some(l) if input.kind == QuestionKind::Code => doc.set("language", l),
            _ => doc.remove("language"),
        }
        doc.body = body_of(input);
        // Check the question as it will be read back, before writing it.
        let check = Question::from_markdown(&rel, &doc.to_markdown())?;
        check.validate().map_err(bad)?;
        let abs = self.abs(&rel)?;
        if let Some(parent) = abs.parent() {
            fs::create_dir_all(parent).at(parent)?;
        }
        write_atomic(&abs, doc.to_markdown().as_bytes())?;
        self.read_question(&rel)
    }

    /// Records an answer for the weak-areas view and stats.
    pub fn log_attempt(&self, attempt: &Attempt, today: NaiveDate) -> Result<()> {
        let q = self.read_question(&attempt.path)?;
        let mut line = serde_json::json!({
            "at": chrono::Local::now().to_rfc3339(),
            "date": today,
            "question": q.id,
            "path": q.path,
            "topic": q.topic,
            "kind": q.kind,
            "correct": attempt.correct,
            "score": attempt.score.unwrap_or(if attempt.correct { 1.0 } else { 0.0 }),
            "mode": attempt.mode,
            "exam": attempt.exam,
        });
        let text = |t: &Option<String>| t.as_deref().map(str::trim).filter(|t| !t.is_empty()).map(String::from);
        if let Some(why) = text(&attempt.why) {
            line["why"] = why.into();
        }
        if let Some(mine) = text(&attempt.my_answer) {
            line["myAnswer"] = mine.into();
        }
        if let Some(quiz) = text(&attempt.quiz) {
            line["quiz"] = quiz.into();
        }
        let log = self.app_dir().join("attempts.jsonl");
        if let Some(dir) = log.parent() {
            fs::create_dir_all(dir).at(dir)?;
        }
        let mut f = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log)
            .at(&log)?;
        writeln!(f, "{line}").at(&log)
    }

    /// Takes back every answer logged for a quiz that was scrapped. Other
    /// lines, even unreadable ones, are kept as they are.
    pub fn forget_quiz(&self, quiz: &str) -> Result<()> {
        let log = self.app_dir().join("attempts.jsonl");
        if quiz.is_empty() || !log.is_file() {
            return Ok(());
        }
        let text = fs::read_to_string(&log).at(&log)?;
        let of_quiz = |line: &str| {
            serde_json::from_str::<serde_json::Value>(line).is_ok_and(|l| l["quiz"] == quiz)
        };
        let kept: String = text
            .split_inclusive('\n')
            .filter(|l| !of_quiz(l))
            .collect();
        write_atomic(&log, kept.as_bytes())
    }

    /// Picks questions for an exam: shuffled, and spread evenly over the
    /// chosen topics (each topic includes its subtopics).
    pub fn exam_questions(
        &self,
        topics: &[String],
        count: usize,
        seed: u64,
    ) -> Result<Vec<Question>> {
        let mut rng = Rng::new(seed);
        let mut seen = std::collections::HashSet::new();
        let mut pools: Vec<Vec<Question>> = Vec::new();
        for t in topics {
            let mut qs: Vec<Question> = self
                .list_questions(t, true)?
                .into_iter()
                .filter(|q| seen.insert(q.path.clone()))
                .collect();
            rng.shuffle(&mut qs);
            if !qs.is_empty() {
                pools.push(qs);
            }
        }
        let mut out = Vec::new();
        let mut round = 0;
        while out.len() < count && pools.iter().any(|p| round < p.len()) {
            let mut order: Vec<usize> = (0..pools.len()).collect();
            rng.shuffle(&mut order);
            for i in order {
                if out.len() >= count {
                    break;
                }
                if let Some(q) = pools[i].get(round) {
                    out.push(q.clone());
                }
            }
            round += 1;
        }
        rng.shuffle(&mut out);
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (tempfile::TempDir, Vault, NaiveDate) {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::create(dir.path()).unwrap();
        v.create_topic("", "Physics").unwrap();
        v.create_topic("Physics", "Motion").unwrap();
        (dir, v, NaiveDate::from_ymd_opt(2026, 12, 1).unwrap())
    }

    fn input(topic: &str, kind: QuestionKind, prompt: &str) -> QuestionInput {
        QuestionInput {
            path: None,
            topic: topic.into(),
            kind,
            prompt: prompt.into(),
            choices: vec![],
            answer: String::new(),
            explanation: String::new(),
            variables: vec![],
            conditions: vec![],
            decimals: None,
            unit: None,
            source: None,
            covers: None,
            number: None,
            language: None,
        }
    }

    #[test]
    fn code_questions_keep_their_language_and_solution() {
        let (_d, v, today) = setup();
        let mut i = input("Physics", QuestionKind::Code, "Write a function `double(x)` that returns twice x.");
        i.answer = "```python\ndef double(x):\n    return 2 * x\n```".into();
        i.language = Some("Python3".into());
        let q = v.save_question(&i, today).unwrap();
        assert_eq!(q.kind, QuestionKind::Code);
        assert_eq!(q.language.as_deref(), Some("python"));
        assert_eq!(q.answer, "def double(x):\n    return 2 * x");
        let text = std::fs::read_to_string(v.abs(&q.path).unwrap()).unwrap();
        assert!(text.contains("language: python"));
        assert!(text.contains("## Answer\n```python\ndef double(x):"));
        // Graded by AI or the student, like a short answer.
        let g = q.grade(1, &Response { text: "def double(x): return x+x".into(), ..Default::default() }).unwrap();
        assert_eq!(g.correct, None);
        assert_eq!(g.expected, "def double(x):\n    return 2 * x");
        assert_eq!(clean_language(Some("C++")).as_deref(), Some("cpp"));
        assert_eq!(QuestionKind::from_id("coding"), Some(QuestionKind::Code));
    }

    #[test]
    fn multiple_choice_round_trip_and_grading() {
        let (_d, v, today) = setup();
        let mut i = input(
            "Physics",
            QuestionKind::MultipleChoice,
            "Which is a vector?",
        );
        i.choices = vec![
            Choice {
                text: "Speed".into(),
                correct: false,
            },
            Choice {
                text: "Velocity".into(),
                correct: true,
            },
            Choice {
                text: "Mass".into(),
                correct: false,
            },
        ];
        i.explanation = "Velocity has a direction.".into();
        let q = v.save_question(&i, today).unwrap();
        assert!(q.path.starts_with("Physics/Questions/which-is-a-vector-"));
        let text = v.read_text(&q.path).unwrap();
        assert!(text.contains("kind: multiple-choice"));
        assert!(text.contains("## Choices\n- [ ] Speed\n- [x] Velocity\n- [ ] Mass"));
        assert!(text.contains("## Explanation\nVelocity has a direction."));
        assert_eq!(q.kind, QuestionKind::MultipleChoice);
        assert_eq!(q.topic, "Physics");

        for seed in 0..10 {
            let inst = q.instance(seed).unwrap();
            let right = inst.choices.iter().position(|c| c == "Velocity").unwrap();
            let wrong = (right + 1) % 3;
            let r = |c: usize| Response {
                choices: vec![c],
                ..Default::default()
            };
            assert_eq!(q.grade(seed, &r(right)).unwrap().correct, Some(true));
            assert_eq!(q.grade(seed, &r(wrong)).unwrap().correct, Some(false));
            assert_eq!(
                q.grade(seed, &Response::default()).unwrap().correct,
                Some(false)
            );
        }
        assert_eq!(q.expected(0).unwrap(), "Velocity");
        // Different seeds give different orders at least sometimes.
        let orders: std::collections::HashSet<_> =
            (0..10).map(|s| q.instance(s).unwrap().choices).collect();
        assert!(orders.len() > 1);
    }

    #[test]
    fn select_all_that_apply() {
        let (_d, v, today) = setup();
        let mut i = input(
            "Physics",
            QuestionKind::MultipleChoice,
            "Which are scalars?",
        );
        i.choices = vec![
            Choice {
                text: "Speed".into(),
                correct: true,
            },
            Choice {
                text: "Velocity".into(),
                correct: false,
            },
            Choice {
                text: "Mass".into(),
                correct: true,
            },
        ];
        let q = v.save_question(&i, today).unwrap();
        let inst = q.instance(3).unwrap();
        assert!(inst.multiple);
        let pos = |t: &str| inst.choices.iter().position(|c| c == t).unwrap();
        let both = Response {
            choices: vec![pos("Mass"), pos("Speed")],
            ..Default::default()
        };
        let one = Response {
            choices: vec![pos("Mass")],
            ..Default::default()
        };
        assert_eq!(q.grade(3, &both).unwrap().correct, Some(true));
        assert_eq!(q.grade(3, &one).unwrap().correct, Some(false));
    }

    #[test]
    fn true_false_fill_blank_and_short_answer() {
        let (_d, v, today) = setup();
        let mut tf = input(
            "Physics",
            QuestionKind::TrueFalse,
            "Light travels faster than sound.",
        );
        tf.answer = "true".into();
        let tf = v.save_question(&tf, today).unwrap();
        assert!(v.read_text(&tf.path).unwrap().contains("## Answer\nTrue"));
        let pick = |c: usize| Response {
            choices: vec![c],
            ..Default::default()
        };
        assert_eq!(tf.grade(0, &pick(0)).unwrap().correct, Some(true));
        assert_eq!(tf.grade(0, &pick(1)).unwrap().correct, Some(false));

        let fb = input(
            "Physics",
            QuestionKind::FillBlank,
            "Force equals {{mass}} times {{acceleration|accel}}.",
        );
        let fb = v.save_question(&fb, today).unwrap();
        let inst = fb.instance(0).unwrap();
        assert_eq!(inst.blanks, 2);
        assert!(inst.prompt.contains("**(1)**") && !inst.prompt.contains("{{"));
        let fill = |a: &str, b: &str| Response {
            blanks: vec![a.into(), b.into()],
            ..Default::default()
        };
        assert_eq!(
            fb.grade(0, &fill(" The Mass ", "accel.")).unwrap().correct,
            Some(true)
        );
        assert_eq!(
            fb.grade(0, &fill("weight", "acceleration"))
                .unwrap()
                .correct,
            Some(false)
        );
        assert_eq!(fb.expected(0).unwrap(), "mass; acceleration");

        let mut sa = input("Physics", QuestionKind::ShortAnswer, "Explain inertia.");
        sa.answer = "An object's resistance to changes in motion.".into();
        let sa = v.save_question(&sa, today).unwrap();
        let g = sa
            .grade(
                0,
                &Response {
                    text: "it resists".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(g.correct, None);
        assert_eq!(g.expected, "An object's resistance to changes in motion.");
    }

    #[test]
    fn templates_make_fresh_numbers_and_check_answers() {
        let (_d, v, today) = setup();
        let mut i = input(
            "Physics/Motion",
            QuestionKind::Template,
            "A car travels {{d}} km in {{t}} hours. What is its average speed? (Twice that is {{2*d/t}}.)",
        );
        i.variables = vec![
            "d: 50 to 300 step 10".into(),
            "t: one of 2, 4, 5".into(),
            "v = d / t".into(),
        ];
        i.conditions = vec!["v < 100".into()];
        i.answer = "v".into();
        i.unit = Some("km/h".into());
        i.explanation = "Speed is {{d}} / {{t}} = {{v}} km/h.".into();
        let q = v.save_question(&i, today).unwrap();
        let text = v.read_text(&q.path).unwrap();
        assert!(
            text.contains("## Variables\n- d: 50 to 300 step 10\n- t: one of 2, 4, 5\n- v = d / t")
        );
        assert!(text.contains("## Conditions\n- v < 100"));
        assert!(text.contains("unit: km/h"));

        let mut prompts = std::collections::HashSet::new();
        for seed in 0..30 {
            let inst = q.instance(seed).unwrap();
            assert!(!inst.prompt.contains("{{"));
            prompts.insert(inst.prompt.clone());
            // Pull d and t back out of the text to check the answer.
            let nums: Vec<f64> = inst
                .prompt
                .split(|c: char| !(c.is_ascii_digit() || c == '.'))
                .filter_map(|s| s.trim_end_matches('.').parse().ok())
                .collect();
            let (d, t) = (nums[0], nums[1]);
            assert!(d / t < 100.0, "condition holds");
            assert_eq!(
                inst.explanation,
                format!("Speed is {} / {} = {} km/h.", d, t, format_number(d / t, 6))
            );
            let right = format_number(d / t, 2);
            let ok = |s: &str| {
                q.grade(
                    seed,
                    &Response {
                        text: s.into(),
                        ..Default::default()
                    },
                )
                .unwrap()
                .correct
            };
            assert_eq!(ok(&right), Some(true), "{right}");
            assert_eq!(ok(&format!("{right} km/h")), Some(true));
            assert_eq!(ok(&format!("{d}/{t}")), Some(true));
            assert_eq!(ok(&format_number(d / t + 1.0, 2)), Some(false));
            assert_eq!(ok("fast"), Some(false));
            assert_eq!(q.expected(seed).unwrap(), format!("{right} km/h"));
        }
        assert!(prompts.len() > 10, "versions vary");
        // The same seed always gives the same version.
        assert_eq!(q.instance(7).unwrap(), q.instance(7).unwrap());
    }

    #[test]
    fn decimal_ranges_and_precision() {
        let mut q = Question::from_markdown(
            "T/Questions/x.md",
            "---\nkind: template\ndecimals: 1\n---\nArea of a circle of radius {{r}}?\n\n## Variables\n- r: 0.5 to 2.5\n\n## Answer\npi * r^2\n",
        )
        .unwrap();
        q.id = "x".into();
        assert_eq!(q.decimals, 1);
        for seed in 0..20 {
            let inst = q.instance(seed).unwrap();
            let r: f64 = inst
                .prompt
                .split("radius ")
                .nth(1)
                .unwrap()
                .trim_end_matches('?')
                .parse()
                .unwrap();
            assert!((0.5..=2.5).contains(&r));
            assert_eq!((r * 10.0).round() / 10.0, r, "steps of 0.1");
            let a = std::f64::consts::PI * r * r;
            let g = |s: String| {
                q.grade(
                    seed,
                    &Response {
                        text: s,
                        ..Default::default()
                    },
                )
                .unwrap()
                .correct
            };
            assert_eq!(g(format!("{:.1}", a)), Some(true));
            assert_eq!(g(format!("{:.1}", a + 0.2)), Some(false));
        }
    }

    #[test]
    fn broken_templates_are_refused_with_a_reason() {
        let (_d, v, today) = setup();
        let mut i = input("Physics", QuestionKind::Template, "What is {{a}} / {{b}}?");
        i.variables = vec!["a: 1 to 5".into(), "b: 0 to 0".into()];
        i.answer = "a / b".into();
        let e = v.save_question(&i, today).unwrap_err().to_string();
        assert!(e.contains("dividing by zero"), "{e}");

        i.variables = vec!["a: 1 to 5".into(), "b: 1 to 5".into()];
        i.answer = "a / c".into();
        let e = v.save_question(&i, today).unwrap_err().to_string();
        assert!(e.contains("unknown name \"c\""), "{e}");

        i.answer = "a / b".into();
        i.conditions = vec!["a > 10".into()];
        let e = v.save_question(&i, today).unwrap_err().to_string();
        assert!(e.contains("No values met the conditions"), "{e}");

        i.conditions = vec![];
        i.variables = vec!["a 1 to 5".into()];
        assert!(v.save_question(&i, today).is_err());
    }

    #[test]
    fn other_validation() {
        let (_d, v, today) = setup();
        let mut mc = input("Physics", QuestionKind::MultipleChoice, "Pick one");
        mc.choices = vec![
            Choice {
                text: "A".into(),
                correct: false,
            },
            Choice {
                text: "B".into(),
                correct: false,
            },
        ];
        assert!(v
            .save_question(&mc, today)
            .unwrap_err()
            .to_string()
            .contains("Tick the right choice"));
        let fb = input("Physics", QuestionKind::FillBlank, "No blanks here");
        assert!(v
            .save_question(&fb, today)
            .unwrap_err()
            .to_string()
            .contains("double braces"));
        let tf = input("Physics", QuestionKind::TrueFalse, "Maybe?");
        assert!(v.save_question(&tf, today).is_err());
        assert!(v
            .save_question(&input("Physics", QuestionKind::ShortAnswer, "  "), today)
            .is_err());
        assert!(v
            .save_question(&input("Nowhere", QuestionKind::ShortAnswer, "Q"), today)
            .is_err());
        // Nothing was written for the refused ones.
        assert!(v.list_questions("Physics", true).unwrap().is_empty());
    }

    #[test]
    fn edits_keep_extra_properties_and_stay_in_place() {
        let (_d, v, today) = setup();
        let mut i = input("Physics", QuestionKind::ShortAnswer, "What is work?");
        i.answer = "Force times distance.".into();
        let q = v.save_question(&i, today).unwrap();
        let text = v
            .read_text(&q.path)
            .unwrap()
            .replace("type: question", "type: question\ndifficulty: hard");
        v.write_note(&q.path, &text).unwrap();
        i.path = Some(q.path.clone());
        i.answer = "Force times displacement.".into();
        let q2 = v.save_question(&i, today).unwrap();
        assert_eq!(q2.path, q.path);
        assert_eq!(q2.id, q.id);
        let text = v.read_text(&q.path).unwrap();
        assert!(text.contains("difficulty: hard"));
        assert!(text.contains("Force times displacement."));
        i.topic = "Physics/Motion".into();
        assert!(v.save_question(&i, today).is_err(), "can't move by editing");
    }

    #[test]
    fn labels_hide_markup() {
        assert_eq!(
            readable_prompt(QuestionKind::Template, "Go {{d}} km in {{ t }} h, twice {{2*d}}"),
            "Go d km in t h, twice 2*d"
        );
        assert_eq!(readable_prompt(QuestionKind::FillBlank, "Cells divide by {{mitosis}}."), "Cells divide by ___.");
    }

    #[test]
    fn hand_written_files_are_read_and_kinds_inferred() {
        let q = Question::from_markdown(
            "Bio/Questions/a.md",
            "What is ATP?\n\n## answer:\nThe cell's energy currency.\n\n```\n## Choices\n```\n",
        )
        .unwrap();
        assert_eq!(q.kind, QuestionKind::ShortAnswer);
        assert!(q.answer.starts_with("The cell's energy currency."));
        let q =
            Question::from_markdown("Bio/Questions/b.md", "Cells divide by {{mitosis}}.").unwrap();
        assert_eq!(q.kind, QuestionKind::FillBlank);
        let q = Question::from_markdown("Bio/Questions/c.md", "Water is wet.\n\n## Answer\nTrue")
            .unwrap();
        assert_eq!(q.kind, QuestionKind::TrueFalse);
        let q = Question::from_markdown("Bio/Questions/d.md", "Pick\n\n## Choices\n* [x] A\n* B\n")
            .unwrap();
        assert_eq!(q.kind, QuestionKind::MultipleChoice);
        assert_eq!(q.choices.len(), 2);
        assert!(q.choices[0].correct && !q.choices[1].correct);
        assert_eq!(q.topic, "Bio");
    }

    #[test]
    fn exams_spread_over_topics_and_attempts_are_logged() {
        let (_d, v, today) = setup();
        v.create_topic("", "Chemistry").unwrap();
        for n in 0..6 {
            let mut a = input(
                "Physics/Motion",
                QuestionKind::ShortAnswer,
                &format!("Physics {n}"),
            );
            a.answer = "x".into();
            v.save_question(&a, today).unwrap();
        }
        for n in 0..2 {
            v.save_question(
                &input("Chemistry", QuestionKind::ShortAnswer, &format!("Chem {n}")),
                today,
            )
            .unwrap();
        }
        let picked = v
            .exam_questions(&["Physics".into(), "Chemistry".into()], 4, 42)
            .unwrap();
        assert_eq!(picked.len(), 4);
        assert_eq!(picked.iter().filter(|q| q.topic == "Chemistry").count(), 2);
        // Asking for more than exist gives everything once.
        let all = v
            .exam_questions(
                &[
                    "Physics".into(),
                    "Physics/Motion".into(),
                    "Chemistry".into(),
                ],
                50,
                1,
            )
            .unwrap();
        assert_eq!(all.len(), 8);

        v.log_attempt(
            &Attempt {
                path: picked[0].path.clone(),
                correct: false,
                score: None,
                mode: "exam".into(),
                exam: Some("e1".into()),
                why: None,
                my_answer: None,
                quiz: None,
            },
            today,
        )
        .unwrap();
        let log = std::fs::read_to_string(v.app_dir().join("attempts.jsonl")).unwrap();
        assert!(log.contains("\"correct\":false") && log.contains("\"mode\":\"exam\""));

        // Scrapping a quiz takes back its answers and nothing else.
        for quiz in ["q1", "q2", "q1"] {
            v.log_attempt(
                &Attempt {
                    path: picked[0].path.clone(),
                    correct: true,
                    score: None,
                    mode: "quiz".into(),
                    exam: None,
                    why: None,
                    my_answer: None,
                    quiz: Some(quiz.into()),
                },
                today,
            )
            .unwrap();
        }
        v.forget_quiz("q1").unwrap();
        v.forget_quiz("").unwrap();
        let after = std::fs::read_to_string(v.app_dir().join("attempts.jsonl")).unwrap();
        assert!(after.starts_with(&log) && after.lines().count() == 2);
        assert!(after.contains("\"quiz\":\"q2\"") && !after.contains("\"quiz\":\"q1\""));
    }
}
