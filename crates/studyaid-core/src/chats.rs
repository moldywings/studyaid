//! Study chats imported from other AIs. The chat itself is saved as an
//! ordinary note; what it showed about the student (points they struggled
//! with or got right) is logged in `.studyaid/chats.jsonl`, one line per
//! point, and counts in the weak-areas view like an answer.

use std::fs;
use std::io::Write;

use chrono::NaiveDate;
use serde::Deserialize;

use crate::ai::chat_review::{ChatPoint, PointKind};
use crate::error::IoContext;
use crate::vault::{write_atomic, Vault};
use crate::Result;

pub const CHATS_LOG: &str = "chats.jsonl";

#[derive(Deserialize)]
struct Line {
    path: String,
}

/// The note a logged point belongs to: its path without the `#n`.
pub fn note_of(path: &str) -> &str {
    path.rsplit_once('#').map_or(path, |(n, _)| n)
}

impl Vault {
    /// Logs the points found in the chat saved as `note`, replacing any
    /// logged for that note before (when a chat is imported again).
    pub fn log_chat_points(&self, note: &str, points: &[ChatPoint], today: NaiveDate) -> Result<()> {
        let log = self.app_dir().join(CHATS_LOG);
        if let Some(dir) = log.parent() {
            fs::create_dir_all(dir).at(dir)?;
        }
        let old = fs::read_to_string(&log).unwrap_or_default();
        let kept: Vec<&str> = old
            .lines()
            .filter(|l| !l.trim().is_empty())
            .filter(|l| serde_json::from_str::<Line>(l).map_or(true, |x| note_of(&x.path) != note))
            .collect();
        if kept.len() != old.lines().filter(|l| !l.trim().is_empty()).count() {
            let mut text = kept.join("\n");
            if !text.is_empty() {
                text.push('\n');
            }
            write_atomic(&log, text.as_bytes())?;
        }
        let at = chrono::Local::now().to_rfc3339();
        let mut f = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log)
            .at(&log)?;
        for (i, p) in points.iter().enumerate() {
            if p.topic.is_empty() {
                continue;
            }
            let line = serde_json::json!({
                "at": at,
                "date": today,
                "path": format!("{note}#{}", i + 1),
                "topic": p.topic,
                "correct": p.kind == PointKind::Strength,
                "point": p.point,
            });
            writeln!(f, "{line}").at(&log)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn point(kind: PointKind, topic: &str, text: &str) -> ChatPoint {
        ChatPoint {
            kind,
            topic: topic.into(),
            point: text.into(),
            detail: String::new(),
        }
    }

    #[test]
    fn chat_points_count_in_weak_areas() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::create(dir.path()).unwrap();
        v.create_topic("", "Physics").unwrap();
        v.create_topic("Physics", "Work").unwrap();
        let note = "Physics/Work/Problem set 4.md";
        v.write_note(note, "# Problem set 4\n").unwrap();
        let today = NaiveDate::from_ymd_opt(2026, 12, 1).unwrap();
        let points = vec![
            point(PointKind::Struggle, "Physics/Work", "Sign of work by friction"),
            point(PointKind::Struggle, "Physics/Work", "Units of energy"),
            point(PointKind::Strength, "Physics", "Free-body diagrams"),
            point(PointKind::Struggle, "", "No topic"),
        ];
        v.log_chat_points(note, &points, today).unwrap();
        let w = v.weak_areas(today, 90, None);
        let work = w.topics.iter().find(|t| t.topic == "Physics/Work").unwrap();
        assert_eq!((work.answers, work.misses), (2, 2));
        let physics = w.topics.iter().find(|t| t.topic == "Physics").unwrap();
        assert_eq!((physics.answers, physics.misses), (1, 0));
        assert_eq!(w.items.len(), 2);
        assert_eq!(w.items[0].kind, "chat");
        assert_eq!(w.items[0].label, "Sign of work by friction");
        assert_eq!(w.items[0].path, format!("{note}#1"));

        // Importing again replaces the earlier points.
        v.log_chat_points(note, &points[..1], today).unwrap();
        let w = v.weak_areas(today, 90, None);
        assert_eq!(w.items.len(), 1);
        assert!(w.topics.iter().all(|t| t.topic != "Physics"));

        // Points from a deleted chat note drop off the missed list.
        v.trash(note).unwrap();
        assert!(v.weak_areas(today, 90, None).items.is_empty());
    }
}
