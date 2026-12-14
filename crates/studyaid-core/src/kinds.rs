//! What kind of material a PDF is (a textbook, lecture slides, a worksheet,
//! an exam, your graded work), so lists of PDFs can show them in folders.
//!
//! The folders are only shown in the app: the files stay where they are, so
//! the library still opens the same in Obsidian. The kind is worked out from
//! where a file is kept and its name, unless you filed it yourself (or the
//! assistant did when sorting uploads); those choices are kept in
//! `.studyaid/file-kinds.json`:
//!
//! ```json
//! { "Biology/Campbell Biology.pdf": "textbook" }
//! ```

use std::collections::BTreeMap;
use std::fs;

use serde::{Deserialize, Serialize};

use crate::error::IoContext;
use crate::exams::{ExamGroup, EXAMS_DIR};
use crate::frontmatter::Document;
use crate::vault::{write_atomic, Vault};
use crate::{paths, Result};

const KINDS_FILE: &str = "file-kinds.json";

/// Worksheets the app made, kept beside "My exams" and "Past exams".
const WORKSHEETS_DIR: &str = "Worksheets";

/// When `dir` is an exam's (or worksheet's) folder, `<topic>/Exams/<group>/<name>`,
/// the group's folder name.
fn exam_group(dir: &str) -> Option<&str> {
    let parts: Vec<&str> = dir.split('/').collect();
    let n = parts.len();
    (n >= 4
        && parts[n - 3] == EXAMS_DIR
        && [ExamGroup::Mine.dir(), ExamGroup::Past.dir(), WORKSHEETS_DIR].contains(&parts[n - 2]))
    .then(|| parts[n - 2])
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileKind {
    Textbook,
    /// Lecture slides, handouts and notes.
    Slides,
    /// Worksheets, homework and problem sets.
    Worksheet,
    /// Exams and quizzes (blank, or with their answer key).
    Exam,
    /// Your own marked work: graded exams, worksheets and homework.
    Graded,
    Other,
}

impl FileKind {
    pub const ALL: [FileKind; 6] = [
        FileKind::Textbook,
        FileKind::Slides,
        FileKind::Worksheet,
        FileKind::Exam,
        FileKind::Graded,
        FileKind::Other,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            FileKind::Textbook => "textbook",
            FileKind::Slides => "slides",
            FileKind::Worksheet => "worksheet",
            FileKind::Exam => "exam",
            FileKind::Graded => "graded",
            FileKind::Other => "other",
        }
    }

    pub fn parse(s: &str) -> Option<FileKind> {
        FileKind::ALL.into_iter().find(|k| k.as_str() == s.trim())
    }
}

/// Whole words (or word starts) in a file's name that say what it is.
fn by_name(name: &str) -> Option<FileKind> {
    let stem = name
        .rsplit_once('.')
        .map_or(name, |(s, _)| s)
        .to_lowercase();
    let words: Vec<&str> = stem
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    let has = |list: &[&str]| words.iter().any(|w| list.contains(w));
    let starts = |list: &[&str]| words.iter().any(|w| list.iter().any(|p| w.starts_with(p)));
    let phrase = |p: &str| stem.contains(p);
    if has(&["graded", "marked", "corrected", "feedback"]) || phrase("my answers") {
        return Some(FileKind::Graded);
    }
    if has(&[
        "exam", "exams", "midterm", "midterms", "final", "finals", "quiz", "quizzes", "test",
        "tests",
    ]) || phrase("past paper")
    {
        return Some(FileKind::Exam);
    }
    if starts(&["worksheet", "homework", "assignment", "exercise"])
        || has(&["hw", "pset", "psets", "problems", "practice"])
        || phrase("problem set")
        || words.iter().any(|w| {
            w.len() > 2 && w.starts_with("hw") && w[2..].chars().all(|c| c.is_ascii_digit())
        })
    {
        return Some(FileKind::Worksheet);
    }
    if starts(&["textbook", "book"])
        || has(&["edition", "ed", "chapter", "chapters", "ch", "isbn"])
        || words.iter().any(|w| {
            // "12e", "3rd" (editions)
            let digits = w.trim_end_matches(|c: char| c.is_ascii_alphabetic());
            !digits.is_empty()
                && digits.chars().all(|c| c.is_ascii_digit())
                && matches!(&w[digits.len()..], "e" | "ed" | "th" | "rd" | "nd" | "st")
                && digits.len() <= 2
        })
    {
        return Some(FileKind::Textbook);
    }
    if starts(&["lecture", "slide", "handout", "note", "lec"]) || has(&["notes", "summary", "week"])
    {
        return Some(FileKind::Slides);
    }
    None
}

impl Vault {
    fn kinds_path(&self) -> std::path::PathBuf {
        self.app_dir().join(KINDS_FILE)
    }

    /// The kinds you (or the assistant) picked, by file.
    pub fn filed_kinds(&self) -> BTreeMap<String, FileKind> {
        fs::read_to_string(self.kinds_path())
            .ok()
            .and_then(|t| serde_json::from_str::<BTreeMap<String, String>>(&t).ok())
            .map(|m| {
                m.into_iter()
                    .filter_map(|(k, v)| FileKind::parse(&v).map(|v| (k, v)))
                    .collect()
            })
            .unwrap_or_default()
    }

    fn save_kinds(&self, kinds: &BTreeMap<String, FileKind>) -> Result<()> {
        let dir = self.app_dir();
        fs::create_dir_all(&dir).at(&dir)?;
        let json = serde_json::to_vec_pretty(kinds).expect("strings always serialize");
        write_atomic(&self.kinds_path(), &json)
    }

    /// Files a file as a kind; `None` goes back to the app's own guess.
    pub fn set_file_kind(&self, rel: &str, kind: Option<FileKind>) -> Result<()> {
        let rel = rel.trim_matches('/');
        let mut kinds = self.filed_kinds();
        match kind {
            Some(k) => kinds.insert(rel.to_string(), k),
            None => kinds.remove(rel),
        };
        self.save_kinds(&kinds)
    }

    /// Keeps filed kinds with a file or topic that moved or was renamed.
    pub(crate) fn kinds_moved(&self, from: &str, to: &str) -> Result<()> {
        let mut kinds = self.filed_kinds();
        let moved: Vec<String> = kinds
            .keys()
            .filter(|k| *k == from || k.starts_with(&format!("{from}/")))
            .cloned()
            .collect();
        if moved.is_empty() {
            return Ok(());
        }
        for k in moved {
            let v = kinds.remove(&k).expect("listed above");
            kinds.insert(format!("{to}{}", &k[from.len()..]), v);
        }
        self.save_kinds(&kinds)
    }

    /// What kind of material a file is: the kind it was filed as, or else a
    /// guess from where it's kept and its name. `filed` is
    /// [`Vault::filed_kinds`], read once for a whole list.
    pub fn file_kind(&self, rel: &str, filed: &BTreeMap<String, FileKind>) -> FileKind {
        if let Some(k) = filed.get(rel) {
            return *k;
        }
        // A file kept with an uploaded exam or a worksheet.
        let exam = paths::parent(rel);
        if let Some(group) = exam_group(exam) {
            let name = paths::file_name(exam);
            let note = paths::join(exam, &format!("{name}.md"));
            let doc = self
                .read_text(&note)
                .ok()
                .and_then(|t| Document::parse(&t).ok())
                .unwrap_or_default();
            if group == WORKSHEETS_DIR
                || doc.get_str("type").is_some_and(|t| t.trim() == "worksheet")
            {
                // The blank worksheet the app made; anything else is your work on it.
                let stem = paths::file_name(rel)
                    .rsplit_once('.')
                    .map_or("", |(s, _)| s);
                return if stem == name {
                    FileKind::Worksheet
                } else {
                    FileKind::Graded
                };
            }
            if doc.get_str("graded").is_some_and(|g| g.trim() == "true") {
                return FileKind::Graded;
            }
            return by_name(paths::file_name(rel))
                .filter(|k| *k == FileKind::Worksheet || *k == FileKind::Graded)
                .unwrap_or(FileKind::Exam);
        }
        // A PDF copy of slides or a document made on import.
        let stem = rel.rsplit_once('.').map_or(rel, |(s, _)| s);
        if self.abs(&format!("{stem}.pptx")).is_ok_and(|p| p.is_file()) {
            return FileKind::Slides;
        }
        by_name(paths::file_name(rel)).unwrap_or(FileKind::Other)
    }

    /// The PDFs kept with a topic's uploaded exams (its own, not its
    /// subtopics'): the papers, then the answer keys.
    pub fn exam_pdfs(&self, topic: &str) -> Vec<String> {
        let mut out = Vec::new();
        for group in [ExamGroup::Mine, ExamGroup::Past] {
            let dir = paths::join(&paths::join(topic, EXAMS_DIR), group.dir());
            let Ok(abs) = self.abs(&dir) else { continue };
            let Ok(entries) = fs::read_dir(&abs) else {
                continue;
            };
            let mut exams: Vec<String> = entries
                .flatten()
                .filter(|e| e.path().is_dir())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| !n.starts_with('.'))
                .collect();
            exams.sort_by_key(|n| n.to_lowercase());
            for name in exams {
                let rel = paths::join(&dir, &name);
                let Ok(abs) = self.abs(&rel) else { continue };
                let Ok(files) = fs::read_dir(&abs) else {
                    continue;
                };
                let mut pdfs: Vec<String> = files
                    .flatten()
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .filter(|n| !n.starts_with('.') && n.to_lowercase().ends_with(".pdf"))
                    .collect();
                pdfs.sort_by_key(|n| n.to_lowercase());
                // The paper first, then the answer key, as the exam's note lists them.
                let doc = self
                    .read_text(&paths::join(&rel, &format!("{name}.md")))
                    .ok()
                    .and_then(|t| Document::parse(&t).ok())
                    .unwrap_or_default();
                let listed: Vec<String> = ["paper", "key"]
                    .iter()
                    .flat_map(|k| doc.get_list(k))
                    .map(|n| n.trim().to_string())
                    .collect();
                pdfs.sort_by_key(|n| listed.iter().position(|l| l == n).unwrap_or(usize::MAX));
                out.extend(pdfs.into_iter().map(|n| paths::join(&rel, &n)));
            }
        }
        // Worksheets: the blank one, then your work on it.
        let dir = paths::join(&paths::join(topic, EXAMS_DIR), WORKSHEETS_DIR);
        if let Ok(entries) = self.abs(&dir).and_then(|a| fs::read_dir(&a).at(&a)) {
            let mut sheets: Vec<String> = entries
                .flatten()
                .filter(|e| e.path().is_dir())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| !n.starts_with('.'))
                .collect();
            sheets.sort_by_key(|n| n.to_lowercase());
            for name in sheets {
                let rel = paths::join(&dir, &name);
                let Ok(files) = self.abs(&rel).and_then(|a| fs::read_dir(&a).at(&a)) else {
                    continue;
                };
                let mut pdfs: Vec<String> = files
                    .flatten()
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .filter(|n| !n.starts_with('.') && n.to_lowercase().ends_with(".pdf"))
                    .collect();
                let blank = format!("{name}.pdf");
                pdfs.sort_by_key(|n| (n != &blank, n.to_lowercase()));
                out.extend(pdfs.into_iter().map(|n| paths::join(&rel, &n)));
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_say_what_a_pdf_is() {
        let k = |n: &str| by_name(n);
        assert_eq!(k("Biology Textbook.pdf"), Some(FileKind::Textbook));
        assert_eq!(k("Campbell Biology 12e.pdf"), Some(FileKind::Textbook));
        assert_eq!(
            k("Stewart Calculus 8th Edition.pdf"),
            Some(FileKind::Textbook)
        );
        assert_eq!(k("Lecture 3 - Cells.pdf"), Some(FileKind::Slides));
        assert_eq!(k("Week 2 slides.pdf"), Some(FileKind::Slides));
        assert_eq!(k("Worksheet 4.pdf"), Some(FileKind::Worksheet));
        assert_eq!(k("HW3.pdf"), Some(FileKind::Worksheet));
        assert_eq!(k("Problem Set 2.pdf"), Some(FileKind::Worksheet));
        assert_eq!(k("Midterm 2025.pdf"), Some(FileKind::Exam));
        assert_eq!(k("Unit 2 quiz.pdf"), Some(FileKind::Exam));
        assert_eq!(k("Midterm graded.pdf"), Some(FileKind::Graded));
        assert_eq!(k("Photosynthesis.pdf"), None);
        // Words, not parts of words.
        assert_eq!(k("Contest results.pdf"), None);
        assert_eq!(k("Facebook.pdf"), None);
    }

    #[test]
    fn filed_kinds_win_and_follow_moves() {
        let t = tempfile::tempdir().unwrap();
        let v = Vault::open(t.path()).unwrap();
        v.create_topic("", "Bio").unwrap();
        fs::write(t.path().join("Bio/Photosynthesis.pdf"), b"%PDF-1").unwrap();
        fs::write(t.path().join("Bio/Lecture 1.pdf"), b"%PDF-1").unwrap();
        let filed = v.filed_kinds();
        assert_eq!(
            v.file_kind("Bio/Photosynthesis.pdf", &filed),
            FileKind::Other
        );
        assert_eq!(v.file_kind("Bio/Lecture 1.pdf", &filed), FileKind::Slides);

        v.set_file_kind("Bio/Photosynthesis.pdf", Some(FileKind::Textbook))
            .unwrap();
        let filed = v.filed_kinds();
        assert_eq!(
            v.file_kind("Bio/Photosynthesis.pdf", &filed),
            FileKind::Textbook
        );

        let moved = v.rename("Bio", "Biology").unwrap();
        assert_eq!(moved, "Biology");
        let filed = v.filed_kinds();
        assert_eq!(
            v.file_kind("Biology/Photosynthesis.pdf", &filed),
            FileKind::Textbook
        );
        v.rename("Biology/Photosynthesis.pdf", "Raven").unwrap();
        assert_eq!(
            v.file_kind("Biology/Raven.pdf", &v.filed_kinds()),
            FileKind::Textbook
        );

        v.set_file_kind("Biology/Raven.pdf", None).unwrap();
        assert_eq!(
            v.file_kind("Biology/Raven.pdf", &v.filed_kinds()),
            FileKind::Other
        );
    }

    #[test]
    fn exam_papers_are_exams_or_graded_work() {
        let t = tempfile::tempdir().unwrap();
        let v = Vault::open(t.path()).unwrap();
        v.create_topic("", "Bio").unwrap();
        let set = v
            .create_exam(
                "Bio",
                "Unit 2 quiz",
                ExamGroup::Mine,
                chrono::NaiveDate::from_ymd_opt(2026, 1, 1).unwrap(),
            )
            .unwrap();
        fs::write(t.path().join(&set.path).join("paper.pdf"), b"%PDF-1").unwrap();
        fs::write(t.path().join(&set.path).join("key.pdf"), b"%PDF-1").unwrap();
        v.set_exam_files(&set.path, &["paper.pdf".into()], &["key.pdf".into()])
            .unwrap();
        let paper = format!("{}/paper.pdf", set.path);
        let key = format!("{}/key.pdf", set.path);
        assert_eq!(v.exam_pdfs("Bio"), vec![paper.clone(), key.clone()]);
        assert_eq!(v.file_kind(&paper, &v.filed_kinds()), FileKind::Exam);
        v.set_exam_graded(&set.path, true).unwrap();
        assert_eq!(v.file_kind(&paper, &v.filed_kinds()), FileKind::Graded);

        // A worksheet: the blank one the app made, and your work on it.
        let ws = t.path().join("Bio/Exams/Worksheets/Cells");
        fs::create_dir_all(&ws).unwrap();
        fs::write(ws.join("Cells.md"), "---\ntype: worksheet\n---\n").unwrap();
        fs::write(ws.join("Cells.pdf"), b"%PDF-1").unwrap();
        fs::write(ws.join("scan 1.pdf"), b"%PDF-1").unwrap();
        let f = v.filed_kinds();
        assert_eq!(
            v.file_kind("Bio/Exams/Worksheets/Cells/Cells.pdf", &f),
            FileKind::Worksheet
        );
        assert_eq!(
            v.file_kind("Bio/Exams/Worksheets/Cells/scan 1.pdf", &f),
            FileKind::Graded
        );
        assert_eq!(
            v.exam_pdfs("Bio")[2..],
            [
                "Bio/Exams/Worksheets/Cells/Cells.pdf",
                "Bio/Exams/Worksheets/Cells/scan 1.pdf"
            ]
        );
    }
}
