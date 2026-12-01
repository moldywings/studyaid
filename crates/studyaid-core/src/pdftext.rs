//! Text of the library's PDFs, so search can find what's inside them.
//!
//! The app reads each PDF's text (PDF.js in the window, which also handles
//! the text the app adds to scanned pages) and saves it here, one small file
//! per PDF in `.studyaid/pdf-text/`. Each is named after the PDF's size and
//! modification time rather than its path, so moving or renaming a PDF keeps
//! its text, and changing the PDF means it's read again.

use std::collections::HashSet;
use std::fs;
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};

use crate::error::{IoContext, Result};
use crate::vault::{extension, write_atomic, Vault};

const DIR: &str = "pdf-text";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Saved {
    /// Where the PDF was when it was read (for people looking at the file).
    path: String,
    pages: Vec<String>,
}

impl Vault {
    /// The PDF's size and modification time, as a file name.
    fn pdf_fingerprint(&self, rel: &str) -> Option<String> {
        let meta = fs::metadata(self.abs(rel).ok()?).ok()?;
        let modified = meta
            .modified()
            .ok()?
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_millis();
        Some(format!("{}-{modified}.json", meta.len()))
    }

    fn pdf_text_dir(&self) -> std::path::PathBuf {
        self.app_dir().join(DIR)
    }

    /// Saves a PDF's text, one string per page.
    pub fn save_pdf_text(&self, rel: &str, pages: Vec<String>) -> Result<()> {
        let Some(name) = self.pdf_fingerprint(rel) else {
            return Err(crate::Error::NotFound(rel.to_string()));
        };
        let dir = self.pdf_text_dir();
        fs::create_dir_all(&dir).at(&dir)?;
        let saved = Saved {
            path: rel.to_string(),
            pages,
        };
        let json = serde_json::to_vec(&saved).expect("strings always serialize");
        write_atomic(&dir.join(name), &json)
    }

    /// A PDF's saved text, if it has been read since it last changed.
    pub fn pdf_text(&self, rel: &str) -> Option<Vec<String>> {
        let name = self.pdf_fingerprint(rel)?;
        let text = fs::read(self.pdf_text_dir().join(name)).ok()?;
        serde_json::from_slice::<Saved>(&text).ok().map(|s| s.pages)
    }

    /// PDFs whose text hasn't been read yet (or that changed since). Also
    /// clears out text saved for PDFs that are gone.
    pub fn unread_pdfs(&self) -> Vec<String> {
        let pdfs: Vec<String> = self
            .all_files()
            .into_iter()
            .filter(|p| extension(p) == "pdf")
            .collect();
        let mut wanted = HashSet::new();
        let mut unread = Vec::new();
        let dir = self.pdf_text_dir();
        for p in pdfs {
            match self.pdf_fingerprint(&p) {
                Some(name) => {
                    if !dir.join(&name).is_file() {
                        unread.push(p);
                    }
                    wanted.insert(name);
                }
                None => continue,
            }
        }
        if let Ok(rd) = fs::read_dir(&dir) {
            for e in rd.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                if name.ends_with(".json") && !wanted.contains(&name) {
                    let _ = fs::remove_file(e.path());
                }
            }
        }
        unread
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_follows_the_pdf_and_is_dropped_when_it_changes() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::create(dir.path()).unwrap();
        v.create_topic("", "Bio").unwrap();
        fs::write(dir.path().join("Bio/a.pdf"), b"%PDF-1").unwrap();
        assert_eq!(v.unread_pdfs(), vec!["Bio/a.pdf".to_string()]);
        v.save_pdf_text("Bio/a.pdf", vec!["page one".into(), "page two".into()])
            .unwrap();
        assert!(v.unread_pdfs().is_empty());
        assert_eq!(v.pdf_text("Bio/a.pdf").unwrap()[1], "page two");

        // A move keeps it.
        v.create_topic("", "Chem").unwrap();
        v.move_entry("Bio/a.pdf", "Chem", None).unwrap();
        assert_eq!(v.pdf_text("Chem/a.pdf").unwrap()[0], "page one");

        // A changed file is read again, and the old text is cleared out.
        fs::write(dir.path().join("Chem/a.pdf"), b"%PDF-1 changed").unwrap();
        assert!(v.pdf_text("Chem/a.pdf").is_none());
        assert_eq!(v.unread_pdfs(), vec!["Chem/a.pdf".to_string()]);
        let saved = fs::read_dir(dir.path().join(".studyaid/pdf-text")).unwrap().count();
        assert_eq!(saved, 0);
        assert!(v.save_pdf_text("Nope/b.pdf", vec![]).is_err());
    }
}
