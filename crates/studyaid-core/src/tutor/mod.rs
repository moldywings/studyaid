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
pub mod visual;

use std::fmt::Write as _;
use std::fs;

use chrono::{DateTime, FixedOffset, Local, NaiveDate};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ai::convo::{
    Block, CacheRetention, ConvoRequest, ConvoResponse, Effort, Message, Role, Stop, Usage,
};
use crate::ai::grading::Grading;
use crate::ai::pricing::estimate_tokens;
use crate::error::IoContext;
use crate::frontmatter::Document;
use crate::review::{self, ItemKind, ReviewItem, Reviewed};
use crate::srs::Rating;
use crate::vault::write_atomic;
use crate::{paths, Error, Result, Vault};

/// The folder in each topic that holds its lessons (hidden from the tree
/// and left out of shared topics: lessons are personal).
pub use crate::vault::LESSONS_DIR;
pub const PROFILE_NOTE: &str = "Learner profile.md";
/// Right and wrong answers from lessons, for weak areas.
pub const LESSONS_LOG: &str = "lessons.jsonl";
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
    /// A practice session: problems, one at a time.
    Practice,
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
    /// Thinking out loud (on multiple choice; a free recall answer holds
    /// its own reasoning).
    pub thinking: Option<String>,
    /// Photos or PDF pages of their work, saved in the lesson's Media folder.
    pub attachments: Vec<String>,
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
    /// For multiple choice, once answered; for free recall, once the tutor
    /// has graded it (passed as `last_grade` on its next call).
    #[serde(default)]
    pub right: Option<bool>,
}

/// A test run on a learner's code.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeTest {
    pub name: String,
    pub expr: String,
    pub expected: Value,
}

/// A coding problem: what the learner starts from, and the tests.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeTask {
    pub language: String,
    pub starter: String,
    pub tests: Vec<CodeTest>,
}

/// What a drawing is drawn over: a figure or image shown earlier.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Background {
    pub media: String,
    #[serde(default)]
    pub region: Option<visual::Region>,
}

/// Work handed in on a problem.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Work {
    pub text: String,
    /// The drawing, saved in the lesson's Media folder.
    pub drawing: Option<String>,
    pub code: Option<String>,
    /// What the tests said.
    pub results: Option<String>,
    /// Photos or PDF pages of their work, saved in the lesson's Media folder.
    pub attachments: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProblemItem {
    /// Like "p3".
    pub id: String,
    /// The tool call's id.
    pub call: String,
    /// recall, discrimination or composition.
    pub mode: String,
    pub template: String,
    pub ideas: Vec<String>,
    pub prompt: String,
    /// text, drawing or code.
    pub answer_kind: String,
    #[serde(default)]
    pub background: Option<Background>,
    #[serde(default)]
    pub code: Option<CodeTask>,
    /// Committed before the learner starts; shown once concluded.
    pub solution: String,
    #[serde(default)]
    pub work: Vec<Work>,
    #[serde(default)]
    pub hints: u32,
    /// solved, partly, missed or gave_up, once concluded.
    #[serde(default)]
    pub verdict: Option<String>,
    #[serde(default)]
    pub feedback: String,
    /// The recorded ideas and flashcards it tests, and when they come back.
    #[serde(default)]
    pub reviews: Vec<Reviewed>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
#[allow(clippy::large_enum_variant)]
pub enum Entry {
    Tutor {
        text: String,
    },
    Question(QuestionItem),
    Problem(ProblemItem),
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
    /// A figure the tutor drew.
    Figure {
        id: String,
        svg: String,
        /// A copy in the lesson's Media folder, for the note.
        #[serde(default)]
        media: String,
        #[serde(default)]
        caption: String,
        #[serde(default)]
        alt: String,
    },
    /// An interactive demo, run in a sandbox.
    Demo {
        id: String,
        title: String,
        html: String,
        #[serde(default)]
        caption: String,
        /// What went wrong when it ran, if anything.
        #[serde(default)]
        problem: Option<String>,
    },
    /// An image from the library (or part of a PDF page), maybe marked up.
    Image {
        id: String,
        /// The copy in the lesson's Media folder.
        media: String,
        /// Where it came from.
        source: String,
        #[serde(default)]
        page: Option<usize>,
        #[serde(default)]
        region: Option<visual::Region>,
        #[serde(default)]
        marks: Vec<visual::Mark>,
        #[serde(default)]
        caption: String,
        width: u32,
        height: u32,
    },
}

/// A tool call the desktop shell carries out (it needs the window, or the
/// network): the lesson waits for its result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutsideCall {
    pub id: String,
    pub name: String,
    pub input: Value,
}

/// The result of an outside call.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct OutsideReply {
    pub id: String,
    pub content: String,
    pub is_error: bool,
    /// A rendered PDF page (PNG), for show_image.
    pub png: Option<Vec<u8>>,
}

/// A model turn whose tool results aren't all in yet.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Turn {
    results: Vec<Block>,
    pictures: Vec<Block>,
    asked: bool,
    /// A problem was set: wait for the learner's work.
    problem: bool,
    finished: bool,
    cut_off: bool,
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
    /// Tool calls waiting for the desktop shell.
    #[serde(default)]
    pub outside: Vec<OutsideCall>,
    #[serde(default)]
    turn: Option<Turn>,
    /// Things to tell the tutor with the next step (a demo that failed).
    #[serde(default)]
    notes: Vec<String>,
    /// The same, but not worth a step of their own (a changed rating).
    #[serde(default)]
    asides: Vec<String>,
    /// How much of the tutor's text ideas have been taken from, in
    /// characters.
    #[serde(default)]
    pub extracted_chars: usize,
    /// A practice session rather than a lesson.
    #[serde(default)]
    pub practice: bool,
    /// A review session: what it goes over, in order.
    #[serde(default)]
    pub review: Vec<ReviewItem>,
    /// The topic's learner profile as it was before this lesson first changed
    /// it ("" when there was none), so scrapping the lesson can put it back.
    #[serde(default)]
    pub profile_before: Option<String>,
    /// Ended by the learner before the tutor finished.
    #[serde(default)]
    pub ended_early: bool,
}

/// What to do after the model's answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Next {
    /// Send the next request.
    Continue,
    /// Carry out the outside calls, then call [`Lesson::finish_outside`].
    Outside,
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
    /// Extra notes for this library (the rich blocks turned on).
    pub extras: String,
    /// How strict to be with answers.
    pub grading: Grading,
    /// The instructions for practice sessions (used instead of `system`).
    pub practice: String,
    /// Offer web search and page fetching.
    pub research: bool,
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
    pub practice: bool,
    /// Practice: problems set, and solved.
    pub problems: usize,
    pub solved: usize,
}

fn now() -> DateTime<FixedOffset> {
    Local::now().fixed_offset()
}

/// The file extension and media type of an attached picture: JPEG or PNG.
fn picture_kind(bytes: &[u8]) -> (&'static str, &'static str) {
    if bytes.starts_with(&[0xFF, 0xD8]) {
        ("jpg", "image/jpeg")
    } else {
        ("png", "image/png")
    }
}

pub fn short(s: &str, n: usize) -> String {
    let t: String = s.chars().take(n).collect();
    if t.len() < s.len() {
        format!("{t}…")
    } else {
        t
    }
}

fn verdict_label(v: &str) -> &'static str {
    match v {
        "solved" => "Solved",
        "partly" => "Partly right",
        "missed" => "Missed",
        _ => "Gave up",
    }
}

/// Text on one line, cut to `n` characters.
fn one_line(s: &str, n: usize) -> String {
    short(&s.split_whitespace().collect::<Vec<_>>().join(" "), n)
}

/// The topics items come from, by name: "Motion, Forces and 2 more".
fn topics_label(items: &[ReviewItem]) -> String {
    let mut names: Vec<&str> = Vec::new();
    for i in items {
        let n = paths::file_name(&i.topic);
        if !names.contains(&n) {
            names.push(n);
        }
    }
    match names.as_slice() {
        [] => String::new(),
        [a] => a.to_string(),
        [a, b] => format!("{a} and {b}"),
        [a, b, rest @ ..] => format!("{a}, {b} and {} more", rest.len()),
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
            outside: Vec::new(),
            turn: None,
            notes: Vec::new(),
            asides: Vec::new(),
            extracted_chars: 0,
            practice: false,
            review: Vec::new(),
            profile_before: None,
            ended_early: false,
        }
    }

    /// A practice session on `about` in `topic`, starting from `focus`
    /// (ideas picked in the graph, or misses to work on) when given.
    pub fn practice(topic: &str, about: &str, focus: &[String]) -> Lesson {
        let about = about.trim();
        let about = if about.is_empty() {
            "My weakest ideas in this topic"
        } else {
            about
        };
        let mut l = Lesson::from_material(topic, about, &[]);
        let mut first = format!("Practice session in: {topic}\nWhat I want to practice: {about}\n");
        let focus: Vec<&String> = focus
            .iter()
            .filter(|f| !f.trim().is_empty())
            .take(30)
            .collect();
        if !focus.is_empty() {
            first.push_str("\nWork on these:\n");
            for f in focus {
                let _ = writeln!(first, "- {}", f.trim());
            }
        }
        first.push_str("\nCheck my record and the ideas recorded for this topic, then give me the first problem.");
        l.messages = vec![Message::user(first)];
        l.transcript = vec![
            Entry::Learner {
                text: about.to_string(),
            },
            Entry::Divider {
                text: "Practice".into(),
            },
        ];
        l.phase = Phase::Practice;
        l.practice = true;
        l
    }

    /// A review session in `topic` over `items`, which may come from other
    /// topics too.
    pub fn review(topic: &str, items: Vec<ReviewItem>, today: NaiveDate) -> Lesson {
        let mut l = Lesson::practice(topic, &format!("What's due in {}", topics_label(&items)), &[]);
        let mut first = format!(
            "Review session in: {topic}\n\nGo over these {} with me, in this order (prerequisites come first):\n",
            items.len()
        );
        for i in &items {
            let when = match i.due {
                None => "never reviewed".to_string(),
                Some(d) if d < today => format!("due {} days ago", (today - d).num_days()),
                Some(_) => "due today".to_string(),
            };
            let what = match i.kind {
                ItemKind::Idea => one_line(&i.text, 400),
                ItemKind::Card => format!(
                    "Flashcard: {} → {}",
                    one_line(&i.text, 300),
                    one_line(&i.answer, 300)
                ),
            };
            let _ = writeln!(first, "- [{}] {what} ({}; {when})", i.id, i.topic);
        }
        first.push_str("\nThis list is the whole session: don't add to it. Check my record if it helps, then give me the first problem.");
        l.messages = vec![Message::user(first)];
        if let Some(Entry::Divider { text }) = l.transcript.last_mut() {
            *text = "Review".into();
        }
        l.review = items;
        l
    }

    /// How each item last went in this session.
    fn reviewed(&self) -> std::collections::HashMap<&str, Rating> {
        self.transcript
            .iter()
            .filter_map(|e| match e {
                Entry::Problem(p) => Some(&p.reviews),
                _ => None,
            })
            .flatten()
            .filter_map(|r| Some((r.id.as_str(), r.rating?)))
            .collect()
    }

    /// A review session's items still to get right.
    pub fn review_left(&self) -> Vec<&ReviewItem> {
        let done = self.reviewed();
        self.review
            .iter()
            .filter(|i| done.get(i.id.as_str()).is_none_or(|r| *r == Rating::Again))
            .collect()
    }

    /// What a new problem reviews: the ids given in `reviews`, and any idea
    /// named in `ideas` that's recorded.
    fn problem_reviews(&self, v: &Vault, input: &Value) -> std::result::Result<Vec<Reviewed>, String> {
        let list = |k: &str| -> Vec<String> {
            input[k]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|x| x.as_str())
                .map(|x| x.trim().trim_matches(['[', ']']).to_string())
                .filter(|x| !x.is_empty())
                .collect()
        };
        let known = v.knowledge();
        let find = |id: &str| -> Option<Reviewed> {
            if let Some(i) = self.review.iter().find(|i| i.id == id) {
                return Some(Reviewed::of(i));
            }
            let p = known
                .propositions
                .iter()
                .find(|p| p.id == id || p.text == id)?;
            Some(Reviewed {
                id: p.id.clone(),
                kind: ItemKind::Idea,
                topic: p.topic.clone(),
                text: p.text.clone(),
                path: String::new(),
                before: None,
                rating: None,
                date: None,
                days: None,
                early: false,
                options: None,
            })
        };
        let mut out: Vec<Reviewed> = Vec::new();
        for (key, must) in [("reviews", true), ("ideas", false)] {
            for id in list(key) {
                match find(&id) {
                    Some(r) if out.iter().all(|x| x.id != r.id) => out.push(r),
                    None if must => {
                        return Err(format!(
                            "Nothing recorded has the id {id}. Use ids from the review list or known_ideas in reviews, or leave it empty."
                        ))
                    }
                    _ => {}
                }
            }
        }
        out.truncate(8);
        // Prerequisites first, always.
        let done = self.reviewed();
        for i in self.review.iter().filter(|i| out.iter().any(|r| r.id == i.id)) {
            let waiting: Vec<String> = i
                .after
                .iter()
                .filter(|a| !done.contains_key(a.as_str()) && out.iter().all(|r| &r.id != *a))
                .map(|a| format!("[{a}]"))
                .collect();
            if !waiting.is_empty() {
                return Err(format!(
                    "[{}] builds on topics that haven't been reviewed yet. Review {} first.",
                    i.id,
                    waiting.join(", ")
                ));
            }
        }
        Ok(out)
    }

    /// The learner says how well they remembered something a problem
    /// tested, in place of the rating worked out from their answer.
    pub fn rate(
        &mut self,
        v: &Vault,
        problem: &str,
        item: &str,
        rating: Rating,
        today: NaiveDate,
    ) -> Result<()> {
        let lesson = self.id.clone();
        let r = self
            .transcript
            .iter_mut()
            .find_map(|e| match e {
                Entry::Problem(p) if p.id == problem => p.reviews.iter_mut().find(|r| r.id == item),
                _ => None,
            })
            .filter(|r| r.rating.is_some())
            .ok_or_else(|| Error::Refused("That hasn't been reviewed yet.".into()))?;
        if r.rating == Some(rating) {
            return Ok(());
        }
        let day = r.date.unwrap_or(today);
        if !v.undo_review(r, &lesson, problem)? {
            return Err(Error::Refused(
                "It has been reviewed again since, so this rating can't change.".into(),
            ));
        }
        v.record_review(r, rating, &lesson, problem, day)?;
        let name = serde_json::to_value(rating).unwrap_or_default();
        let note = format!(
            "The learner rated how well they remembered [{item}]: {}.{}",
            name.as_str().unwrap_or_default(),
            if rating == Rating::Again && self.review.iter().any(|i| i.id == item) {
                " Bring it back later in this session."
            } else {
                ""
            }
        );
        self.asides.push(note);
        self.updated = now();
        Ok(())
    }

    /// The problem waiting for the learner's work, if any.
    pub fn open_problem(&self) -> Option<&ProblemItem> {
        self.transcript.iter().rev().find_map(|e| match e {
            Entry::Problem(p) if p.verdict.is_none() => Some(p),
            _ => None,
        })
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

    /// Whether the runner has something to do: a request to send, or
    /// outside calls to carry out.
    pub fn can_go(&self) -> bool {
        self.ready_to_send() || !self.outside.is_empty()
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
            // The grading standard and the graph guide are always added, so
            // a library's own version of the instructions still has them.
            system: format!(
                "{}\n\n{}\n\n{}\n\n# This library\nQuiz style: {style}{}",
                if self.practice {
                    format!("{}\n\n{}", o.practice.trim(), prompts::REVIEW_GUIDE)
                } else {
                    o.system.trim().to_string()
                },
                o.grading.tutoring(),
                crate::ai::graphs::GUIDE,
                if o.extras.is_empty() {
                    String::new()
                } else {
                    format!("\n{}", o.extras.trim())
                }
            ),
            tools: if self.practice {
                tools::practice(o.research)
            } else {
                tools::all(o.research)
            },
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
        let mut turn = Turn::default();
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
                    self.apply_grade(input);
                    let (content, is_error) = if name == tools::PROBLEM {
                        if turn.asked || turn.problem {
                            (
                                "Only one question or problem at a time: this one was not shown."
                                    .to_string(),
                                true,
                            )
                        } else {
                            match self.add_problem(v, id, input) {
                                Ok(()) => {
                                    turn.problem = true;
                                    continue;
                                }
                                Err(e) => (e, true),
                            }
                        }
                    } else if name == tools::ASK {
                        if turn.asked || turn.problem {
                            ("Only one question at a time: this one was not shown. Ask it after the learner answers the first.".to_string(), true)
                        } else {
                            match self.add_question(id, input) {
                                Ok(()) => {
                                    turn.asked = true;
                                    continue;
                                }
                                Err(e) => (e, true),
                            }
                        }
                    } else if self.is_outside(v, name, input) {
                        self.outside.push(OutsideCall {
                            id: id.clone(),
                            name: name.clone(),
                            input: input.clone(),
                        });
                        // Filled in when the result comes back.
                        (String::new(), false)
                    } else {
                        let r = self.run_tool(v, name, input, today, &mut turn.pictures);
                        if (name == tools::FINISH || name == tools::FINISH_PRACTICE) && r.is_ok() {
                            turn.finished = true;
                        }
                        match r {
                            Ok(s) => (s, false),
                            Err(e) => (e, true),
                        }
                    };
                    turn.results.push(Block::ToolResult {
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
                self.outside.clear();
                self.status = Status::Failed {
                    error: "The tutor's answers kept getting cut off. Try again, or raise the length limit in Settings → Tutor.".into(),
                };
                return Next::Wait;
            }
        } else {
            self.continues = 0;
        }
        turn.cut_off = resp.stop == Stop::MaxTokens;
        if !self.outside.is_empty() {
            self.turn = Some(turn);
            self.status = Status::Working;
            return Next::Outside;
        }
        let next = self.end_turn(turn);
        if next == Next::Done {
            let _ = v.log_lesson(self, today);
        }
        next
    }

    /// Takes the results of the outside calls and finishes the turn.
    pub fn finish_outside(&mut self, v: &Vault, replies: Vec<OutsideReply>) -> Next {
        let calls = std::mem::take(&mut self.outside);
        let mut turn = self.turn.take().unwrap_or_default();
        for call in calls {
            let reply = replies
                .iter()
                .find(|r| r.id == call.id)
                .cloned()
                .unwrap_or(OutsideReply {
                    id: call.id.clone(),
                    content: "This couldn't be done (no result came back).".into(),
                    is_error: true,
                    png: None,
                });
            let (content, is_error) = match (&reply.png, reply.is_error) {
                (Some(png), false) if call.name == tools::SHOW_IMAGE => {
                    match self.show_page(v, &call, png, &mut turn.pictures) {
                        Ok(s) => (s, false),
                        Err(e) => (e, true),
                    }
                }
                _ => (reply.content, reply.is_error),
            };
            for b in &mut turn.results {
                if let Block::ToolResult {
                    id,
                    content: c,
                    is_error: e,
                    ..
                } = b
                {
                    if *id == call.id {
                        *c = content.clone();
                        *e = is_error;
                    }
                }
            }
        }
        self.updated = now();
        let next = self.end_turn(turn);
        if next == Next::Done {
            let _ = v.log_lesson(self, Local::now().date_naive());
        }
        next
    }

    /// What follows once every tool has its result.
    fn end_turn(&mut self, turn: Turn) -> Next {
        let Turn {
            mut results,
            pictures,
            asked,
            problem,
            finished,
            cut_off,
        } = turn;
        results.extend(pictures);
        if problem {
            // The problem's result goes back with the learner's work (or
            // whatever they write first).
            let call = self
                .open_problem()
                .map(|p| p.call.clone())
                .unwrap_or_default();
            results.push(Block::ToolResult {
                id: call,
                name: tools::PROBLEM.into(),
                content: String::new(),
                is_error: false,
            });
            self.held_results = results;
            self.status = Status::Reply;
            return Next::Wait;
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
        if results.is_empty() && !cut_off && self.steers.is_empty() && self.notes.is_empty() {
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

    /// Whether a tool call is carried out by the desktop shell.
    fn is_outside(&self, v: &Vault, name: &str, input: &Value) -> bool {
        match name {
            tools::SHOW_IMAGE => {
                let path = str_field(input, "path");
                crate::vault::extension(&path) == "pdf" && v.exists(&path)
            }
            _ => tools::OUTSIDE.contains(&name),
        }
    }

    /// The tutor's teaching (never the learner's words) that ideas haven't
    /// been taken from yet, and how long all of it is.
    pub fn unextracted(&self) -> (String, usize) {
        let mut all = String::new();
        for e in &self.transcript {
            match e {
                Entry::Tutor { text } => {
                    all.push_str(text);
                    all.push_str("\n\n");
                }
                Entry::Question(q) if q.answer.is_some() && !q.why.is_empty() => {
                    let _ = write!(all, "{}\n{}\n\n", q.prompt, q.why);
                }
                Entry::Figure { caption, alt, .. } => {
                    let _ = write!(all, "{caption} {alt}\n\n");
                }
                Entry::Problem(p) if p.verdict.is_some() => {
                    let _ = write!(all, "{}\n{}\n{}\n\n", p.prompt, p.solution, p.feedback);
                }
                _ => {}
            }
        }
        let total = all.len();
        let mut from = self.extracted_chars.min(total);
        while !all.is_char_boundary(from) {
            from -= 1;
        }
        (all[from..].to_string(), total)
    }

    /// Ideas the learner picked in their graph to start from.
    pub fn add_focus(&mut self, ideas: &[String]) {
        let ideas: Vec<&String> = ideas
            .iter()
            .filter(|i| !i.trim().is_empty())
            .take(30)
            .collect();
        if ideas.is_empty() {
            return;
        }
        let mut text = String::from("\n\nI picked these ideas in my graph to work on:\n");
        for i in ideas {
            let _ = writeln!(text, "- {}", i.trim());
        }
        text.push_str("Start from them: probe how well I hold each, then teach what's missing between them and my goal.");
        if let Some(Block::Text { text: t }) =
            self.messages.first_mut().and_then(|m| m.blocks.first_mut())
        {
            t.push_str(&text);
        }
    }

    /// A problem the window found with something the tutor showed.
    pub fn demo_problem(&mut self, id: &str, problem: &str) -> bool {
        let problem = short(problem.trim(), 800);
        let mut title = None;
        for e in &mut self.transcript {
            if let Entry::Demo {
                id: d,
                title: t,
                problem: p,
                ..
            } = e
            {
                if d == id && p.is_none() {
                    *p = Some(problem.clone());
                    title = Some(t.clone());
                }
            }
        }
        let Some(title) = title else { return false };
        self.notes.push(format!(
            "Your demo \"{title}\" (id {id}) failed when it ran in the learner's window: {problem}. Fix it by calling demo again with the same id."
        ));
        true
    }

    /// Sends a user message, with any steering and side questions added.
    fn push_user(&mut self, mut blocks: Vec<Block>) {
        let mut notes = Vec::new();
        for s in self.steers.drain(..) {
            notes.push(format!("The learner wrote while you were working: {s}"));
        }
        notes.append(&mut self.notes);
        notes.append(&mut self.asides);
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
        // Tool results come first in a message (Claude requires it).
        blocks.sort_by_key(|b| !matches!(b, Block::ToolResult { .. }));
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

    /// The held tool results, with the open problem's result filled in.
    fn take_held(&mut self, problem: &str) -> Vec<Block> {
        let mut blocks = std::mem::take(&mut self.held_results);
        for b in &mut blocks {
            if let Block::ToolResult { name, content, .. } = b {
                if name == tools::PROBLEM && content.is_empty() {
                    *content = problem.to_string();
                }
            }
        }
        blocks
    }

    fn add_problem(&mut self, v: &Vault, call: &str, input: &Value) -> std::result::Result<(), String> {
        if let Some(p) = self.open_problem() {
            return Err(format!(
                "Problem {} is still open. Conclude it before setting another.",
                p.id
            ));
        }
        let prompt = str_field(input, "prompt");
        let solution = str_field(input, "solution");
        if prompt.is_empty() {
            return Err("The problem needs a prompt.".into());
        }
        if solution.is_empty() {
            return Err("Commit to the full solution first: set solution.".into());
        }
        let mode = str_field(input, "mode");
        if !["recall", "discrimination", "composition"].contains(&mode.as_str()) {
            return Err("mode must be recall, discrimination or composition.".into());
        }
        let answer_kind = match str_field(input, "answer_kind").as_str() {
            "" | "text" => "text",
            "drawing" => "drawing",
            "code" => "code",
            _ => return Err("answer_kind must be text, drawing or code.".into()),
        };
        let code = if answer_kind == "code" {
            let c = &input["code"];
            let tests: Vec<CodeTest> = c["tests"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|t| {
                            Some(CodeTest {
                                name: t["name"].as_str()?.trim().to_string(),
                                expr: t["expr"].as_str()?.trim().to_string(),
                                expected: t.get("expected")?.clone(),
                            })
                        })
                        .filter(|t| !t.expr.is_empty())
                        .take(20)
                        .collect()
                })
                .unwrap_or_default();
            if tests.is_empty() {
                return Err(
                    "A code problem needs tests: code.tests with name, expr and expected.".into(),
                );
            }
            Some(CodeTask {
                language: "javascript".into(),
                starter: c["starter"].as_str().unwrap_or_default().to_string(),
                tests,
            })
        } else {
            None
        };
        let background = match str_field(input, "background") {
            b if b.is_empty() || answer_kind != "drawing" => None,
            b => Some(
                self.transcript
                    .iter()
                    .find_map(|e| match e {
                        Entry::Figure { id, media, .. } if *id == b && !media.is_empty() => {
                            Some(Background {
                                media: media.clone(),
                                region: None,
                            })
                        }
                        Entry::Image {
                            id, media, region, ..
                        } if *id == b => Some(Background {
                            media: media.clone(),
                            region: *region,
                        }),
                        _ => None,
                    })
                    .ok_or_else(|| {
                        format!(
                            "There's no figure or image with id {b} in this session to draw over."
                        )
                    })?,
            ),
        };
        let n = self
            .transcript
            .iter()
            .filter(|e| matches!(e, Entry::Problem(_)))
            .count();
        let reviews = self.problem_reviews(v, input)?;
        // Recorded ideas are in `reviews`; naming one over the open problem
        // would give its answer away.
        let recorded = |i: &str| {
            let i = i.trim().trim_matches(['[', ']']);
            reviews.iter().any(|r| r.id == i || r.text == i)
        };
        let ideas = input["ideas"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|i| i.as_str())
                    .filter(|i| !recorded(i))
                    .map(|i| short(i.trim(), 120))
                    .filter(|i| !i.is_empty())
                    .take(8)
                    .collect()
            })
            .unwrap_or_default();
        self.transcript.push(Entry::Problem(ProblemItem {
            id: format!("p{}", n + 1),
            call: call.to_string(),
            mode,
            template: match str_field(input, "template") {
                t if t.is_empty() => "plain".into(),
                t => t,
            },
            ideas,
            prompt,
            answer_kind: answer_kind.into(),
            background,
            code,
            solution,
            work: Vec::new(),
            hints: 0,
            verdict: None,
            feedback: String::new(),
            reviews,
        }));
        Ok(())
    }

    fn conclude(
        &mut self,
        v: &Vault,
        input: &Value,
        today: NaiveDate,
    ) -> std::result::Result<String, String> {
        let id = str_field(input, "problem");
        let verdict = str_field(input, "verdict");
        if !["solved", "partly", "missed", "gave_up"].contains(&verdict.as_str()) {
            return Err("verdict must be solved, partly, missed or gave_up.".into());
        }
        let open = self.open_problem().map(|p| p.id.clone());
        let lesson = self.id.clone();
        let p = self
            .transcript
            .iter_mut()
            .find_map(|e| match e {
                Entry::Problem(p)
                    if p.id == id || (id.is_empty() && Some(&p.id) == open.as_ref()) =>
                {
                    Some(p)
                }
                _ => None,
            })
            .ok_or_else(|| format!("There's no problem {id}."))?;
        if p.verdict.is_some() {
            return Err(format!("Problem {} is already concluded.", p.id));
        }
        let missed: Vec<&str> = input["missed"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|x| x.as_str())
            .map(|x| x.trim().trim_matches(['[', ']']))
            .filter(|x| p.reviews.iter().any(|r| r.id == *x))
            .collect();
        let helped = p.hints > 0 || p.work.len() > 1;
        let mut said = format!(
            "Problem {} is concluded and its solution is shown to the learner. Wait for them to ask for the next problem.",
            p.id
        );
        for r in &mut p.reviews {
            let rating = if verdict == "solved" || missed.is_empty() {
                review::rating_for(&verdict, helped)
            } else if missed.contains(&r.id.as_str()) {
                Rating::Again
            } else {
                review::rating_for("solved", helped)
            };
            // The card or idea may be gone by now: the verdict still stands.
            if v.record_review(r, rating, &lesson, &p.id, today).is_ok() {
                let _ = match r.days {
                    Some(0) => write!(said, "\n[{}] needs another go today.", r.id),
                    d => write!(said, "\n[{}] comes back in {} days.", r.id, d.unwrap_or(0)),
                };
            }
        }
        p.verdict = Some(verdict);
        p.feedback = str_field(input, "feedback");
        if !self.review.is_empty() {
            let left: Vec<String> = self
                .review_left()
                .iter()
                .map(|i| format!("[{}]", i.id))
                .collect();
            said.push_str(&if left.is_empty() {
                "\nThat was everything in this review.".to_string()
            } else {
                format!("\nStill to review, in order: {}", left.join(", "))
            });
        }
        Ok(said)
    }

    /// The learner asks for a hint on the open problem.
    pub fn hint(&mut self) -> Result<()> {
        let id = match self.open_problem() {
            Some(p) => p.id.clone(),
            None => return Err(Error::Refused("There's no problem open.".into())),
        };
        for e in &mut self.transcript {
            if let Entry::Problem(p) = e {
                if p.id == id {
                    p.hints += 1;
                }
            }
        }
        self.reply("Can I have a hint?")
    }

    /// Work handed in on the open problem. `drawing` is a PNG, saved next to
    /// the session's note and sent to the tutor as a picture.
    pub fn submit_work(&mut self, v: &Vault, work: Work, drawing: Option<&[u8]>) -> Result<()> {
        self.submit_work_with(v, work, drawing, &[])
    }

    /// Like `submit_work`, with photos or PDF pages of the work attached.
    pub fn submit_work_with(
        &mut self,
        v: &Vault,
        mut work: Work,
        drawing: Option<&[u8]>,
        pictures: &[Vec<u8>],
    ) -> Result<()> {
        if matches!(self.status, Status::Working | Status::Question) {
            return Err(Error::Refused(
                "Wait for the tutor to finish before handing in work.".into(),
            ));
        }
        let Some(p) = self.open_problem() else {
            return Err(Error::Refused("There's no problem open.".into()));
        };
        let id = p.id.clone();
        work.text = work.text.trim().to_string();
        work.code = work.code.filter(|c| !c.trim().is_empty());
        work.attachments.clear();
        if work.text.is_empty() && work.code.is_none() && drawing.is_none() && pictures.is_empty() {
            return Err(Error::Refused("There's nothing to hand in yet.".into()));
        }
        let mut msg = format!("The learner handed in work on problem {id}.");
        if !work.text.is_empty() {
            let _ = write!(msg, "\nTheir answer: \"{}\"", work.text);
        }
        if let Some(c) = &work.code {
            let _ = write!(msg, "\nTheir code:\n```js\n{}\n```", short(c, 20_000));
        }
        if let Some(r) = &work.results {
            let _ = write!(msg, "\nTest results: {}", short(r, 4_000));
        }
        let mut blocks = Vec::new();
        if let Some(png) = drawing {
            let name = visual::save_media(v, &self.note, png, "png")
                .map_err(|e| Error::Refused(format!("The drawing couldn't be saved: {e}")))?;
            work.drawing = Some(name);
            msg.push_str("\nTheir drawing is attached.");
            blocks.extend(visual::picture_of(png, "image/png"));
        }
        if !pictures.is_empty() {
            for bytes in pictures {
                let (ext, media) = picture_kind(bytes);
                let name = visual::save_media(v, &self.note, bytes, ext)
                    .map_err(|e| Error::Refused(format!("Your picture couldn't be saved: {e}")))?;
                work.attachments.push(name);
                blocks.extend(visual::picture_of(bytes, media));
            }
            let _ = write!(
                msg,
                "\nThey attached {} of their work.",
                if pictures.len() == 1 { "a picture".to_string() } else { format!("{} pictures", pictures.len()) }
            );
        }
        msg.push_str("\nJudge it against your committed solution.");
        for e in &mut self.transcript {
            if let Entry::Problem(p) = e {
                if p.id == id {
                    p.work.push(work.clone());
                }
            }
        }
        let held = self.take_held("The learner's work is below.");
        let mut all = if held.is_empty() { Vec::new() } else { held };
        all.push(Block::Text { text: msg });
        all.extend(blocks);
        if self.ready_to_send() {
            // Stopped before the model answered: add to that message.
            if let Some(m) = self.messages.last_mut() {
                m.blocks.extend(all);
            }
        } else {
            self.push_user(all);
        }
        self.status = Status::Working;
        self.updated = now();
        Ok(())
    }

    fn run_tool(
        &mut self,
        v: &Vault,
        name: &str,
        input: &Value,
        today: NaiveDate,
        pictures: &mut Vec<Block>,
    ) -> std::result::Result<String, String> {
        match name {
            tools::FIGURE => self.figure(v, input, pictures),
            tools::DEMO => self.demo(input),
            tools::SHOW_IMAGE => self.show_image(v, input, pictures),
            tools::IDEAS => {
                let t = str_field(input, "topic");
                let t = if t.is_empty() { self.topic.clone() } else { t };
                self.activity(format!(
                    "Looked at the ideas recorded for {}",
                    paths::file_name(&t)
                ));
                Ok(v.knowledge().describe(&t, &str_field(input, "query")))
            }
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
                if self.profile_before.is_none() {
                    self.profile_before =
                        Some(v.read_text(&tools::profile_path(&self.topic)).unwrap_or_default());
                }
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
            tools::CONCLUDE => self.conclude(v, input, today),
            tools::FINISH | tools::FINISH_PRACTICE => {
                if let Some(p) = self.open_problem() {
                    return Err(format!(
                        "Conclude problem {} first, so the learner sees its solution.",
                        p.id
                    ));
                }
                self.summary = str_field(input, "summary");
                self.transcript.push(Entry::Divider {
                    text: if self.practice {
                        "Practice finished".into()
                    } else {
                        "Lesson finished".into()
                    },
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

    /// The id for something shown: the one given (replacing what had it),
    /// or a new one like "fig3".
    fn shown_id(&self, input: &Value, prefix: &str) -> String {
        let id = str_field(input, "id");
        if !id.is_empty() {
            return short(&id, 40);
        }
        let n = self
            .transcript
            .iter()
            .filter(|e| match e {
                Entry::Figure { .. } => prefix == "fig",
                Entry::Demo { .. } => prefix == "demo",
                Entry::Image { .. } => prefix == "img",
                _ => false,
            })
            .count();
        format!("{prefix}{}", n + 1)
    }

    /// Puts something shown in the transcript, in place of what had its id.
    fn show(&mut self, entry: Entry) -> bool {
        let id_of = |e: &Entry| match e {
            Entry::Figure { id, .. } | Entry::Demo { id, .. } | Entry::Image { id, .. } => {
                Some(id.clone())
            }
            _ => None,
        };
        let id = id_of(&entry);
        if let Some(i) = self
            .transcript
            .iter()
            .position(|e| id.is_some() && id_of(e) == id)
        {
            self.transcript[i] = entry;
            true
        } else {
            self.transcript.push(entry);
            false
        }
    }

    fn figure(
        &mut self,
        v: &Vault,
        input: &Value,
        pictures: &mut Vec<Block>,
    ) -> std::result::Result<String, String> {
        let svg = str_field(input, "svg");
        visual::check_svg(&svg)?;
        let png = visual::render_png(&svg)?;
        let id = self.shown_id(input, "fig");
        let media = visual::save_media(v, &self.note, svg.as_bytes(), "svg").unwrap_or_default();
        let replaced = self.show(Entry::Figure {
            id: id.clone(),
            svg,
            media,
            caption: str_field(input, "caption"),
            alt: str_field(input, "alt"),
        });
        pictures.push(visual::picture(png));
        Ok(format!(
            "{} figure {id}. The picture after these results shows how it looks to the learner: check that the labels are in place and readable, nothing overlaps or is cut off, and the shapes are right. If anything is wrong, call figure again with id \"{id}\" to replace it.",
            if replaced { "Replaced" } else { "Showed" }
        ))
    }

    fn demo(&mut self, input: &Value) -> std::result::Result<String, String> {
        let html = str_field(input, "html");
        visual::check_demo(&html)?;
        let id = self.shown_id(input, "demo");
        let title = str_field(input, "title");
        let replaced = self.show(Entry::Demo {
            id: id.clone(),
            title: if title.is_empty() {
                "Demo".into()
            } else {
                title
            },
            html,
            caption: str_field(input, "caption"),
            problem: None,
        });
        Ok(format!(
            "{} demo {id}. It runs in a sandbox in the lesson; if it throws an error, you'll be told with the next message.",
            if replaced { "Replaced" } else { "Showed" }
        ))
    }

    fn show_image(
        &mut self,
        v: &Vault,
        input: &Value,
        pictures: &mut Vec<Block>,
    ) -> std::result::Result<String, String> {
        let path = str_field(input, "path");
        let media_type = visual::media_type(&path)
            .ok_or("show_image takes a PNG, JPEG, GIF or WebP image, or a PDF with page.")?;
        let abs = v.abs(&path).map_err(|e| e.to_string())?;
        let bytes = fs::read(&abs).map_err(|_| format!("There's no image at {path}."))?;
        let (w, h) = visual::image_size(&bytes).ok_or("The image's size couldn't be read.")?;
        let region = visual::Region::from_value(&input["region"]);
        let marks = visual::marks_from(&input["marks"])?;
        let ext = crate::vault::extension(&path);
        let media = visual::save_media(v, &self.note, &bytes, &ext)?;
        let id = self.shown_id(input, "img");
        self.show(Entry::Image {
            id: id.clone(),
            media,
            source: path.clone(),
            page: None,
            region,
            marks: marks.clone(),
            caption: str_field(input, "caption"),
            width: w,
            height: h,
        });
        self.activity(format!("Showed {}", paths::file_name(&path)));
        let seen = if region.is_some() || !marks.is_empty() {
            visual::render_marked(&bytes, media_type, region, &marks)
                .ok()
                .map(visual::picture)
        } else {
            visual::picture_of(&bytes, media_type)
        };
        Ok(match seen {
            Some(p) => {
                pictures.push(p);
                format!("Showed image {id}. The picture after these results is what the learner sees (marks are on a 0 to 1000 grid over the shown part). If a mark is off, call show_image again with id \"{id}\".")
            }
            None => format!(
                "Showed image {id}. It's too big to send back to you, so place marks carefully."
            ),
        })
    }

    /// show_image for a PDF page, once the window has rendered it.
    fn show_page(
        &mut self,
        v: &Vault,
        call: &OutsideCall,
        png: &[u8],
        pictures: &mut Vec<Block>,
    ) -> std::result::Result<String, String> {
        let input = &call.input;
        let path = str_field(input, "path");
        let marks = visual::marks_from(&input["marks"])?;
        let (w, h) = visual::image_size(png).ok_or("The page couldn't be rendered.")?;
        let media = visual::save_media(v, &self.note, png, "png")?;
        let id = self.shown_id(input, "img");
        let page = input["page"].as_u64().map(|p| p as usize);
        self.show(Entry::Image {
            id: id.clone(),
            media,
            source: path.clone(),
            page,
            region: None,
            marks: marks.clone(),
            caption: str_field(input, "caption"),
            width: w,
            height: h,
        });
        self.activity(format!(
            "Showed {}{}",
            paths::file_name(&path),
            page.map(|p| format!(", page {p}")).unwrap_or_default()
        ));
        let seen = if marks.is_empty() {
            visual::picture(png.to_vec())
        } else {
            visual::render_marked(png, "image/png", None, &marks).map(visual::picture)?
        };
        pictures.push(seen);
        Ok(format!("Showed image {id}. The picture after these results is what the learner sees (marks are on a 0 to 1000 grid over the shown part). If the crop or a mark is off, call show_image again with id \"{id}\"."))
    }

    /// Sets the grade of the last ungraded free recall answer, from a
    /// `last_grade` the tutor passed on a tool call.
    fn apply_grade(&mut self, input: &Value) {
        let grade = str_field(input, "last_grade");
        let right = match grade.as_str() {
            "right" => true,
            "partly" | "wrong" => false,
            _ => return,
        };
        if let Some(q) = self.transcript.iter_mut().rev().find_map(|e| match e {
            Entry::Question(q)
                if q.kind == QuestionKind::FreeRecall
                    && q.right.is_none()
                    && q.answer.as_ref().is_some_and(|a| !a.dont_know) =>
            {
                Some(q)
            }
            _ => None,
        }) {
            q.right = Some(right);
        }
    }

    /// What the learner got right and wrong: graded questions and concluded
    /// problems, as (id, what it asked, right).
    pub fn results(&self) -> Vec<(String, String, bool)> {
        let mut out = Vec::new();
        for e in &self.transcript {
            match e {
                Entry::Question(q) => {
                    let Some(a) = &q.answer else { continue };
                    let right = match (q.kind, q.right) {
                        (QuestionKind::Choose, _) => continue,
                        (_, Some(r)) => r,
                        // "I don't know" on free recall is a miss.
                        (_, None) if a.dont_know => false,
                        _ => continue,
                    };
                    out.push((q.id.clone(), q.prompt.clone(), right));
                }
                Entry::Problem(p) => {
                    let Some(v) = &p.verdict else { continue };
                    out.push((p.id.clone(), p.prompt.clone(), v == "solved"));
                }
                _ => {}
            }
        }
        out
    }

    /// Ends the lesson where it is, at the learner's request, keeping what
    /// they did. An open question or problem is left unanswered.
    pub fn end_early(&mut self) -> Result<()> {
        if self.status == Status::Done {
            return Err(Error::Refused("This lesson has already finished.".into()));
        }
        let r = self.results();
        let right = r.iter().filter(|x| x.2).count();
        self.held_results.clear();
        self.outside.clear();
        self.turn = None;
        self.steers.clear();
        self.ended_early = true;
        self.transcript.push(Entry::Divider {
            text: if self.practice {
                "Practice ended early".into()
            } else {
                "Lesson ended early".into()
            },
        });
        if self.summary.is_empty() {
            self.summary = if r.is_empty() {
                "Ended early, before anything was answered.".into()
            } else {
                format!(
                    "Ended early after {} answer{}, {right} right.",
                    r.len(),
                    if r.len() == 1 { "" } else { "s" }
                )
            };
        }
        self.phase = Phase::Done;
        self.status = Status::Done;
        self.updated = now();
        Ok(())
    }

    fn activity(&mut self, text: String) {
        self.transcript.push(Entry::Activity { text });
    }

    /// Takes the learner's answer to the waiting question.
    pub fn answer(&mut self, a: Answer) -> Result<()> {
        self.answer_with(None, a, &[])
    }

    /// Takes the learner's answer with photos or PDF pages of their work
    /// (JPEG or PNG bytes), which are saved next to the lesson's note and
    /// sent to the tutor as pictures.
    pub fn answer_with(&mut self, v: Option<&Vault>, a: Answer, pictures: &[Vec<u8>]) -> Result<()> {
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
        // The slider rests at 50%: left there, the learner didn't say.
        a.confidence = a.confidence.map(|c| c.min(100)).filter(|c| *c != 50);
        a.attachments.clear();
        if !a.dont_know && a.choice.is_none() && a.text.is_none() && pictures.is_empty() {
            return Err(Error::Refused(
                "Answer the question, or choose \"I don't know\".".into(),
            ));
        }
        let mut seen = Vec::new();
        if !a.dont_know {
            if let Some(v) = v {
                for bytes in pictures {
                    let (ext, media) = picture_kind(bytes);
                    let name = visual::save_media(v, &self.note, bytes, ext)
                        .map_err(|e| Error::Refused(format!("Your picture couldn't be saved: {e}")))?;
                    a.attachments.push(name);
                    seen.extend(visual::picture_of(bytes, media));
                }
            }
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
                        "The learner's answer, with their reasoning in their own words: \"{}\"\nYour committed answer: \"{}\"\nGrade it by the standard under Judging answers: your committed answer is the idea to look for, not the wording. Tell them how they did. Use their reasoning to see how they think. Pass your grade as last_grade on your next ask_question, mark_step or finish_lesson call.",
                        a.text.clone().unwrap_or_else(|| "(see the attached pictures)".into()),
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
        if !seen.is_empty() {
            let _ = write!(
                r,
                "\nThey attached {} of their work, shown after this.",
                if seen.len() == 1 { "a picture".to_string() } else { format!("{} pictures", seen.len()) }
            );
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
        blocks.extend(seen);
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
            _ if !self.held_results.is_empty() => {
                let mut blocks = self
                    .take_held("The learner hasn't handed in work yet; they wrote to you (below).");
                blocks.push(Block::Text {
                    text: text.to_string(),
                });
                self.push_user(blocks);
                self.status = Status::Working;
            }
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
                    self.phase = if self.practice {
                        Phase::Practice
                    } else {
                        Phase::Teach
                    };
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
            practice: self.practice,
            problems: self
                .transcript
                .iter()
                .filter(|e| matches!(e, Entry::Problem(_)))
                .count(),
            solved: self
                .transcript
                .iter()
                .filter(
                    |e| matches!(e, Entry::Problem(p) if p.verdict.as_deref() == Some("solved")),
                )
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
                Phase::Practice => "practicing",
                Phase::Done => "finished",
            },
        );
        let mut b = String::new();
        let _ = writeln!(b, "# {}\n", self.goal);
        b.push_str(if self.practice {
            "> A practice session with StudyAid's tutor. StudyAid rewrites this note as the session goes, so changes made here don't last; open it in StudyAid to continue.\n\n"
        } else {
            "> A lesson with StudyAid's tutor. StudyAid rewrites this note as the lesson goes, so changes made here don't last; open it in StudyAid to continue.\n\n"
        });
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
        b.push_str(if self.practice {
            "## Practice\n\n"
        } else {
            "## Lesson\n\n"
        });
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
                Entry::Figure { media, caption, .. } => {
                    if !media.is_empty() {
                        let _ = writeln!(b, "![[{}/{media}]]", visual::MEDIA_DIR);
                    }
                    if !caption.is_empty() {
                        let _ = writeln!(b, "*{caption}*");
                    }
                    b.push('\n');
                }
                Entry::Demo { title, caption, .. } => {
                    let _ = writeln!(
                        b,
                        "**Demo: {title}.** {caption} *(Open the lesson in StudyAid to use it.)*\n"
                    );
                }
                Entry::Image {
                    media,
                    source,
                    page,
                    caption,
                    marks,
                    ..
                } => {
                    let _ = writeln!(b, "![[{}/{media}]]", visual::MEDIA_DIR);
                    let from = match page {
                        Some(p) => format!("[[{}#page={p}]]", paths::file_name(source)),
                        None => format!("[[{}]]", paths::file_name(source)),
                    };
                    let labels: Vec<&str> = marks
                        .iter()
                        .filter(|m| !m.text.is_empty())
                        .map(|m| m.text.as_str())
                        .collect();
                    let _ = writeln!(
                        b,
                        "*{}{}From {from}.*{}\n",
                        caption,
                        if caption.is_empty() { "" } else { " " },
                        if labels.is_empty() {
                            String::new()
                        } else {
                            format!(" Marked: {}.", labels.join(", "))
                        }
                    );
                }
                Entry::Problem(p) => {
                    let _ = writeln!(
                        b,
                        "**Problem {}** ({}{}). {}\n",
                        p.id,
                        p.mode,
                        if p.template == "plain" || p.template.is_empty() {
                            String::new()
                        } else {
                            format!(", {}", p.template.replace('_', " "))
                        },
                        p.prompt
                    );
                    if let Some(c) = &p.code {
                        let _ = writeln!(b, "```js\n{}\n```\n", c.starter.trim_end());
                    }
                    for w in &p.work {
                        if !w.text.is_empty() {
                            let _ = writeln!(b, "**Your work:** {}\n", w.text);
                        }
                        if let Some(d) = &w.drawing {
                            let _ = writeln!(b, "![[{}/{d}]]\n", visual::MEDIA_DIR);
                        }
                        if let Some(c) = &w.code {
                            let _ = writeln!(b, "```js\n{}\n```\n", c.trim_end());
                        }
                        if let Some(r) = &w.results {
                            let _ = writeln!(b, "*Tests:* {r}\n");
                        }
                    }
                    if let Some(v) = &p.verdict {
                        let _ = writeln!(
                            b,
                            "> **{}.** {}\n>\n> **Solution.** {}\n",
                            verdict_label(v),
                            p.feedback,
                            p.solution.replace('\n', "\n> ")
                        );
                    }
                }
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
        let l = Lesson::from_material(topic, goal, &sources);
        self.place_lesson(l, &title_for(goal))
    }

    /// Starts a practice session in `topic`: on `about` (empty for the
    /// weakest ideas), starting from `focus` when given.
    pub fn create_practice(&self, topic: &str, about: &str, focus: &[String]) -> Result<Lesson> {
        let topic = topic.trim().trim_matches('/');
        if !self.abs(topic)?.is_dir() || topic.is_empty() {
            return Err(Error::NotFound(topic.to_string()));
        }
        let l = Lesson::practice(topic, about, focus);
        let title = format!("Practice {}", title_for(&l.goal));
        self.place_lesson(l, &title)
    }

    /// Starts a review session over the items with these ids. Its note goes in
    /// `topic`, or (without one) the topic around everything it covers.
    pub fn create_review(&self, topic: &str, ids: &[String], today: NaiveDate) -> Result<Lesson> {
        let items = self.review_items(ids, today)?;
        let Some(first) = items.first() else {
            return Err(Error::Refused("There's nothing to review there.".into()));
        };
        let mut home = topic.trim().trim_matches('/').to_string();
        if home.is_empty() {
            home = first.topic.clone();
            while items.iter().any(|i| !crate::links::within(&i.topic, &home)) {
                let up = paths::parent(&home);
                if up.is_empty() {
                    break;
                }
                home = up.to_string();
            }
        }
        if !self.abs(&home)?.is_dir() {
            return Err(Error::NotFound(home));
        }
        let title = format!("Review {}", title_for(&topics_label(&items)));
        self.place_lesson(Lesson::review(&home, items, today), &title)
    }

    /// Gives a new lesson its note in the topic's Lessons folder and saves it.
    fn place_lesson(&self, mut l: Lesson, title: &str) -> Result<Lesson> {
        let dir = paths::join(&l.topic, LESSONS_DIR);
        fs::create_dir_all(self.abs(&dir)?).at(self.abs(&dir)?)?;
        let stem = format!("{} {}", l.created.format("%Y-%m-%d"), title);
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

    /// Logs a lesson's right and wrong answers for weak areas and the
    /// learner record, replacing anything logged for it before.
    pub fn log_lesson(&self, l: &Lesson, today: NaiveDate) -> Result<()> {
        self.unlog_lesson(&l.note)?;
        let results = l.results();
        if results.is_empty() || l.note.is_empty() {
            return Ok(());
        }
        let log = self.app_dir().join(LESSONS_LOG);
        if let Some(dir) = log.parent() {
            fs::create_dir_all(dir).at(dir)?;
        }
        let at = Local::now().to_rfc3339();
        let mut f = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log)
            .at(&log)?;
        use std::io::Write;
        for (id, prompt, right) in results {
            // A review session can cover other topics than the one it's in.
            let topic = l
                .transcript
                .iter()
                .find_map(|e| match e {
                    Entry::Problem(p) if p.id == id => p.reviews.first().map(|r| &r.topic),
                    _ => None,
                })
                .unwrap_or(&l.topic);
            let line = serde_json::json!({
                "at": at,
                "date": today,
                "path": format!("{}#{id}", l.note),
                "topic": topic,
                "correct": right,
                "point": short(prompt.lines().next().unwrap_or(""), 200),
            });
            writeln!(f, "{line}").at(&log)?;
        }
        Ok(())
    }

    /// Forgets the answers logged for a lesson.
    pub fn unlog_lesson(&self, note: &str) -> Result<()> {
        #[derive(Deserialize)]
        struct Line {
            path: String,
        }
        let log = self.app_dir().join(LESSONS_LOG);
        let Ok(old) = fs::read_to_string(&log) else {
            return Ok(());
        };
        let lines: Vec<&str> = old.lines().filter(|l| !l.trim().is_empty()).collect();
        let kept: Vec<&str> = lines
            .iter()
            .copied()
            .filter(|l| {
                serde_json::from_str::<Line>(l)
                    .map_or(true, |x| crate::chats::note_of(&x.path) != note)
            })
            .collect();
        if kept.len() != lines.len() {
            let mut text = kept.join("\n");
            if !text.is_empty() {
                text.push('\n');
            }
            write_atomic(&log, text.as_bytes())?;
        }
        Ok(())
    }

    /// Throws a lesson away as if it never happened: its note and state go
    /// to the trash, its logged answers are forgotten, and the learner
    /// profile goes back to how it was before the lesson changed it.
    /// (Ideas it added to the graph are removed by the caller, which owns
    /// the knowledge file's lock.)
    pub fn scrap_lesson(&self, note: &str) -> Result<()> {
        let l = self.load_lesson(note)?;
        if let Some(before) = &l.profile_before {
            let profile = tools::profile_path(&l.topic);
            if before.trim().is_empty() {
                if self.exists(&profile) {
                    self.trash(&profile)?;
                }
            } else {
                self.write_note(&profile, before)?;
            }
        }
        // Newest first, so something reviewed twice ends where it began.
        for e in l.transcript.iter().rev() {
            if let Entry::Problem(p) = e {
                for r in &p.reviews {
                    // A card deleted since has nothing to put back.
                    let _ = self.undo_review(&mut r.clone(), &l.id, &p.id);
                }
            }
        }
        self.unlog_lesson(note)?;
        self.delete_lesson(note)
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
