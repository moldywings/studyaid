//! Exams you bring yourself: a paper (PDF or photos) and its answer key,
//! turned into questions you can take in the app.
//!
//! Each exam has its own folder inside the topic it belongs to. Past exams
//! are kept in a folder of their own, apart from your current ones:
//!
//! ```text
//! Biology/
//!   Exams/
//!     My exams/
//!       Unit 2 quiz/
//!         Unit 2 quiz.md       the exam's note (type, created, paper, key)
//!         Unit 2 quiz.pdf      the paper, as uploaded
//!         Unit 2 key.pdf       its answer key
//!         Questions/           one file per question, as in a topic
//!     Past exams/
//!       Midterm 2025/ ...
//! ```
//!
//! Questions in an exam also carry `number` (as printed on the paper) and
//! `covers` (the topic they test, when it isn't the exam's own topic).
//! They stay out of the topic's question pool, so quizzes and generated
//! exams only use the questions you wrote or generated for the topic.
//!
//! Generated exams aren't stored as files; each run is in the attempts log
//! under its exam id, which is how the list of past runs is built. A run of
//! an uploaded exam has the id `<exam folder>#<time>`.

use std::collections::HashMap;
use std::fs;
use std::path::Path;

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::error::IoContext;
use crate::frontmatter::Document;
use crate::questions::Question;
use crate::vault::{write_atomic, Vault, QUESTIONS_DIR};
use crate::{paths, Error, Result};

pub const EXAMS_DIR: &str = "Exams";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExamGroup {
    /// Your own quizzes and exams.
    Mine,
    /// Old exams kept for practice.
    Past,
}

impl ExamGroup {
    pub fn dir(self) -> &'static str {
        match self {
            ExamGroup::Mine => "My exams",
            ExamGroup::Past => "Past exams",
        }
    }

    fn from_dir(name: &str) -> Option<Self> {
        [ExamGroup::Mine, ExamGroup::Past]
            .into_iter()
            .find(|g| g.dir() == name)
    }
}

/// When `location` is an exam's folder, the topic the exam belongs to.
pub fn exam_owner(location: &str) -> Option<&str> {
    let parts: Vec<&str> = location.split('/').collect();
    let n = parts.len();
    if n < 4 || parts[n - 3] != EXAMS_DIR || ExamGroup::from_dir(parts[n - 2]).is_none() {
        return None;
    }
    let suffix: usize = parts[n - 3..].iter().map(|p| p.len() + 1).sum();
    Some(&location[..location.len() - suffix])
}

/// Whether a folder is a topic's exams folder (and so not a topic itself).
/// A topic that happens to be called "Exams" stays a topic until it holds a
/// "My exams", "Past exams", "Worksheets" or "Projects" folder.
pub fn is_exams_dir(path: &Path) -> bool {
    path.file_name().is_some_and(|n| n == EXAMS_DIR)
        && [
            ExamGroup::Mine.dir(),
            ExamGroup::Past.dir(),
            crate::worksheets::WORKSHEETS_DIR,
            crate::projects::PROJECTS_DIR,
        ]
        .iter()
        .any(|g| path.join(g).is_dir())
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum NumberPart {
    Num(u64),
    Text(String),
}

/// Sort key for question numbers, so "2" comes before "10" and "4a"
/// before "4b".
pub fn natural_key(s: &str) -> Vec<NumberPart> {
    let mut out = Vec::new();
    let mut digits = String::new();
    let mut text = String::new();
    for c in s.trim().chars() {
        if c.is_ascii_digit() {
            if !text.is_empty() {
                out.push(NumberPart::Text(std::mem::take(&mut text).to_lowercase()));
            }
            digits.push(c);
        } else {
            if !digits.is_empty() {
                out.push(NumberPart::Num(
                    std::mem::take(&mut digits).parse().unwrap_or(u64::MAX),
                ));
            }
            text.push(c);
        }
    }
    if !digits.is_empty() {
        out.push(NumberPart::Num(digits.parse().unwrap_or(u64::MAX)));
    }
    if !text.is_empty() {
        out.push(NumberPart::Text(text.to_lowercase()));
    }
    out
}

/// A question number split into its problem number and part: "4b" is
/// (Some(4), "b"), "12" is (Some(12), ""), "(ii)" is (None, "ii").
fn split_number(raw: &str) -> (Option<u64>, String) {
    let mut s = raw.trim().to_lowercase();
    // "Question 3", "Q3.", "Problem #3", "No. 3", "Ex 3".
    for word in ["question", "problem", "exercise", "prob", "ques", "no.", "no", "ex", "q", "#"] {
        if let Some(rest) = s.strip_prefix(word) {
            if rest.starts_with(|c: char| c.is_ascii_digit() || c == ' ' || c == '.' || c == '#') {
                s = rest.trim_start_matches(['.', '#', ' ']).to_string();
                break;
            }
        }
    }
    let digits: String = s.chars().take_while(|c| c.is_ascii_digit()).collect();
    let rest = &s[digits.len()..];
    // A section number such as "3.2" keeps its dot; "3.b", "3(b)", "3 b" and
    // "3-b" are all part b.
    let part: String = if rest.starts_with('.') && rest[1..].starts_with(|c: char| c.is_ascii_digit()) {
        rest.to_string()
    } else {
        rest.chars().filter(|c| c.is_alphanumeric() || *c == '.').collect::<String>().trim_matches('.').to_string()
    };
    (digits.parse().ok(), part)
}

/// The part that comes before `part` ("b" -> "a", "ii" -> "i"), if it's
/// the second part of a problem.
fn first_part_before(part: &str) -> Option<&'static str> {
    match part {
        "b" => Some("a"),
        "ii" => Some("i"),
        _ => None,
    }
}

/// Tidies the question numbers read from a paper, in paper order: "Q3",
/// "3." and "Question 3" become "3", and "3(b)" or "3.b" become "3b". A
/// part with no problem number ("b") joins the problem before it, a
/// question with no number at all gets the next one, and a problem
/// written as "3" followed by "3b" becomes "3a".
pub fn tidy_numbers(numbers: &mut [String]) {
    let mut split: Vec<(Option<u64>, String)> = numbers.iter().map(|n| split_number(n)).collect();
    let mut last = 0;
    for (main, part) in split.iter_mut() {
        match main {
            Some(m) => last = *m,
            None if !part.is_empty() && last > 0 => *main = Some(last),
            None => {
                last += 1;
                *main = Some(last);
                // A lone part with nothing before it is just a problem.
                part.clear();
            }
        }
    }
    for i in 0..split.len().saturating_sub(1) {
        let (next_main, next_part) = split[i + 1].clone();
        let (main, part) = &mut split[i];
        if part.is_empty() && *main == next_main {
            if let Some(first) = first_part_before(&next_part) {
                *part = first.to_string();
            }
        }
    }
    for (n, (main, part)) in numbers.iter_mut().zip(split) {
        *n = format!("{}{part}", main.unwrap_or(0));
    }
}

/// One uploaded exam.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExamSet {
    /// The exam's folder.
    pub path: String,
    pub name: String,
    /// The topic it belongs to.
    pub topic: String,
    pub group: ExamGroup,
    pub created: Option<NaiveDate>,
    /// The exam's note, if it has one.
    pub note: Option<String>,
    /// The uploaded paper, answer key and anything else kept with it.
    pub files: Vec<String>,
    /// Which of `files` are the exam paper, and which its answer key.
    pub paper: Vec<String>,
    pub key: Vec<String>,
    pub questions: usize,
    /// Whether the paper is your own graded work (your answers and the
    /// marks are on it), so reading it also records how you did.
    pub graded: bool,
    /// For graded work: an exam uploaded earlier whose questions are this
    /// paper's answer key, so its problems aren't copied again.
    pub key_exam: Option<String>,
    /// Times you took it, newest first.
    pub runs: Vec<ExamRun>,
}

/// One time an exam was taken.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExamRun {
    pub id: String,
    /// The uploaded exam this was a run of; none for a generated exam.
    pub exam: Option<String>,
    pub date: NaiveDate,
    /// Marks earned, out of `total`.
    pub score: f64,
    pub total: usize,
    /// The questions it had, in the order they were first answered.
    pub questions: Vec<String>,
    /// The topics those questions test.
    pub topics: Vec<String>,
}

#[derive(Deserialize)]
struct AttemptLine {
    date: NaiveDate,
    #[serde(default)]
    at: Option<String>,
    path: String,
    topic: String,
    #[serde(default)]
    correct: bool,
    #[serde(default)]
    score: Option<f64>,
    #[serde(default)]
    exam: Option<String>,
}

impl Vault {
    /// For an exam question whose `covers` topic no longer exists, falls
    /// back to the exam's own topic.
    pub(crate) fn settle_topic(&self, q: &mut Question) {
        let Some(exam) = &q.exam else { return };
        if !self.abs(&q.topic).is_ok_and(|p| p.is_dir()) {
            q.topic = exam_owner(exam).unwrap_or_default().to_string();
        }
    }

    /// Every uploaded exam in the vault, by topic, then current exams before
    /// past ones, then by name.
    pub fn list_exams(&self) -> Result<Vec<ExamSet>> {
        let runs = self.exam_runs();
        let mut out = Vec::new();
        let walker = walkdir::WalkDir::new(self.root())
            .into_iter()
            .filter_entry(|e| {
                let name = e.file_name().to_string_lossy();
                e.depth() == 0
                    || e.file_type().is_dir()
                        && !name.starts_with('.')
                        && name != crate::vault::CARDS_DIR
                        && name != QUESTIONS_DIR
            });
        for entry in walker.flatten() {
            if !is_exams_dir(entry.path()) {
                continue;
            }
            for group in [ExamGroup::Mine, ExamGroup::Past] {
                let Ok(dirs) = fs::read_dir(entry.path().join(group.dir())) else {
                    continue;
                };
                for d in dirs.flatten() {
                    if !d.path().is_dir() || d.file_name().to_string_lossy().starts_with('.') {
                        continue;
                    }
                    if let Some(rel) = self.rel(&d.path()) {
                        if let Ok(set) = self.exam_at(&rel, &runs) {
                            out.push(set);
                        }
                    }
                }
            }
        }
        out.sort_by(|a, b| {
            a.topic
                .cmp(&b.topic)
                .then((a.group == ExamGroup::Past).cmp(&(b.group == ExamGroup::Past)))
                .then_with(|| natural_key(&a.name).cmp(&natural_key(&b.name)))
        });
        Ok(out)
    }

    pub fn read_exam(&self, path: &str) -> Result<ExamSet> {
        self.exam_at(path.trim_matches('/'), &self.exam_runs())
    }

    fn exam_at(&self, rel: &str, runs: &[ExamRun]) -> Result<ExamSet> {
        let owner = exam_owner(rel).ok_or_else(|| Error::InvalidPath(rel.to_string()))?;
        let dir = self.abs(rel)?;
        if !dir.is_dir() {
            return Err(Error::NotFound(rel.to_string()));
        }
        let name = paths::file_name(rel).to_string();
        let note_name = format!("{name}.md");
        let note = dir
            .join(&note_name)
            .is_file()
            .then(|| paths::join(rel, &note_name));
        let doc = note
            .as_ref()
            .and_then(|n| self.read_text(n).ok())
            .and_then(|t| Document::parse(&t).ok())
            .unwrap_or_default();
        let created = doc
            .get_str("created")
            .and_then(|c| NaiveDate::parse_from_str(c.trim(), "%Y-%m-%d").ok());
        let mut files: Vec<String> = fs::read_dir(&dir)
            .at(&dir)?
            .flatten()
            .filter(|e| e.path().is_file())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| !n.starts_with('.') && *n != note_name)
            .map(|n| paths::join(rel, &n))
            .collect();
        files.sort_by_key(|f| f.to_lowercase());
        let listed = |key: &str| -> Vec<String> {
            doc.get_list(key)
                .iter()
                .map(|n| paths::join(rel, n.trim()))
                .filter(|f| files.contains(f))
                .collect()
        };
        let (paper, key) = (listed("paper"), listed("key"));
        let questions = self
            .list_questions(rel, false)
            .map(|q| q.len())
            .unwrap_or(0);
        let group =
            ExamGroup::from_dir(paths::file_name(paths::parent(rel))).unwrap_or(ExamGroup::Mine);
        Ok(ExamSet {
            path: rel.to_string(),
            name,
            topic: owner.to_string(),
            group,
            created,
            note,
            files,
            paper,
            key,
            questions,
            graded: doc.get_str("graded").is_some_and(|g| g.trim() == "true"),
            key_exam: doc
                .get_str("key-exam")
                .map(|k| k.trim().trim_matches('/').to_string())
                .filter(|k| !k.is_empty()),
            runs: runs
                .iter()
                .filter(|r| r.exam.as_deref() == Some(rel))
                .cloned()
                .collect(),
        })
    }

    /// Makes an empty exam (its folder and note) in a topic.
    pub fn create_exam(
        &self,
        topic: &str,
        name: &str,
        group: ExamGroup,
        today: NaiveDate,
    ) -> Result<ExamSet> {
        let topic = topic.trim_matches('/');
        let name = paths::validate_name(name)?;
        if topic.is_empty() || !self.abs(topic)?.is_dir() {
            return Err(Error::NotFound(topic.to_string()));
        }
        let rel = [topic, EXAMS_DIR, group.dir(), &name].join("/");
        let dir = self.abs(&rel)?;
        if dir.exists() {
            return Err(Error::AlreadyExists(rel));
        }
        fs::create_dir_all(&dir).at(&dir)?;
        let mut doc = Document::default();
        doc.set("type", "exam");
        doc.set("created", today.format("%Y-%m-%d").to_string());
        doc.body = format!("# {name}\n\n");
        write_atomic(
            &dir.join(format!("{name}.md")),
            doc.to_markdown().as_bytes(),
        )?;
        self.read_exam(&rel)
    }

    /// Notes which of an exam's files are the paper and which the answer
    /// key (names of files in the exam's folder).
    pub fn set_exam_files(&self, path: &str, paper: &[String], key: &[String]) -> Result<ExamSet> {
        let set = self.read_exam(path)?;
        let note = set
            .note
            .clone()
            .unwrap_or_else(|| paths::join(&set.path, &format!("{}.md", set.name)));
        let mut doc = match self.read_text(&note) {
            Ok(t) => Document::parse(&t)?,
            Err(_) => {
                let mut d = Document::default();
                d.set("type", "exam");
                d.body = format!("# {}\n\n", set.name);
                d
            }
        };
        for (k, names) in [("paper", paper), ("key", key)] {
            let names: Vec<serde_yaml::Value> = names
                .iter()
                .map(|n| paths::file_name(n.trim()).to_string())
                .filter(|n| set.files.contains(&paths::join(&set.path, n)))
                .map(serde_yaml::Value::from)
                .collect();
            if names.is_empty() {
                doc.remove(k);
            } else {
                doc.set(k, serde_yaml::Value::Sequence(names));
            }
        }
        write_atomic(&self.abs(&note)?, doc.to_markdown().as_bytes())?;
        self.read_exam(&set.path)
    }

    /// Marks an exam as your own graded work, or not.
    pub fn set_exam_graded(&self, path: &str, graded: bool) -> Result<ExamSet> {
        self.edit_exam_note(path, |doc| {
            if graded {
                doc.set("graded", true);
            } else {
                doc.remove("graded");
            }
        })
    }

    /// Sets (or clears) the earlier exam a graded paper is marked against.
    pub fn set_exam_key_exam(&self, path: &str, key_exam: Option<&str>) -> Result<ExamSet> {
        let key_exam = key_exam
            .map(|k| k.trim().trim_matches('/'))
            .filter(|k| !k.is_empty());
        if let Some(k) = key_exam {
            self.read_exam(k)?;
            if k == path.trim_matches('/') {
                return Err(Error::Refused(
                    "An exam can't be its own answer key.".into(),
                ));
            }
        }
        self.edit_exam_note(path, |doc| match key_exam {
            Some(k) => doc.set("key-exam", k.to_string()),
            None => doc.remove("key-exam"),
        })
    }

    fn edit_exam_note(&self, path: &str, edit: impl FnOnce(&mut Document)) -> Result<ExamSet> {
        let set = self.read_exam(path)?;
        let note = set
            .note
            .clone()
            .unwrap_or_else(|| paths::join(&set.path, &format!("{}.md", set.name)));
        let mut doc = match self.read_text(&note) {
            Ok(t) => Document::parse(&t)?,
            Err(_) => {
                let mut d = Document::default();
                d.set("type", "exam");
                d.body = format!("# {}\n\n", set.name);
                d
            }
        };
        edit(&mut doc);
        write_atomic(&self.abs(&note)?, doc.to_markdown().as_bytes())?;
        self.read_exam(&set.path)
    }

    /// Moves an exam between "My exams" and "Past exams". Returns its new
    /// folder.
    pub fn set_exam_group(&self, path: &str, group: ExamGroup) -> Result<String> {
        let path = path.trim_matches('/');
        let owner = exam_owner(path).ok_or_else(|| Error::InvalidPath(path.to_string()))?;
        let to = [owner, EXAMS_DIR, group.dir(), paths::file_name(path)].join("/");
        if to == path {
            return Ok(to);
        }
        let (from_abs, to_abs) = (self.abs(path)?, self.abs(&to)?);
        if !from_abs.is_dir() {
            return Err(Error::NotFound(path.to_string()));
        }
        if to_abs.exists() {
            return Err(Error::AlreadyExists(to));
        }
        if let Some(parent) = to_abs.parent() {
            fs::create_dir_all(parent).at(parent)?;
        }
        fs::rename(&from_abs, &to_abs).at(&from_abs)?;
        self.history_moved(path, &to)?;
        self.topic_moved(path, &to)?;
        Ok(to)
    }

    /// Every exam run in the attempts log, newest first. History logged
    /// before a topic moved follows it.
    pub fn exam_runs(&self) -> Vec<ExamRun> {
        let Ok(text) = fs::read_to_string(self.app_dir().join("attempts.jsonl")) else {
            return Vec::new();
        };
        let moves = self.load_moves();
        // Per run: the last answer to each question, in first-answered order.
        // (question path, topic, score)
        type Answer = (String, String, f64);
        let mut runs: Vec<(String, NaiveDate, Vec<Answer>)> = Vec::new();
        let mut index: HashMap<String, usize> = HashMap::new();
        for line in text.lines() {
            let Ok(mut l) = serde_json::from_str::<AttemptLine>(line) else {
                continue;
            };
            let Some(id) = l.exam.take().filter(|e| !e.is_empty()) else {
                continue;
            };
            let logged =
                l.at.as_deref()
                    .and_then(|a| chrono::DateTime::parse_from_rfc3339(a).ok());
            for m in &moves {
                m.apply(&mut l.path, logged);
                m.apply(&mut l.topic, logged);
            }
            let score = l
                .score
                .unwrap_or(if l.correct { 1.0 } else { 0.0 })
                .clamp(0.0, 1.0);
            let i = *index.entry(id.clone()).or_insert_with(|| {
                runs.push((id.clone(), l.date, Vec::new()));
                runs.len() - 1
            });
            let answers = &mut runs[i].2;
            match answers.iter_mut().find(|a| a.0 == l.path) {
                Some(a) => *a = (l.path, l.topic, score),
                None => answers.push((l.path, l.topic, score)),
            }
        }
        let mut out: Vec<ExamRun> = runs
            .into_iter()
            .map(|(id, date, answers)| {
                let exam = id.split_once('#').map(|(set, _)| {
                    let mut set = set.to_string();
                    for m in &moves {
                        // Runs are named when they start, so any later move applies.
                        m.apply(&mut set, None);
                    }
                    set
                });
                let mut topics: Vec<String> = Vec::new();
                for (_, t, _) in &answers {
                    if !topics.contains(t) {
                        topics.push(t.clone());
                    }
                }
                ExamRun {
                    exam,
                    date,
                    score: answers.iter().map(|a| a.2).sum(),
                    total: answers.len(),
                    questions: answers.into_iter().map(|a| a.0).collect(),
                    topics,
                    id,
                }
            })
            .collect();
        out.reverse();
        out
    }

    /// Keeps exam questions' `covers` topics right when a topic moves.
    pub(crate) fn exam_covers_moved(&self, from: &str, to: &str) -> Result<()> {
        let mv = crate::order::Move {
            at: chrono::Local::now().fixed_offset(),
            from: from.to_string(),
            to: to.to_string(),
        };
        for set in self.list_exams()? {
            let dir = self.abs(&set.path)?.join(QUESTIONS_DIR);
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for e in entries.flatten() {
                let p = e.path();
                if p.extension().is_none_or(|x| x != "md") {
                    continue;
                }
                let Ok(text) = fs::read_to_string(&p) else {
                    continue;
                };
                let Ok(mut doc) = Document::parse(&text) else {
                    continue;
                };
                let Some(covers) = doc.get_str("covers") else {
                    continue;
                };
                let mut moved = covers.trim().trim_matches('/').to_string();
                mv.apply(&mut moved, None);
                if moved != covers.trim().trim_matches('/') {
                    doc.set("covers", moved);
                    write_atomic(&p, doc.to_markdown().as_bytes())?;
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::questions::{Attempt, Choice, QuestionInput, QuestionKind};

    fn setup() -> (tempfile::TempDir, Vault, NaiveDate) {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::create(dir.path()).unwrap();
        v.create_topic("", "Biology").unwrap();
        v.create_topic("Biology", "Cells").unwrap();
        v.create_topic("Biology", "Genetics").unwrap();
        (dir, v, NaiveDate::from_ymd_opt(2026, 12, 1).unwrap())
    }

    fn question(exam: &str, number: &str, covers: Option<&str>, prompt: &str) -> QuestionInput {
        QuestionInput {
            path: None,
            topic: exam.into(),
            kind: QuestionKind::MultipleChoice,
            prompt: prompt.into(),
            choices: vec![
                Choice {
                    text: "A thing".into(),
                    correct: false,
                },
                Choice {
                    text: "B thing".into(),
                    correct: true,
                },
                Choice {
                    text: "C thing".into(),
                    correct: false,
                },
            ],
            answer: String::new(),
            explanation: String::new(),
            variables: vec![],
            conditions: vec![],
            decimals: None,
            unit: None,
            source: None,
            covers: covers.map(Into::into),
            number: Some(number.into()),
            language: None,
        }
    }

    #[test]
    fn owner_of_an_exam_folder() {
        assert_eq!(exam_owner("Biology/Exams/My exams/Unit 2"), Some("Biology"));
        assert_eq!(exam_owner("A/B/Exams/Past exams/Midterm"), Some("A/B"));
        assert_eq!(exam_owner("Exams/My exams/X"), None);
        assert_eq!(exam_owner("Biology/Exams/Other/X"), None);
        assert_eq!(exam_owner("Biology/Cells"), None);
    }

    #[test]
    fn numbers_from_a_paper_are_tidied() {
        let mut v: Vec<String> = ["Q1", "Question 2.", "3(a)", "3.b", "(c)", "4", "4b", "", "6 ii", "Problem #7", "7.2", "b"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        tidy_numbers(&mut v);
        assert_eq!(v, ["1", "2", "3a", "3b", "3c", "4a", "4b", "5", "6ii", "7", "7.2", "7b"]);
        let mut first: Vec<String> = vec!["b".into(), "".into()];
        tidy_numbers(&mut first);
        assert_eq!(first, ["1", "2"], "nothing before: plain problems");
    }

    #[test]
    fn numbers_sort_naturally() {
        let mut v = vec!["10", "2", "4b", "4a", "1"];
        v.sort_by_key(|s| natural_key(s));
        assert_eq!(v, ["1", "2", "4a", "4b", "10"]);
    }

    #[test]
    fn exams_hold_their_own_questions() {
        let (_d, v, today) = setup();
        let set = v
            .create_exam("Biology", "Unit 2 quiz", ExamGroup::Mine, today)
            .unwrap();
        assert_eq!(set.path, "Biology/Exams/My exams/Unit 2 quiz");
        assert!(v
            .create_exam("Biology", "Unit 2 quiz", ExamGroup::Mine, today)
            .is_err());
        assert!(!set.graded);
        assert!(v.set_exam_graded(&set.path, true).unwrap().graded);
        assert!(!v.set_exam_graded(&set.path, false).unwrap().graded);
        std::fs::write(v.abs(&set.path).unwrap().join("Unit 2 quiz.pdf"), b"%PDF").unwrap();

        v.save_question(
            &question(&set.path, "10", Some("Biology/Genetics"), "Last?"),
            today,
        )
        .unwrap();
        v.save_question(&question(&set.path, "2", None, "Second?"), today)
            .unwrap();
        v.save_question(
            &question(&set.path, "1", Some("Biology/Cells"), "First?"),
            today,
        )
        .unwrap();

        let qs = v.list_questions(&set.path, false).unwrap();
        let order: Vec<_> = qs.iter().map(|q| q.number.clone().unwrap()).collect();
        assert_eq!(order, ["1", "2", "10"]);
        assert_eq!(qs[0].topic, "Biology/Cells");
        assert_eq!(qs[1].topic, "Biology", "no covers: the exam's topic");
        assert_eq!(qs[0].exam.as_deref(), Some(set.path.as_str()));
        // Paper order for choices.
        let inst = qs[0].instance(7).unwrap();
        assert_eq!(inst.choices, ["A thing", "B thing", "C thing"]);

        // Kept out of the topic's own questions and the tree.
        assert!(v.list_questions("Biology", true).unwrap().is_empty());
        let tree = v.tree().unwrap();
        assert!(tree[0].children.iter().all(|n| n.name != EXAMS_DIR));

        let set = v.read_exam(&set.path).unwrap();
        assert_eq!(set.questions, 3);
        assert_eq!(
            set.files,
            ["Biology/Exams/My exams/Unit 2 quiz/Unit 2 quiz.pdf"]
        );
        assert_eq!(set.created, Some(today));

        std::fs::write(v.abs(&set.path).unwrap().join("key.png"), b"png").unwrap();
        let set = v
            .set_exam_files(
                &set.path,
                &["Unit 2 quiz.pdf".into()],
                &["key.png".into(), "missing.pdf".into()],
            )
            .unwrap();
        assert_eq!(
            set.paper,
            ["Biology/Exams/My exams/Unit 2 quiz/Unit 2 quiz.pdf"]
        );
        assert_eq!(set.key, ["Biology/Exams/My exams/Unit 2 quiz/key.png"]);
        assert_eq!(
            set.created,
            Some(today),
            "the note keeps its other properties"
        );
    }

    #[test]
    fn runs_moving_and_covers() {
        let (_d, v, today) = setup();
        let set = v
            .create_exam("Biology", "Midterm", ExamGroup::Mine, today)
            .unwrap();
        let a = v
            .save_question(
                &question(&set.path, "1", Some("Biology/Cells"), "One?"),
                today,
            )
            .unwrap();
        let b = v
            .save_question(&question(&set.path, "2", None, "Two?"), today)
            .unwrap();
        let run = format!("{}#2026-12-01T10:00:00Z", set.path);
        for (q, correct) in [(&a, true), (&b, false)] {
            let at = Attempt {
                path: q.path.clone(),
                correct,
                score: None,
                mode: "exam".into(),
                exam: Some(run.clone()),
                why: None,
                my_answer: None,
                quiz: None,
            };
            v.log_attempt(&at, today).unwrap();
        }
        // A generated exam too.
        let at = Attempt {
            path: a.path.clone(),
            correct: true,
            score: Some(0.5),
            mode: "exam".into(),
            exam: Some("2026-12-01T11:00:00Z".into()),
            why: None,
            my_answer: None,
            quiz: None,
        };
        v.log_attempt(&at, today).unwrap();

        let runs = v.exam_runs();
        assert_eq!(runs.len(), 2);
        assert_eq!(runs[0].exam, None);
        assert_eq!(runs[0].score, 0.5);
        assert_eq!(runs[1].exam.as_deref(), Some(set.path.as_str()));
        assert_eq!((runs[1].score, runs[1].total), (1.0, 2));
        assert_eq!(v.read_exam(&set.path).unwrap().runs.len(), 1);

        // To past exams: the runs come along.
        let past = v.set_exam_group(&set.path, ExamGroup::Past).unwrap();
        assert_eq!(past, "Biology/Exams/Past exams/Midterm");
        let moved = v.read_exam(&past).unwrap();
        assert_eq!(moved.group, ExamGroup::Past);
        assert_eq!(moved.runs.len(), 1);

        // Renaming a covered topic keeps the question pointing at it.
        v.rename("Biology/Cells", "Cell Biology").unwrap();
        let qs = v.list_questions(&past, false).unwrap();
        assert_eq!(qs[0].topic, "Biology/Cell Biology");
        // And a deleted one falls back to the exam's topic.
        v.trash("Biology/Cell Biology").unwrap();
        let qs = v.list_questions(&past, false).unwrap();
        assert_eq!(qs[0].topic, "Biology");

        let all = v.list_exams().unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].path, past);
    }
}
