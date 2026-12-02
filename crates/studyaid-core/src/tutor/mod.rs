//! The tutor: lessons that probe what you know, plan the shortest route to
//! your goal and teach it one step at a time (predict → teach → check).
//!
//! A lesson is two files:
//! - `Topic/Lessons/<title>.md`, a readable record of the lesson, written by
//!   StudyAid after every step (edits to it are replaced);
//! - `.studyaid/lessons/<id>.json`, its working state: the conversation with
//!   the model, the plan, the question waiting for an answer and the stats.
//!
//! This module decides what happens; the desktop shell sends the requests.
//! [`Lesson::request`] gives the next request, [`Lesson::apply`] takes the
//! model's answer, runs the tools and says whether to go on or wait for the
//! learner, and [`Lesson::answer`] / [`Lesson::reply`] take the learner's turn.

pub mod prompts;
pub mod tools;

use std::fmt::Write as _;
use std::fs;

use chrono::{DateTime, FixedOffset, Local, NaiveDate};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ai::convo::{
    Block, CacheRetention, ConvoRequest, ConvoResponse, Effort, Message, Role, Stop, Usage,
};
use crate::ai::pricing::estimate_tokens;
use crate::error::IoContext;
use crate::frontmatter::Document;
use crate::vault::write_atomic;
use crate::{paths, Error, Result, Vault};

/// The folder in each topic that holds its lessons (hidden from the tree
/// and left out of shared topics: lessons are personal).
pub use crate::vault::LESSONS_DIR;
pub const PROFILE_NOTE: &str = "Learner profile.md";
const STATE_DIR: &str = "lessons";
/// Kept word for word when a lesson is condensed.
pub const KEEP_TAIL_TOKENS: u64 = 20_000;
/// How many times in a row a cut-off answer is continued.
const MAX_CONTINUES: u32 = 2;
/// The most text one look gives the tutor.
const LOOK_CHARS: usize = 30_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Probe,
    Teach,
    Done,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Status {
    /// The tutor's next step is ready to send (or being sent).
    Working,
    /// A question is waiting for an answer.
    Question,
    /// The tutor finished its turn and waits for a reply.
    Reply,
    /// Stopped by the learner; sending again continues.
    Stopped,
    /// The app closed while the tutor was working.
    Interrupted,
    Failed {
        error: String,
    },
    Done,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuestionKind {
    MultipleChoice,
    FreeRecall,
    Choose,
}

/// A learner's answer to a question.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Answer {
    /// The option picked.
    pub choice: Option<usize>,
    /// Their own answer: free recall, or "Other" on a choose question.
    pub text: Option<String>,
    pub dont_know: bool,
    /// 0 to 100.
    pub confidence: Option<u8>,
    /// Thinking out loud.
    pub thinking: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionItem {
    /// The tool call's id.
    pub id: String,
    pub kind: QuestionKind,
    pub purpose: String,
    pub prompt: String,
    pub options: Vec<String>,
    /// Committed before the learner answers; shown after.
    #[serde(default)]
    pub correct: Option<usize>,
    #[serde(default)]
    pub model_answer: String,
    #[serde(default)]
    pub why: String,
    #[serde(default)]
    pub step: Option<String>,
    #[serde(default)]
    pub answer: Option<Answer>,
    /// For multiple choice, once answered.
    #[serde(default)]
    pub right: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
#[allow(clippy::large_enum_variant)]
pub enum Entry {
    Tutor {
        text: String,
    },
    Question(QuestionItem),
    Learner {
        text: String,
    },
    /// What the tutor did, like "Read Motion.md".
    Activity {
        text: String,
    },
    /// A new part of the lesson, like "Plan and teach".
    Divider {
        text: String,
    },
    Error {
        text: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanStep {
    pub id: String,
    pub label: String,
    pub needs: Vec<String>,
    #[serde(default)]
    pub foundation: bool,
    /// todo, current, done, shaky or known.
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SideQuestion {
    pub quote: String,
    pub question: String,
    pub answer: String,
    /// Whether the main lesson has been told about it.
    #[serde(default)]
    pub told: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LessonStats {
    pub usage: Usage,
    pub cost_micros: u64,
    pub calls: u32,
    /// Input tokens of the latest request: how full the context is.
    pub context: u64,
    pub context_limit: u64,
    pub condensed: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Lesson {
    pub id: String,
    /// Filled in when loaded, from where the lesson's note is now.
    #[serde(default)]
    pub topic: String,
    #[serde(default)]
    pub note: String,
    pub goal: String,
    pub created: DateTime<FixedOffset>,
    pub updated: DateTime<FixedOffset>,
    pub phase: Phase,
    pub status: Status,
    /// The conversation as the model sees it (condensed when long).
    pub messages: Vec<Message>,
    /// The whole lesson as the learner sees it.
    pub transcript: Vec<Entry>,
    pub plan: Vec<PlanStep>,
    /// Tool results waiting to go back with the learner's answer.
    #[serde(default)]
    pub held_results: Vec<Block>,
    /// Messages typed while the tutor worked, sent with the next step.
    #[serde(default)]
    pub steers: Vec<String>,
    #[serde(default)]
    pub hand_off: Option<String>,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub side_questions: Vec<SideQuestion>,
    #[serde(default)]
    pub stats: LessonStats,
    /// The material the learner chose to be taught from.
    #[serde(default)]
    pub sources: Vec<String>,
    #[serde(default)]
    continues: u32,
}

/// What to do after the model's answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Next {
    /// Send the next request.
    Continue,
    /// Wait for the learner.
    Wait,
    Done,
}

/// The settings a request is built from.
#[derive(Debug, Clone)]
pub struct RequestOptions {
    pub system: String,
    pub max_tokens: u32,
    pub effort: Effort,
    pub cache: CacheRetention,
    /// "multiple_choice", "free_recall" or "mixed".
    pub quiz_style: String,
}

/// A lesson in a topic's list.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LessonInfo {
    pub id: String,
    pub note: String,
    pub goal: String,
    pub created: DateTime<FixedOffset>,
    pub updated: DateTime<FixedOffset>,
    pub phase: Phase,
    pub status: Status,
    pub summary: String,
    pub steps: usize,
    pub steps_done: usize,
}

fn now() -> DateTime<FixedOffset> {
    Local::now().fixed_offset()
}

fn short(s: &str, n: usize) -> String {
    let t: String = s.chars().take(n).collect();
    if t.len() < s.len() {
        format!("{t}…")
    } else {
        t
    }
}

fn letters(i: usize) -> char {
    (b'A' + (i % 26) as u8) as char
}

fn str_field(v: &Value, k: &str) -> String {
    v[k].as_str().unwrap_or_default().trim().to_string()
}

/// Something a lesson is taught from.
#[derive(Debug, Clone, PartialEq)]
pub struct Source {
    pub path: String,
    /// A PDF's page count.
    pub pages: Option<usize>,
    /// The pages to read first, such as "40-48".
    pub range: Option<String>,
}

impl Source {
    pub fn new(path: &str) -> Source {
        Source {
            path: path.into(),
            pages: None,
            range: None,
        }
    }

    /// `Book.pdf#page=40-48`, or the bare path.
    pub fn link(&self) -> String {
        match &self.range {
            Some(r) => format!("{}#page={r}", self.path),
            None => self.path.clone(),
        }
    }
}

impl Lesson {
    /// A new lesson toward `goal` in `topic`.
    pub fn new(topic: &str, goal: &str) -> Lesson {
        Lesson::from_material(topic, goal, &[])
    }

    /// A new lesson taught from `sources` (paths, with a page count for
    /// PDFs whose text has been read) before anything else.
    pub fn from_material(topic: &str, goal: &str, sources: &[Source]) -> Lesson {
        let at = now();
        let goal = goal.trim().to_string();
        let mut first = format!("Lesson topic: {topic}\nMy goal: {goal}\n\n");
        if sources.is_empty() {
            first.push_str("Start by probing what I already know. Read my record and the topic's material first.");
        } else {
            first.push_str("Teach me from my own material first. It's what my course uses:\n");
            for s in sources {
                let _ = write!(first, "- {}", s.path);
                if let Some(n) = s.pages {
                    let _ = write!(first, " ({n} pages)");
                }
                if let Some(r) = &s.range {
                    let _ = write!(first, ": this topic is on pages {r}, so read those first");
                }
                first.push('\n');
            }
            if sources.iter().any(|s| s.range.is_some()) {
                first.push_str("\nI've marked the pages my topic is on. Teach mainly from those, and look at other pages only when they're needed (for something those pages assume, say). Follow their terms, notation, examples and order. Then start by probing what I already know; read my record too.");
            } else {
                first.push_str("\nFind where my goal is covered in it before planning, and follow its terms, notation, examples and order. Then start by probing what I already know; read my record too.");
            }
        }
        Lesson {
            id: uuid::Uuid::new_v4().simple().to_string()[..12].to_string(),
            topic: topic.to_string(),
            note: String::new(),
            goal: goal.clone(),
            created: at,
            updated: at,
            phase: Phase::Probe,
            status: Status::Working,
            messages: vec![Message::user(first)],
            transcript: vec![
                Entry::Learner { text: goal },
                Entry::Divider {
                    text: "Finding out what you know".into(),
                },
            ],
            plan: Vec::new(),
            held_results: Vec::new(),
            steers: Vec::new(),
            hand_off: None,
            summary: String::new(),
            side_questions: Vec::new(),
            stats: LessonStats::default(),
            sources: sources.iter().map(Source::link).collect(),
            continues: 0,
        }
    }

    /// The question waiting for an answer, if any.
    pub fn pending_question(&self) -> Option<&QuestionItem> {
        if self.status != Status::Question {
            return None;
        }
        self.transcript.iter().rev().find_map(|e| match e {
            Entry::Question(q) if q.answer.is_none() => Some(q),
            _ => None,
        })
    }

    /// Whether the conversation ends with a message for the model to answer.
    pub fn ready_to_send(&self) -> bool {
        self.messages.last().is_some_and(|m| m.role == Role::User)
    }

    /// The next request to the model.
    pub fn request(&self, o: &RequestOptions) -> ConvoRequest {
        let style = match o.quiz_style.as_str() {
            "multiple_choice" => "Ask multiple choice questions unless a step needs the learner's own words.",
            "free_recall" => "Prefer free recall questions; use multiple choice only to separate look-alike ideas.",
            _ => "Mix multiple choice and free recall, whichever tests the step best.",
        };
        ConvoRequest {
            // Fixed for the whole lesson, so the prompt's start stays cached.
            system: format!("{}\n\n# This library\nQuiz style: {style}", o.system.trim()),
            tools: tools::all(),
            messages: self.messages.clone(),
            max_tokens: o.max_tokens,
            effort: Some(o.effort),
            cache: o.cache,
            cache_key: Some(format!("studyaid-lesson-{}", self.id)),
            stream: true,
        }
    }

    /// Adds the model's answer, runs its tools and says what's next.
    pub fn apply(&mut self, v: &Vault, resp: ConvoResponse, today: NaiveDate) -> Next {
        self.updated = now();
        if resp.stop == Stop::Refused {
            self.status = Status::Failed {
                error: "The model declined to continue this lesson.".into(),
            };
            return Next::Wait;
        }
        let blocks = resp.blocks;
        self.messages.push(Message {
            role: Role::Assistant,
            blocks: blocks.clone(),
        });
        let mut results: Vec<Block> = Vec::new();
        let mut asked = false;
        let mut finished = false;
        for b in &blocks {
            match b {
                Block::Text { text } if !text.trim().is_empty() => {
                    self.transcript.push(Entry::Tutor {
                        text: text.trim().to_string(),
                    })
                }
                Block::ToolUse {
                    id, name, input, ..
                } => {
                    let (content, is_error) = if name == tools::ASK {
                        if asked {
                            ("Only one question at a time: this one was not shown. Ask it after the learner answers the first.".to_string(), true)
                        } else {
                            match self.add_question(id, input) {
                                Ok(()) => {
                                    asked = true;
                                    continue;
                                }
                                Err(e) => (e, true),
                            }
                        }
                    } else {
                        let r = self.run_tool(v, name, input, today);
                        if name == tools::FINISH && r.is_ok() {
                            finished = true;
                        }
                        match r {
                            Ok(s) => (s, false),
                            Err(e) => (e, true),
                        }
                    };
                    results.push(Block::ToolResult {
                        id: id.clone(),
                        name: name.clone(),
                        content,
                        is_error,
                    });
                }
                _ => {}
            }
        }

        if resp.stop == Stop::MaxTokens {
            self.continues += 1;
            if self.continues > MAX_CONTINUES {
                self.status = Status::Failed {
                    error: "The tutor's answers kept getting cut off. Try again, or raise the length limit in Settings → Tutor.".into(),
                };
                return Next::Wait;
            }
        } else {
            self.continues = 0;
        }

        if finished && !asked {
            self.phase = Phase::Done;
            self.status = Status::Done;
            // Close the conversation properly, in case it's continued later.
            self.messages.push(Message {
                role: Role::User,
                blocks: results,
            });
            self.messages
                .push(Message::assistant("The lesson is finished."));
            return Next::Done;
        }
        if asked {
            self.held_results = results;
            self.status = Status::Question;
            return Next::Wait;
        }
        let cut_off = resp.stop == Stop::MaxTokens;
        if results.is_empty() && !cut_off && self.steers.is_empty() {
            // The tutor said its piece and waits for a reply.
            self.status = Status::Reply;
            return Next::Wait;
        }
        let mut blocks = results;
        if cut_off {
            blocks.push(Block::Text {
                text: "Your last message was cut off by the length limit. Continue from where it stopped, more briefly.".into(),
            });
        }
        self.push_user(blocks);
        self.status = Status::Working;
        Next::Continue
    }

    /// Sends a user message, with any steering and side questions added.
    fn push_user(&mut self, mut blocks: Vec<Block>) {
        let mut notes = Vec::new();
        for s in self.steers.drain(..) {
            notes.push(format!("The learner wrote while you were working: {s}"));
        }
        for q in self.side_questions.iter_mut().filter(|q| !q.told) {
            q.told = true;
            notes.push(format!(
                "On the side, the learner asked about \"{}\": {} (answered separately: {})",
                short(&q.quote, 200),
                q.question,
                short(&q.answer, 400)
            ));
        }
        if !notes.is_empty() {
            blocks.push(Block::Text {
                text: notes.join("\n"),
            });
        }
        if blocks.is_empty() {
            blocks.push(Block::Text {
                text: "Continue.".into(),
            });
        }
        self.messages.push(Message {
            role: Role::User,
            blocks,
        });
    }

    fn add_question(&mut self, id: &str, input: &Value) -> std::result::Result<(), String> {
        let kind = match input["kind"].as_str() {
            Some("multiple_choice") => QuestionKind::MultipleChoice,
            Some("free_recall") => QuestionKind::FreeRecall,
            Some("choose") => QuestionKind::Choose,
            _ => return Err("kind must be multiple_choice, free_recall or choose.".into()),
        };
        let prompt = str_field(input, "prompt");
        if prompt.is_empty() {
            return Err("The question needs a prompt.".into());
        }
        let options: Vec<String> = input["options"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|o| o.as_str())
                    .map(|s| s.trim().to_string())
                    .collect()
            })
            .unwrap_or_default();
        let correct = input["correct"].as_u64().map(|c| c as usize);
        match kind {
            QuestionKind::MultipleChoice => {
                if options.len() < 2 {
                    return Err("A multiple choice question needs at least two options.".into());
                }
                if !correct.is_some_and(|c| c < options.len()) {
                    return Err(
                        "Commit to the right option first: set correct to its index.".into(),
                    );
                }
            }
            QuestionKind::Choose if options.is_empty() => {
                return Err("A choose question needs options.".into())
            }
            QuestionKind::FreeRecall if str_field(input, "answer").is_empty() => {
                return Err("Commit to a model answer first: set answer.".into())
            }
            _ => {}
        }
        self.transcript.push(Entry::Question(QuestionItem {
            id: id.to_string(),
            kind,
            purpose: str_field(input, "purpose"),
            prompt,
            options,
            correct,
            model_answer: str_field(input, "answer"),
            why: str_field(input, "why"),
            step: input["step"].as_str().map(String::from),
            answer: None,
            right: None,
        }));
        Ok(())
    }

    fn run_tool(
        &mut self,
        v: &Vault,
        name: &str,
        input: &Value,
        today: NaiveDate,
    ) -> std::result::Result<String, String> {
        match name {
            tools::LOOK => {
                let path = str_field(input, "path");
                let pages = str_field(input, "pages");
                let text = v
                    .look_with(
                        &path,
                        Some(pages.as_str()).filter(|p| !p.is_empty()),
                        LOOK_CHARS,
                    )
                    .map_err(|e| e.to_string())?;
                self.activity(if pages.is_empty() {
                    format!("Read {}", paths::file_name(&path))
                } else {
                    format!("Read {}, pages {pages}", paths::file_name(&path))
                });
                Ok(text)
            }
            tools::SEARCH => {
                let q = str_field(input, "query");
                self.activity(format!("Searched your library for \"{}\"", short(&q, 60)));
                Ok(tools::search(v, &q))
            }
            tools::RECORD => {
                let t = str_field(input, "topic");
                let t = if t.is_empty() { self.topic.clone() } else { t };
                self.activity(format!(
                    "Looked at your record for {}",
                    paths::file_name(&t)
                ));
                Ok(tools::learner_record(v, &t, today))
            }
            tools::PROFILE => {
                let p = str_field(input, "profile");
                if p.is_empty() {
                    return Err("The profile is empty.".into());
                }
                let dir = paths::join(&self.topic, LESSONS_DIR);
                fs::create_dir_all(v.abs(&dir).map_err(|e| e.to_string())?)
                    .map_err(|e| e.to_string())?;
                let body = format!(
                    "# Learner profile\n\nThe tutor keeps this up to date, and reads it before every lesson in {}. You can edit it.\n\n{}\n",
                    paths::file_name(&self.topic),
                    p
                );
                v.write_note(&tools::profile_path(&self.topic), &body)
                    .map_err(|e| e.to_string())?;
                self.activity("Updated your learner profile".into());
                Ok("Saved.".into())
            }
            tools::HAND_OFF => {
                if self.phase != Phase::Probe {
                    return Err("Probing is already over.".into());
                }
                let summary = format!(
                    "Goal: {}\nFloor: {}\nCeiling: {}\n{}",
                    str_field(input, "goal"),
                    str_field(input, "floor"),
                    str_field(input, "ceiling"),
                    str_field(input, "summary")
                );
                self.hand_off = Some(summary);
                self.phase = Phase::Teach;
                self.transcript.push(Entry::Divider {
                    text: "Plan and teach".into(),
                });
                Ok("You are now the teacher. Make the plan with set_plan, then teach it step by step.".into())
            }
            tools::SET_PLAN => {
                let steps = input["steps"].as_array().ok_or("steps must be a list.")?;
                let mut plan: Vec<PlanStep> = Vec::new();
                for s in steps {
                    let id = str_field(s, "id");
                    if id.is_empty() || plan.iter().any(|p| p.id == id) {
                        return Err(format!("Each step needs its own id (\"{id}\")."));
                    }
                    let old = self
                        .plan
                        .iter()
                        .find(|p| p.id == id)
                        .map(|p| p.state.clone());
                    plan.push(PlanStep {
                        label: str_field(s, "label"),
                        needs: s["needs"]
                            .as_array()
                            .map(|a| {
                                a.iter()
                                    .filter_map(|x| x.as_str().map(String::from))
                                    .collect()
                            })
                            .unwrap_or_default(),
                        foundation: s["foundation"].as_bool().unwrap_or(false),
                        state: old.unwrap_or_else(|| "todo".into()),
                        id,
                    });
                }
                let ids: Vec<String> = plan.iter().map(|p| p.id.clone()).collect();
                for p in &mut plan {
                    p.needs.retain(|n| ids.contains(n) && n != &p.id);
                }
                if has_cycle(&plan) {
                    return Err(
                        "The plan has a loop: a step can't need itself, even through others."
                            .into(),
                    );
                }
                let first = self.plan.is_empty();
                self.plan = plan;
                self.activity(if first {
                    "Made a plan".into()
                } else {
                    "Changed the plan".into()
                });
                Ok(format!("The map shows {} steps.", self.plan.len()))
            }
            tools::MARK_STEP => {
                let id = str_field(input, "id");
                let state = str_field(input, "state");
                if !["todo", "current", "done", "shaky", "known"].contains(&state.as_str()) {
                    return Err("Unknown state.".into());
                }
                let step = self
                    .plan
                    .iter_mut()
                    .find(|p| p.id == id)
                    .ok_or(format!("No step \"{id}\" in the plan."))?;
                if state == "current" {
                    // One current step at a time.
                    let target = id.clone();
                    step.state = state;
                    for p in self
                        .plan
                        .iter_mut()
                        .filter(|p| p.id != target && p.state == "current")
                    {
                        p.state = "todo".into();
                    }
                } else {
                    step.state = state;
                }
                Ok("Updated.".into())
            }
            tools::FINISH => {
                self.summary = str_field(input, "summary");
                self.transcript.push(Entry::Divider {
                    text: "Lesson finished".into(),
                });
                if !self.summary.is_empty() {
                    self.transcript.push(Entry::Tutor {
                        text: format!("**Summary.** {}", self.summary),
                    });
                }
                Ok("Finished.".into())
            }
            _ => Err(format!("There's no tool called {name}.")),
        }
    }

    fn activity(&mut self, text: String) {
        self.transcript.push(Entry::Activity { text });
    }

    /// Takes the learner's answer to the waiting question.
    pub fn answer(&mut self, a: Answer) -> Result<()> {
        if self.status != Status::Question {
            return Err(Error::Refused(
                "There's no question waiting for an answer.".into(),
            ));
        }
        let q = self
            .transcript
            .iter_mut()
            .rev()
            .find_map(|e| match e {
                Entry::Question(q) if q.answer.is_none() => Some(q),
                _ => None,
            })
            .ok_or_else(|| Error::Refused("There's no question waiting for an answer.".into()))?;
        let mut a = a;
        a.text = a
            .text
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty());
        a.thinking = a
            .thinking
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty());
        if !a.dont_know && a.choice.is_none() && a.text.is_none() {
            return Err(Error::Refused(
                "Answer the question, or choose \"I don't know\".".into(),
            ));
        }
        if a.choice.is_some_and(|c| c >= q.options.len()) {
            return Err(Error::Refused("That option doesn't exist.".into()));
        }
        let mut r = String::new();
        if a.dont_know {
            r.push_str("The learner said they don't know. Treat this as a gap to fill, not a wrong answer.");
            q.right = (q.kind == QuestionKind::MultipleChoice).then_some(false);
        } else {
            match q.kind {
                QuestionKind::MultipleChoice => {
                    let c = a.choice.unwrap_or(usize::MAX);
                    let right = Some(c) == q.correct;
                    q.right = Some(right);
                    let picked = q.options.get(c).cloned().unwrap_or_default();
                    let _ = write!(r, "The learner chose {}) {picked}", letters(c));
                    if right {
                        r.push_str(", which is right.");
                    } else if let Some(k) = q.correct {
                        let _ = write!(
                            r,
                            ", which is wrong. The right option was {}) {}.",
                            letters(k),
                            q.options[k]
                        );
                    }
                }
                QuestionKind::FreeRecall => {
                    let _ = write!(
                        r,
                        "The learner wrote: \"{}\"\nYour committed answer: \"{}\"\nGrade it strictly against that, naming any partial credit, and tell them.",
                        a.text.clone().unwrap_or_default(),
                        q.model_answer
                    );
                }
                QuestionKind::Choose => match (&a.text, a.choice) {
                    (Some(t), _) => {
                        let _ = write!(r, "The learner chose Other and wrote: \"{t}\"");
                    }
                    (None, Some(c)) => {
                        let _ = write!(r, "The learner chose: {}", q.options[c]);
                    }
                    _ => {}
                },
            }
        }
        if let Some(c) = a.confidence {
            let _ = write!(r, "\nConfidence: {c}%");
            if q.kind == QuestionKind::MultipleChoice && !q.options.is_empty() {
                let _ = write!(
                    r,
                    " (guessing would be right {:.0}% of the time)",
                    100.0 / q.options.len() as f64
                );
            }
            r.push('.');
        }
        if let Some(t) = &a.thinking {
            let _ = write!(r, "\nTheir thinking: \"{t}\"");
        }
        q.answer = Some(a);
        let id = q.id.clone();
        let mut blocks = std::mem::take(&mut self.held_results);
        blocks.push(Block::ToolResult {
            id,
            name: tools::ASK.into(),
            content: r,
            is_error: false,
        });
        self.push_user(blocks);
        self.status = Status::Working;
        self.updated = now();
        Ok(())
    }

    /// A message from the learner. While a question waits, it's sent with a
    /// skipped answer; while the tutor works, it steers the next step.
    pub fn reply(&mut self, text: &str) -> Result<()> {
        let text = text.trim();
        if text.is_empty() {
            return Ok(());
        }
        self.transcript.push(Entry::Learner {
            text: text.to_string(),
        });
        self.updated = now();
        match self.status {
            Status::Question => {
                let id = self
                    .pending_question()
                    .map(|q| q.id.clone())
                    .unwrap_or_default();
                if let Some(Entry::Question(q)) = self
                    .transcript
                    .iter_mut()
                    .rev()
                    .find(|e| matches!(e, Entry::Question(q) if q.id == id))
                {
                    q.answer = Some(Answer::default());
                }
                let mut blocks = std::mem::take(&mut self.held_results);
                blocks.push(Block::ToolResult {
                    id,
                    name: tools::ASK.into(),
                    content: "The learner didn't answer; they wrote to you instead (below).".into(),
                    is_error: false,
                });
                blocks.push(Block::Text {
                    text: text.to_string(),
                });
                self.push_user(blocks);
                self.status = Status::Working;
            }
            Status::Working => self.steers.push(text.to_string()),
            _ => {
                if self.ready_to_send() {
                    // Stopped or failed before the model answered: add to it.
                    if let Some(m) = self.messages.last_mut() {
                        m.blocks.push(Block::Text {
                            text: text.to_string(),
                        });
                    }
                } else {
                    self.push_user(vec![Block::Text {
                        text: text.to_string(),
                    }]);
                }
                if self.phase == Phase::Done {
                    self.phase = Phase::Teach;
                }
                self.status = Status::Working;
            }
        }
        Ok(())
    }

    /// "I already know this" on a plan step.
    pub fn already_know(&mut self, step: &str) -> Result<()> {
        let label = self
            .plan
            .iter()
            .find(|p| p.id == step)
            .map(|p| p.label.clone())
            .ok_or_else(|| Error::NotFound(step.to_string()))?;
        self.reply(&format!(
            "I already know \"{label}\" (step {step}). Check it quickly and skip it if I'm right."
        ))
    }

    /// Records usage from one call.
    pub fn count(&mut self, usage: &Usage, cost: u64, context_limit: u64) {
        self.stats.usage.add(usage);
        self.stats.cost_micros += cost;
        self.stats.calls += 1;
        self.stats.context = usage.total_input();
        self.stats.context_limit = context_limit;
    }

    /// Whether the conversation should be condensed before the next call.
    pub fn needs_condensing(&self, after_tokens: u64) -> bool {
        self.stats.context > after_tokens && self.condense_cut().is_some()
    }

    /// Where to cut: the earliest assistant message such that what follows
    /// is about [`KEEP_TAIL_TOKENS`] long. The kept part starts with the
    /// model's message, so no tool call is separated from its result.
    fn condense_cut(&self) -> Option<usize> {
        let mut size = 0u64;
        let mut cut = None;
        for i in (1..self.messages.len()).rev() {
            size += self.messages[i]
                .blocks
                .iter()
                .map(|b| match b {
                    Block::Text { text } => estimate_tokens(text),
                    Block::ToolUse { input, .. } => estimate_tokens(&input.to_string()),
                    Block::ToolResult { content, .. } => estimate_tokens(content),
                    _ => 1_000,
                })
                .sum::<u64>();
            if self.messages[i].role == Role::Assistant {
                cut = Some(i);
                if size >= KEEP_TAIL_TOKENS {
                    break;
                }
            }
        }
        cut.filter(|&c| c > 1)
    }

    /// The request that condenses the earlier part, or `None` when there's
    /// nothing worth condensing.
    pub fn condense_request(&self, system: &str, max_tokens: u32) -> Option<(ConvoRequest, usize)> {
        let cut = self.condense_cut()?;
        let mut text = String::new();
        if let Some(h) = &self.hand_off {
            let _ = writeln!(text, "Hand-off from probing:\n{h}\n");
        }
        if !self.plan.is_empty() {
            text.push_str("Plan:\n");
            for p in &self.plan {
                let _ = writeln!(
                    text,
                    "- {} [{}] {} (needs: {})",
                    p.id,
                    p.state,
                    p.label,
                    p.needs.join(", ")
                );
            }
            text.push('\n');
        }
        for m in &self.messages[..cut] {
            let who = if m.role == Role::User {
                "LEARNER/TOOLS"
            } else {
                "TUTOR"
            };
            for b in &m.blocks {
                match b {
                    Block::Text { text: t } => {
                        let _ = writeln!(text, "{who}: {t}");
                    }
                    Block::ToolUse { name, input, .. } => {
                        let _ = writeln!(text, "TUTOR called {name}: {input}");
                    }
                    Block::ToolResult { name, content, .. } => {
                        let _ = writeln!(text, "RESULT of {name}: {}", short(content, 1_500));
                    }
                    _ => {}
                }
            }
        }
        Some((
            ConvoRequest {
                system: system.to_string(),
                messages: vec![Message::user(text)],
                max_tokens,
                ..Default::default()
            },
            cut,
        ))
    }

    /// Replaces the conversation before `cut` with the summary. Returns the
    /// messages that were taken out, to keep on disk.
    pub fn condense(&mut self, cut: usize, summary: &str) -> Vec<Message> {
        let old: Vec<Message> = self.messages.drain(..cut).collect();
        self.messages.insert(
            0,
            Message::user(format!(
                "Lesson topic: {}\nMy goal: {}\n\nThe earlier part of this lesson, condensed:\n\n{}",
                self.topic,
                self.goal,
                summary.trim()
            )),
        );
        self.stats.condensed += 1;
        self.stats.context = 0;
        old
    }

    pub fn info(&self) -> LessonInfo {
        LessonInfo {
            id: self.id.clone(),
            note: self.note.clone(),
            goal: self.goal.clone(),
            created: self.created,
            updated: self.updated,
            phase: self.phase,
            status: self.status.clone(),
            summary: self.summary.clone(),
            steps: self.plan.len(),
            steps_done: self
                .plan
                .iter()
                .filter(|p| p.state == "done" || p.state == "known")
                .count(),
        }
    }

    /// The readable note.
    pub fn to_markdown(&self) -> String {
        let mut d = Document::default();
        d.set("lesson", self.id.clone());
        d.set("goal", self.goal.clone());
        d.set("started", self.created.format("%Y-%m-%d %H:%M").to_string());
        d.set(
            "status",
            match self.phase {
                Phase::Probe => "probing",
                Phase::Teach => "teaching",
                Phase::Done => "finished",
            },
        );
        let mut b = String::new();
        let _ = writeln!(b, "# {}\n", self.goal);
        b.push_str("> A lesson with StudyAid's tutor. StudyAid rewrites this note as the lesson goes, so changes made here don't last; open it in StudyAid to continue.\n\n");
        if !self.plan.is_empty() {
            b.push_str("## Plan\n\n");
            for p in &self.plan {
                let mark = match p.state.as_str() {
                    "done" | "known" => "x",
                    _ => " ",
                };
                let _ = writeln!(
                    b,
                    "- [{mark}] {}{}",
                    p.label,
                    if p.state == "shaky" { " (shaky)" } else { "" }
                );
            }
            b.push('\n');
        }
        b.push_str("## Lesson\n\n");
        for e in &self.transcript {
            match e {
                Entry::Tutor { text } => {
                    let _ = writeln!(b, "{text}\n");
                }
                Entry::Learner { text } => {
                    let _ = writeln!(b, "**You:** {text}\n");
                }
                Entry::Divider { text } => {
                    let _ = writeln!(b, "### {text}\n");
                }
                Entry::Activity { .. } | Entry::Error { .. } => {}
                Entry::Question(q) => {
                    let _ = writeln!(b, "**Question.** {}\n", q.prompt);
                    for (i, o) in q.options.iter().enumerate() {
                        let _ = writeln!(b, "- {}) {o}", letters(i));
                    }
                    if !q.options.is_empty() {
                        b.push('\n');
                    }
                    if let Some(a) = &q.answer {
                        let mut said = if a.dont_know {
                            "I don't know".to_string()
                        } else if let Some(t) = &a.text {
                            t.clone()
                        } else if let Some(c) = a.choice {
                            format!(
                                "{}) {}",
                                letters(c),
                                q.options.get(c).cloned().unwrap_or_default()
                            )
                        } else {
                            "(no answer)".into()
                        };
                        if let Some(r) = q.right {
                            said.push_str(if r { " ✓" } else { " ✗" });
                        }
                        let _ = writeln!(b, "**You:** {said}\n");
                        if let Some(t) = &a.thinking {
                            let _ = writeln!(b, "> Thinking: {t}\n");
                        }
                        if !q.why.is_empty() {
                            let _ = writeln!(b, "*Why:* {}\n", q.why);
                        }
                    }
                }
            }
        }
        if !self.side_questions.is_empty() {
            b.push_str("## Side questions\n\n");
            for s in &self.side_questions {
                let _ = writeln!(
                    b,
                    "> {}\n\n**{}**\n\n{}\n",
                    short(&s.quote, 300),
                    s.question,
                    s.answer
                );
            }
        }
        d.body = b;
        d.to_markdown()
    }
}

fn has_cycle(plan: &[PlanStep]) -> bool {
    // Kahn's algorithm: a loop leaves steps that never become free.
    let mut needs: Vec<usize> = plan.iter().map(|p| p.needs.len()).collect();
    let mut free: Vec<usize> = (0..plan.len()).filter(|&i| needs[i] == 0).collect();
    let mut seen = 0;
    while let Some(i) = free.pop() {
        seen += 1;
        for (j, p) in plan.iter().enumerate() {
            if p.needs.contains(&plan[i].id) {
                needs[j] -= 1;
                if needs[j] == 0 {
                    free.push(j);
                }
            }
        }
    }
    seen < plan.len()
}

/// A file name from a goal.
fn title_for(goal: &str) -> String {
    let t: String = goal
        .chars()
        .map(|c| {
            if "\\/:*?\"<>|#^[]".contains(c) {
                ' '
            } else {
                c
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let t: String = t.chars().take(60).collect();
    if t.trim().is_empty() {
        "Lesson".into()
    } else {
        t.trim().to_string()
    }
}

impl Vault {
    fn lesson_state(&self, id: &str) -> std::path::PathBuf {
        self.app_dir().join(STATE_DIR).join(format!("{id}.json"))
    }

    /// Starts a lesson in `topic` and writes its files. Returns it.
    pub fn create_lesson(&self, topic: &str, goal: &str) -> Result<Lesson> {
        let all: Vec<String> = self
            .material(topic)
            .into_iter()
            .map(|m| match m.range {
                Some(r) => format!("{}#page={r}", m.path),
                None => m.path,
            })
            .collect();
        self.create_lesson_from(topic, goal, &all)
    }

    /// Starts a lesson taught from `sources` first: paths in the library, a
    /// PDF's maybe with the pages to read first (`Book.pdf#page=40-48`).
    pub fn create_lesson_from(
        &self,
        topic: &str,
        goal: &str,
        sources: &[String],
    ) -> Result<Lesson> {
        let topic = topic.trim().trim_matches('/');
        if !self.abs(topic)?.is_dir() || topic.is_empty() {
            return Err(Error::NotFound(topic.to_string()));
        }
        if goal.trim().is_empty() {
            return Err(Error::Refused("Say what you'd like to learn first.".into()));
        }
        let sources: Vec<Source> = sources
            .iter()
            .filter_map(|s| {
                let (p, range) = crate::look::split_pages(s);
                let p = p.trim_matches('/').to_string();
                if !self.exists(&p) {
                    return None;
                }
                let pdf = crate::vault::extension(&p) == "pdf";
                let pages = pdf.then(|| self.pdf_text(&p).map(|t| t.len())).flatten();
                Some(Source {
                    path: p,
                    pages,
                    range: range.filter(|_| pdf),
                })
            })
            .collect();
        let mut l = Lesson::from_material(topic, goal, &sources);
        let dir = paths::join(topic, LESSONS_DIR);
        fs::create_dir_all(self.abs(&dir)?).at(self.abs(&dir)?)?;
        let stem = format!("{} {}", l.created.format("%Y-%m-%d"), title_for(goal));
        let mut note = paths::join(&dir, &format!("{stem}.md"));
        let mut n = 2;
        while self.exists(&note) {
            note = paths::join(&dir, &format!("{stem} {n}.md"));
            n += 1;
        }
        l.note = note;
        self.save_lesson(&l)?;
        Ok(l)
    }

    /// Saves the lesson's state and rewrites its note.
    pub fn save_lesson(&self, l: &Lesson) -> Result<()> {
        let state = self.lesson_state(&l.id);
        if let Some(dir) = state.parent() {
            fs::create_dir_all(dir).at(dir)?;
        }
        let json = serde_json::to_vec(l).map_err(|e| Error::Refused(e.to_string()))?;
        write_atomic(&state, &json)?;
        if !l.note.is_empty() {
            let abs = self.abs(&l.note)?;
            if abs.parent().is_some_and(|p| p.is_dir()) {
                write_atomic(&abs, l.to_markdown().as_bytes())?;
            }
        }
        Ok(())
    }

    /// Opens a lesson from its note.
    pub fn load_lesson(&self, note: &str) -> Result<Lesson> {
        let text = self.read_text(note)?;
        let id = Document::parse(&text)?
            .get_str("lesson")
            .ok_or_else(|| Error::Refused(format!("{note} isn't a lesson.")))?;
        let state = self.lesson_state(&id);
        let data = fs::read(&state).at(&state)?;
        let mut l: Lesson = serde_json::from_slice(&data).map_err(|e| {
            Error::Refused(format!("The lesson's saved state couldn't be read ({e})."))
        })?;
        // Where the note is now decides the topic, so moves don't matter.
        l.note = note.to_string();
        let dir = paths::parent(note);
        l.topic = if paths::file_name(dir) == LESSONS_DIR {
            paths::parent(dir).to_string()
        } else {
            dir.to_string()
        };
        Ok(l)
    }

    /// Keeps condensed-away messages, in case they're wanted later.
    pub fn archive_lesson_messages(&self, id: &str, messages: &[Message]) -> Result<()> {
        use std::io::Write;
        let file = self
            .app_dir()
            .join(STATE_DIR)
            .join(format!("{id}.archive.jsonl"));
        let mut f = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&file)
            .at(&file)?;
        for m in messages {
            writeln!(f, "{}", serde_json::to_string(m).unwrap_or_default()).at(&file)?;
        }
        Ok(())
    }

    /// Moves a lesson's note to the trash and deletes its state.
    pub fn delete_lesson(&self, note: &str) -> Result<()> {
        let l = self.load_lesson(note)?;
        self.trash(note)?;
        for f in [format!("{}.json", l.id), format!("{}.archive.jsonl", l.id)] {
            let p = self.app_dir().join(STATE_DIR).join(f);
            if p.exists() {
                fs::remove_file(&p).at(&p)?;
            }
        }
        Ok(())
    }
}

/// The lessons in a topic, newest first.
pub fn list_lessons(v: &Vault, topic: &str) -> Vec<LessonInfo> {
    let dir = paths::join(topic, LESSONS_DIR);
    let Ok(abs) = v.abs(&dir) else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(abs) else {
        return Vec::new();
    };
    let mut out: Vec<LessonInfo> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if !name.ends_with(".md") || name == PROFILE_NOTE {
                return None;
            }
            v.load_lesson(&paths::join(&dir, &name))
                .ok()
                .map(|l| l.info())
        })
        .collect();
    out.sort_by_key(|l| std::cmp::Reverse(l.created));
    out
}

/// The context window of a model, roughly, for the meter.
pub fn context_limit(model: &str) -> u64 {
    let m = model.to_lowercase();
    if m.contains("gemini") {
        1_000_000
    } else if m.contains("claude") {
        200_000
    } else if m.contains("gpt-5") || m.contains("gpt-4.1") {
        400_000
    } else {
        128_000
    }
}

#[cfg(test)]
mod tests;
