//! Version history for notes.
//!
//! Before a note is overwritten, its old text is kept as a snapshot in
//! `.studyaid/history/<note path>/<time>.md`. While a note is being edited
//! (it saves as you type) at most one snapshot is taken every ten minutes,
//! so the history holds the note as it was before each stretch of editing.
//! Flashcards and practice questions keep no history.

use std::fs;
use std::path::PathBuf;

use chrono::{DateTime, Local, NaiveDateTime, TimeZone};
use serde::Serialize;

use crate::error::IoContext;
use crate::vault::{write_atomic, CARDS_DIR, QUESTIONS_DIR};
use crate::{Error, Result, Vault};

const HISTORY_DIR: &str = "history";
/// Snapshots kept per note; the oldest go first.
pub const MAX_VERSIONS: usize = 100;
/// Minimum time between automatic snapshots of one note.
const QUIET_MINUTES: i64 = 10;
const STAMP: &str = "%Y%m%d-%H%M%S%3f";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteVersion {
    /// Pass this back to read or restore the version.
    pub id: String,
    pub at: DateTime<chrono::FixedOffset>,
    pub chars: usize,
    /// The first line with text in it, for the list.
    pub preview: String,
}

fn keeps_history(rel: &str) -> bool {
    rel.ends_with(".md")
        && !rel.starts_with('.')
        && !rel
            .split('/')
            .any(|p| p == CARDS_DIR || p == QUESTIONS_DIR || p.starts_with('.'))
}

fn parse_stamp(id: &str) -> Option<DateTime<Local>> {
    let t = NaiveDateTime::parse_from_str(id, STAMP).ok()?;
    Local.from_local_datetime(&t).earliest()
}

fn valid_id(id: &str) -> Result<()> {
    if parse_stamp(id).is_some() && id.chars().all(|c| c.is_ascii_digit() || c == '-') {
        Ok(())
    } else {
        Err(Error::InvalidPath(format!("{id} is not a saved version")))
    }
}

impl Vault {
    fn history_dir(&self, rel: &str) -> Result<PathBuf> {
        let rel = rel.trim_matches('/');
        // Resolving the note path first keeps it inside the vault.
        self.abs(rel)?;
        Ok(self.app_dir().join(HISTORY_DIR).join(rel))
    }

    /// Snapshot ids of a note, oldest first.
    fn version_ids(&self, rel: &str) -> Result<Vec<String>> {
        let dir = self.history_dir(rel)?;
        let Ok(entries) = fs::read_dir(&dir) else {
            return Ok(Vec::new());
        };
        let mut ids: Vec<String> = entries
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                let id = name.strip_suffix(".md")?.to_string();
                parse_stamp(&id).map(|_| id)
            })
            .collect();
        ids.sort();
        Ok(ids)
    }

    fn save_snapshot(&self, rel: &str, text: &str) -> Result<()> {
        let dir = self.history_dir(rel)?;
        fs::create_dir_all(&dir).at(&dir)?;
        let mut id = Local::now().format(STAMP).to_string();
        while dir.join(format!("{id}.md")).exists() {
            // Two snapshots in the same millisecond: nudge the later one.
            let t = parse_stamp(&id).unwrap_or_else(Local::now) + chrono::Duration::milliseconds(1);
            id = t.format(STAMP).to_string();
        }
        write_atomic(&dir.join(format!("{id}.md")), text.as_bytes())?;
        let ids = self.version_ids(rel)?;
        if ids.len() > MAX_VERSIONS {
            for old in &ids[..ids.len() - MAX_VERSIONS] {
                let _ = fs::remove_file(dir.join(format!("{old}.md")));
            }
        }
        Ok(())
    }

    /// Called just before a note is overwritten with `new_text`.
    pub(crate) fn snapshot_before_write(&self, rel: &str, new_text: &str) -> Result<()> {
        if !keeps_history(rel) {
            return Ok(());
        }
        let Ok(old) = fs::read_to_string(self.abs(rel)?) else {
            return Ok(());
        };
        if old == new_text || old.trim().is_empty() {
            return Ok(());
        }
        if let Some(last) = self.version_ids(rel)?.last().and_then(|id| parse_stamp(id)) {
            if Local::now() - last < chrono::Duration::minutes(QUIET_MINUTES) {
                return Ok(());
            }
        }
        self.save_snapshot(rel, &old)
    }

    /// A note's saved versions, newest first.
    pub fn note_versions(&self, rel: &str) -> Result<Vec<NoteVersion>> {
        let dir = self.history_dir(rel)?;
        let mut out = Vec::new();
        for id in self.version_ids(rel)?.into_iter().rev() {
            let Ok(text) = fs::read_to_string(dir.join(format!("{id}.md"))) else {
                continue;
            };
            let Some(at) = parse_stamp(&id) else { continue };
            let preview = text
                .lines()
                .map(|l| l.trim().trim_start_matches('#').trim())
                .find(|l| !l.is_empty() && *l != "---")
                .unwrap_or("")
                .chars()
                .take(120)
                .collect();
            out.push(NoteVersion {
                id,
                at: at.fixed_offset(),
                chars: text.chars().count(),
                preview,
            });
        }
        Ok(out)
    }

    pub fn read_note_version(&self, rel: &str, id: &str) -> Result<String> {
        valid_id(id)?;
        let p = self.history_dir(rel)?.join(format!("{id}.md"));
        if !p.is_file() {
            return Err(Error::NotFound(format!("{rel} version {id}")));
        }
        fs::read_to_string(&p).at(&p)
    }

    /// Puts an earlier version back. The text it replaces is kept as a
    /// version first, so a restore can itself be undone.
    pub fn restore_note_version(&self, rel: &str, id: &str) -> Result<String> {
        let text = self.read_note_version(rel, id)?;
        let current = self.read_text(rel)?;
        if current != text {
            self.save_snapshot(rel, &current)?;
            write_atomic(&self.abs(rel)?, text.as_bytes())?;
        }
        Ok(text)
    }

    /// Keeps history with a note or topic that was renamed or moved.
    pub(crate) fn history_moved(&self, from: &str, to: &str) -> Result<()> {
        let (src, dst) = (self.history_dir(from)?, self.history_dir(to)?);
        if !src.exists() || dst.exists() {
            return Ok(());
        }
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).at(parent)?;
        }
        fs::rename(&src, &dst).at(&src)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_versions_and_restores() {
        let tmp = tempfile::tempdir().unwrap();
        let v = Vault::create(tmp.path()).unwrap();
        let topic = v.create_topic("", "Bio").unwrap();
        let note = format!("{topic}/Bio.md");
        v.write_note(&note, "# Bio\n\nFirst draft").unwrap();
        // The title-only start is kept, then typing within ten minutes is not.
        v.write_note(&note, "# Bio\n\nSecond draft").unwrap();
        let list = v.note_versions(&note).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].preview, "Bio");
        assert_eq!(
            v.read_note_version(&note, &list[0].id).unwrap(),
            "# Bio\n\n"
        );

        // Restoring keeps the replaced text as a version.
        v.restore_note_version(&note, &list[0].id).unwrap();
        assert_eq!(v.read_text(&note).unwrap(), "# Bio\n\n");
        let list = v.note_versions(&note).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(
            v.read_note_version(&note, &list[0].id).unwrap(),
            "# Bio\n\nSecond draft"
        );

        // History follows renames and moves, including the topic's own note.
        let renamed = v.rename(&topic, "Biology").unwrap();
        assert_eq!(v.note_versions("Biology/Biology.md").unwrap().len(), 2);
        let other = v.create_topic("", "Science").unwrap();
        v.move_entry(&renamed, &other, None).unwrap();
        assert_eq!(
            v.note_versions("Science/Biology/Biology.md").unwrap().len(),
            2
        );

        // Bad ids are refused; cards keep no history.
        assert!(v
            .read_note_version("Science/Biology/Biology.md", "../x")
            .is_err());
        assert!(!keeps_history("Bio/Cards/abc.md"));
    }
}
