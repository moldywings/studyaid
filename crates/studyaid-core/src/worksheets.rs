//! Worksheets: a quiz printed as a PDF to solve on paper (or on a tablet),
//! then uploaded again to be graded.
//!
//! Each worksheet is a folder beside a topic's uploaded exams:
//!
//! ```text
//! Biology/Exams/Worksheets/Cells worksheet 1/
//!   Cells worksheet 1.md    the note: which questions, in order, and results
//!   Cells worksheet 1.pdf   the blank worksheet the app made
//!   (anything else)         the solved work that was uploaded
//! ```
//!
//! The note lists each question with the version it shows (`seed`), so a
//! math problem keeps the numbers that were printed:
//!
//! ```text
//! ---
//! type: worksheet
//! created: 2026-12-14
//! questions:
//!   - Biology/Questions/what-is-atp-1a2b3c4d.md#1234567
//! graded: 2026-12-15
//! score: 7.5 / 10
//! ---
//! ```

use std::fs;

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::error::IoContext;
use crate::exams::EXAMS_DIR;
use crate::frontmatter::Document;
use crate::vault::{write_atomic, Vault};
use crate::{paths, Error, Result};

/// The folder beside "My exams" and "Past exams" that holds worksheets.
pub const WORKSHEETS_DIR: &str = "Worksheets";
/// Most questions on one worksheet.
pub const MAX_WORKSHEET_QUESTIONS: usize = 40;

/// One question on a worksheet, and the version of it that was printed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorksheetItem {
    pub path: String,
    pub seed: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Worksheet {
    /// The worksheet's folder.
    pub path: String,
    pub name: String,
    /// The topic it belongs to.
    pub topic: String,
    pub created: Option<NaiveDate>,
    pub note: String,
    pub items: Vec<WorksheetItem>,
    /// The blank worksheet, once it has been made.
    pub pdf: Option<String>,
    /// Solved work that was uploaded.
    pub solved: Vec<String>,
    /// When it was last graded, and the score then ("7.5 / 10").
    pub graded: Option<NaiveDate>,
    pub score: Option<String>,
}

/// When `location` is a worksheet's folder, the topic it belongs to.
pub fn worksheet_owner(location: &str) -> Option<&str> {
    let parts: Vec<&str> = location.split('/').collect();
    let n = parts.len();
    if n < 4 || parts[n - 3] != EXAMS_DIR || parts[n - 2] != WORKSHEETS_DIR {
        return None;
    }
    let owner_len = parts[..n - 3].iter().map(|p| p.len() + 1).sum::<usize>() - 1;
    Some(&location[..owner_len])
}

fn item_line(item: &WorksheetItem) -> String {
    format!("{}#{}", item.path, item.seed)
}

fn parse_item(line: &str) -> Option<WorksheetItem> {
    let (path, seed) = line.trim().rsplit_once('#')?;
    Some(WorksheetItem {
        path: path.trim().to_string(),
        seed: seed.trim().parse().ok()?,
    })
}

impl Vault {
    /// Makes a worksheet's folder and note. The PDF is added afterwards.
    pub fn create_worksheet(
        &self,
        topic: &str,
        name: &str,
        items: &[WorksheetItem],
        today: NaiveDate,
    ) -> Result<Worksheet> {
        let topic = topic.trim_matches('/');
        let name = paths::validate_name(name)?;
        if topic.is_empty() || !self.abs(topic)?.is_dir() {
            return Err(Error::NotFound(topic.to_string()));
        }
        if items.is_empty() {
            return Err(Error::InvalidName(
                "A worksheet needs at least one question.".into(),
            ));
        }
        for item in items {
            self.read_question(&item.path)?;
        }
        let rel = [topic, EXAMS_DIR, WORKSHEETS_DIR, &name].join("/");
        let dir = self.abs(&rel)?;
        if dir.exists() {
            return Err(Error::AlreadyExists(rel));
        }
        fs::create_dir_all(&dir).at(&dir)?;
        let mut doc = Document::default();
        doc.set("type", "worksheet");
        doc.set("created", today.format("%Y-%m-%d").to_string());
        doc.set(
            "questions",
            serde_yaml::Value::Sequence(
                items
                    .iter()
                    .take(MAX_WORKSHEET_QUESTIONS)
                    .map(|i| serde_yaml::Value::from(item_line(i)))
                    .collect(),
            ),
        );
        doc.body = format!(
            "# {name}\n\nA worksheet of {} question{} from [[{}]]. Print [[{name}.pdf]], work on it, then upload your solved pages in StudyAid to have them graded.\n",
            items.len().min(MAX_WORKSHEET_QUESTIONS),
            if items.len() == 1 { "" } else { "s" },
            paths::file_name(topic),
        );
        write_atomic(
            &dir.join(format!("{name}.md")),
            doc.to_markdown().as_bytes(),
        )?;
        self.read_worksheet(&rel)
    }

    pub fn read_worksheet(&self, path: &str) -> Result<Worksheet> {
        let rel = path.trim_matches('/');
        let owner = worksheet_owner(rel).ok_or_else(|| Error::InvalidPath(rel.to_string()))?;
        let dir = self.abs(rel)?;
        if !dir.is_dir() {
            return Err(Error::NotFound(rel.to_string()));
        }
        let name = paths::file_name(rel).to_string();
        let note = paths::join(rel, &format!("{name}.md"));
        let doc = self
            .read_text(&note)
            .ok()
            .and_then(|t| Document::parse(&t).ok())
            .unwrap_or_default();
        let date = |key: &str| {
            doc.get_str(key)
                .and_then(|c| NaiveDate::parse_from_str(c.trim(), "%Y-%m-%d").ok())
        };
        let pdf_name = format!("{name}.pdf");
        let mut pdf = None;
        let mut solved = Vec::new();
        for e in fs::read_dir(&dir).at(&dir)?.flatten() {
            let file = e.file_name().to_string_lossy().into_owned();
            if !e.path().is_file() || file.starts_with('.') || file == format!("{name}.md") {
                continue;
            }
            if file == pdf_name {
                pdf = Some(paths::join(rel, &file));
            } else {
                solved.push(paths::join(rel, &file));
            }
        }
        solved.sort_by_key(|f| f.to_lowercase());
        Ok(Worksheet {
            path: rel.to_string(),
            name,
            topic: owner.to_string(),
            created: date("created"),
            items: doc
                .get_list("questions")
                .iter()
                .filter_map(|l| parse_item(l))
                .collect(),
            pdf,
            solved,
            graded: date("graded"),
            score: doc.get_str("score").filter(|s| !s.trim().is_empty()),
            note,
        })
    }

    /// A topic's worksheets, newest first.
    pub fn list_worksheets(&self, topic: &str) -> Result<Vec<Worksheet>> {
        let topic = topic.trim_matches('/');
        let dir = self.abs(&[topic, EXAMS_DIR, WORKSHEETS_DIR].join("/"))?;
        let mut out = Vec::new();
        if let Ok(entries) = fs::read_dir(&dir) {
            for e in entries.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                if !e.path().is_dir() || name.starts_with('.') {
                    continue;
                }
                if let Ok(w) =
                    self.read_worksheet(&[topic, EXAMS_DIR, WORKSHEETS_DIR, &name].join("/"))
                {
                    out.push(w);
                }
            }
        }
        out.sort_by(|a, b| b.created.cmp(&a.created).then_with(|| b.name.cmp(&a.name)));
        Ok(out)
    }

    /// Records a grading: the date and score in the note's properties, and
    /// the results (written by the app, as Markdown) at the end of the note.
    pub fn save_worksheet_results(
        &self,
        path: &str,
        score: f64,
        total: usize,
        results: &str,
        today: NaiveDate,
    ) -> Result<Worksheet> {
        let w = self.read_worksheet(path)?;
        let mut doc = match self.read_text(&w.note) {
            Ok(t) => Document::parse(&t)?,
            Err(_) => Document::default(),
        };
        doc.set("type", "worksheet");
        doc.set("graded", today.format("%Y-%m-%d").to_string());
        let score = (score * 10.0).round() / 10.0;
        doc.set("score", format!("{score} / {total}"));
        // Only the latest grading is kept in the note.
        const HEADING: &str = "\n## Results";
        if let Some(at) = doc.body.find(HEADING) {
            doc.body.truncate(at);
        }
        doc.body = format!(
            "{}\n\n## Results ({})\n\n{}\n",
            doc.body.trim_end(),
            today.format("%Y-%m-%d"),
            results.trim()
        );
        write_atomic(&self.abs(&w.note)?, doc.to_markdown().as_bytes())?;
        self.read_worksheet(&w.path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::questions::{QuestionInput, QuestionKind};

    #[test]
    fn worksheets_keep_their_questions_and_results() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::create(dir.path()).unwrap();
        v.create_topic("", "Physics").unwrap();
        let today = NaiveDate::from_ymd_opt(2026, 12, 14).unwrap();
        let q = v
            .save_question(
                &QuestionInput {
                    path: None,
                    topic: "Physics".into(),
                    kind: QuestionKind::TrueFalse,
                    prompt: "Speed is a vector.".into(),
                    choices: vec![],
                    answer: "False".into(),
                    explanation: String::new(),
                    variables: vec![],
                    conditions: vec![],
                    decimals: None,
                    unit: None,
                    source: None,
                    covers: None,
                    number: None,
                    language: None,
                },
                today,
            )
            .unwrap();
        let items = vec![WorksheetItem {
            path: q.path.clone(),
            seed: 42,
        }];
        let w = v
            .create_worksheet("Physics", "Motion worksheet", &items, today)
            .unwrap();
        assert_eq!(w.path, "Physics/Exams/Worksheets/Motion worksheet");
        assert_eq!(w.topic, "Physics");
        assert_eq!(w.items, items);
        assert!(w.pdf.is_none() && w.graded.is_none());
        assert!(v
            .create_worksheet("Physics", "Motion worksheet", &items, today)
            .is_err());
        assert!(v.create_worksheet("Physics", "Empty", &[], today).is_err());

        // The PDF and solved pages go in its folder.
        v.add_file(&w.path, "Motion worksheet.pdf", b"%PDF-1")
            .unwrap();
        v.add_file(&w.path, "my work.jpg", b"jpg").unwrap();
        let w = v.read_worksheet(&w.path).unwrap();
        assert_eq!(
            w.pdf.as_deref(),
            Some("Physics/Exams/Worksheets/Motion worksheet/Motion worksheet.pdf")
        );
        assert_eq!(
            w.solved,
            vec!["Physics/Exams/Worksheets/Motion worksheet/my work.jpg".to_string()]
        );

        let w = v
            .save_worksheet_results(&w.path, 0.75, 1, "1. Right", today)
            .unwrap();
        let w = v
            .save_worksheet_results(&w.path, 1.0, 1, "1. Right again", today)
            .unwrap();
        assert_eq!(w.score.as_deref(), Some("1 / 1"));
        assert_eq!(w.graded, Some(today));
        let note = v.read_text(&w.note).unwrap();
        assert_eq!(note.matches("## Results").count(), 1);
        assert!(note.contains("Right again"));

        // Kept apart from the topic tree, uploaded exams and questions.
        assert_eq!(v.list_worksheets("Physics").unwrap().len(), 1);
        assert!(v.list_exams().unwrap().is_empty());
        assert_eq!(v.list_questions("Physics", true).unwrap().len(), 1);
        assert_eq!(worksheet_owner("A/B/Exams/Worksheets/W"), Some("A/B"));
        assert_eq!(worksheet_owner("A/Exams/My exams/W"), None);
    }
}
