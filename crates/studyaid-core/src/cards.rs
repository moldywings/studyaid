//! Flashcards, stored one per file so they stay readable and merge cleanly
//! when syncing.
//!
//! ```text
//! Biology/Cell Biology/Cards/phases-of-mitosis-3f2a9c1d.md
//! ---
//! id: 3f2a9c1d-...
//! type: flashcard
//! created: 2026-12-01
//! source: "[[Lecture 3.pdf#page=4]]"
//! due: 2026-12-04
//! interval: 3
//! ease: 2.5
//! reps: 2
//! lapses: 0
//! last_reviewed: 2026-12-01
//! ---
//! What are the phases of mitosis?
//!
//! ---
//!
//! Prophase, metaphase, anaphase and telophase.
//! ```
//!
//! The front is everything before the first line that is just `---`, and the
//! back is everything after it.

use std::fs;
use std::io::Write;

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use serde_yaml::Value;

use crate::error::IoContext;
use crate::frontmatter::Document;
use crate::srs::{Rating, Schedule, START_EASE};
use crate::vault::{unique_path, write_atomic, Vault, CARDS_DIR};
use crate::{paths, Error, Result};

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    pub id: String,
    /// Where the card file lives.
    pub path: String,
    /// The topic folder the card belongs to.
    pub topic: String,
    pub front: String,
    pub back: String,
    /// Where the card came from, as an Obsidian link such as
    /// `[[Lecture 3.pdf#page=4]]`.
    pub source: Option<String>,
    pub created: Option<NaiveDate>,
    pub schedule: Schedule,
}

/// What the editor sends when a card is created or changed.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardInput {
    /// Set when editing an existing card.
    pub path: Option<String>,
    pub topic: String,
    pub front: String,
    pub back: String,
    #[serde(default)]
    pub source: Option<String>,
}

/// Counts for a topic's study button.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeckSummary {
    pub total: usize,
    pub new: usize,
    pub due: usize,
}

/// Days until a card comes back for each answer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReviewPreview {
    pub again: u32,
    pub hard: u32,
    pub good: u32,
    pub easy: u32,
}

impl Card {
    fn from_markdown(path: &str, text: &str) -> Result<Card> {
        let bad = |reason: String| Error::BadCard {
            path: path.to_string(),
            reason,
        };
        let doc = Document::parse(text).map_err(|e| bad(e.to_string()))?;
        let (front, back) = split_sides(&doc.body);
        let date = |key: &str| {
            doc.get_str(key)
                .and_then(|s| NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok())
        };
        let schedule = Schedule {
            due: date("due"),
            interval: doc.get_u32("interval").unwrap_or(0),
            ease: doc
                .get_f64("ease")
                .filter(|e| e.is_finite() && *e > 0.0)
                .unwrap_or(START_EASE),
            reps: doc.get_u32("reps").unwrap_or(0),
            lapses: doc.get_u32("lapses").unwrap_or(0),
            last_reviewed: date("last_reviewed"),
        };
        // A card file is `<topic>/Cards/<name>.md`.
        let cards_dir = paths::parent(path);
        let topic = paths::parent(cards_dir).to_string();
        Ok(Card {
            id: doc.get_str("id").unwrap_or_else(|| path.to_string()),
            path: path.to_string(),
            topic,
            front,
            back,
            source: doc.get_str("source").filter(|s| !s.trim().is_empty()),
            created: date("created"),
            schedule,
        })
    }
}

fn split_sides(body: &str) -> (String, String) {
    let mut front = Vec::new();
    let mut back = Vec::new();
    let mut on_back = false;
    for line in body.lines() {
        if !on_back && line.trim() == "---" {
            on_back = true;
            continue;
        }
        if on_back {
            back.push(line);
        } else {
            front.push(line);
        }
    }
    (front.join("\n").trim().to_string(), back.join("\n").trim().to_string())
}

/// A front side can't contain the separator line, so swap it for another
/// horizontal rule that looks the same.
fn clean_front(front: &str) -> String {
    front
        .lines()
        .map(|l| if l.trim() == "---" { "***" } else { l })
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

fn write_schedule(doc: &mut Document, s: &Schedule) {
    match s.due {
        Some(d) => doc.set("due", d.format("%Y-%m-%d").to_string()),
        None => doc.remove("due"),
    }
    doc.set("interval", s.interval as u64);
    doc.set("ease", (s.ease * 100.0).round() / 100.0);
    doc.set("reps", s.reps as u64);
    doc.set("lapses", s.lapses as u64);
    match s.last_reviewed {
        Some(d) => doc.set("last_reviewed", d.format("%Y-%m-%d").to_string()),
        None => doc.remove("last_reviewed"),
    }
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
        "card".into()
    } else {
        out
    }
}

impl Vault {
    /// Cards in a topic, and in all its subtopics when `recursive` is set.
    /// Files that can't be read as cards are skipped.
    pub fn list_cards(&self, topic: &str, recursive: bool) -> Result<Vec<Card>> {
        let dir = self.abs(topic)?;
        if !dir.is_dir() {
            return Err(Error::NotFound(topic.to_string()));
        }
        let mut cards = Vec::new();
        let walker = walkdir::WalkDir::new(&dir)
            .max_depth(if recursive { usize::MAX } else { 2 })
            .into_iter()
            .filter_entry(|e| e.depth() == 0 || !e.file_name().to_string_lossy().starts_with('.'));
        for entry in walker.flatten() {
            if !entry.file_type().is_file() {
                continue;
            }
            let p = entry.path();
            let in_cards_dir = p
                .parent()
                .and_then(|d| d.file_name())
                .is_some_and(|n| n == CARDS_DIR);
            if !in_cards_dir || p.extension().is_none_or(|e| e != "md") {
                continue;
            }
            let Some(rel) = self.rel(p) else { continue };
            let Ok(text) = fs::read_to_string(p) else { continue };
            if let Ok(card) = Card::from_markdown(&rel, &text) {
                cards.push(card);
            }
        }
        cards.sort_by(|a, b| a.created.cmp(&b.created).then_with(|| a.path.cmp(&b.path)));
        Ok(cards)
    }

    pub fn read_card(&self, path: &str) -> Result<Card> {
        Card::from_markdown(path, &self.read_text(path)?)
    }

    /// Creates a card, or updates the text of an existing one. Editing a card
    /// keeps its review history and any extra properties.
    pub fn save_card(&self, input: &CardInput, today: NaiveDate) -> Result<Card> {
        let front = clean_front(&input.front);
        let back = input.back.trim().to_string();
        if front.is_empty() {
            return Err(Error::InvalidName("a card needs a front".into()));
        }
        let (rel, mut doc) = match &input.path {
            Some(path) => {
                if paths::parent(paths::parent(path)) != input.topic.trim_matches('/')
                    || !path.ends_with(".md")
                {
                    return Err(Error::InvalidPath(path.clone()));
                }
                let doc = Document::parse(&self.read_text(path)?)?;
                (path.clone(), doc)
            }
            None => {
                let topic_dir = self.abs(&input.topic)?;
                if !topic_dir.is_dir() || input.topic.trim_matches('/').is_empty() {
                    return Err(Error::NotFound(input.topic.clone()));
                }
                let dir = topic_dir.join(CARDS_DIR);
                fs::create_dir_all(&dir).at(&dir)?;
                let id = uuid::Uuid::new_v4().to_string();
                let name = format!("{}-{}.md", slug(&front), &id[..8]);
                let file = unique_path(&dir, &name);
                let rel = self.rel(&file).unwrap_or_default();
                let mut doc = Document::default();
                doc.set("id", id);
                doc.set("type", "flashcard");
                doc.set("created", today.format("%Y-%m-%d").to_string());
                write_schedule(&mut doc, &Schedule::default());
                (rel, doc)
            }
        };
        match input.source.as_deref().map(str::trim) {
            Some(s) if !s.is_empty() => doc.set("source", s.to_string()),
            _ => doc.remove("source"),
        }
        doc.body = format!("{front}\n\n---\n\n{back}\n");
        let abs = self.abs(&rel)?;
        write_atomic(&abs, doc.to_markdown().as_bytes())?;
        self.read_card(&rel)
    }

    /// Records an answer: updates the card's schedule and appends to the
    /// review log used for stats and the weak-areas view.
    pub fn review_card(&self, path: &str, rating: Rating, today: NaiveDate) -> Result<Card> {
        let text = self.read_text(path)?;
        let card = Card::from_markdown(path, &text)?;
        let next = card.schedule.review(rating, today);
        let mut doc = Document::parse(&text)?;
        write_schedule(&mut doc, &next);
        if doc.props.get("id").is_none() {
            doc.set("id", Value::String(card.id.clone()));
        }
        write_atomic(&self.abs(path)?, doc.to_markdown().as_bytes())?;
        self.log_review(&card, rating, &next, today)?;
        self.read_card(path)
    }

    /// Moves a card to `next` after a review with the tutor. `by` says which
    /// lesson and problem it was, so it can be taken back.
    pub(crate) fn review_card_as(
        &self,
        path: &str,
        rating: Rating,
        next: &Schedule,
        today: NaiveDate,
        by: &str,
    ) -> Result<()> {
        let card = self.read_card(path)?;
        self.set_schedule(path, next)?;
        self.append_log(&serde_json::json!({
            "at": chrono::Local::now().to_rfc3339(),
            "date": today,
            "card": card.id,
            "path": card.path,
            "topic": card.topic,
            "rating": rating,
            "interval": next.interval,
            "tutor": by,
        }))
    }

    /// Takes back a review made with [`Vault::review_card_as`].
    pub(crate) fn undo_card_review(&self, path: &str, before: &Schedule, by: &str) -> Result<()> {
        let id = self.read_card(path)?.id;
        self.set_schedule(path, before)?;
        let log = self.app_dir().join("reviews.jsonl");
        let text = fs::read_to_string(&log).at(&log)?;
        let kept: String = text
            .lines()
            .filter(|l| {
                serde_json::from_str::<serde_json::Value>(l)
                    .map_or(true, |x| x["tutor"] != by || x["card"] != id.as_str())
            })
            .map(|l| format!("{l}\n"))
            .collect();
        write_atomic(&log, kept.as_bytes())
    }

    fn set_schedule(&self, path: &str, s: &Schedule) -> Result<()> {
        let mut doc = Document::parse(&self.read_text(path)?)?;
        write_schedule(&mut doc, s);
        write_atomic(&self.abs(path)?, doc.to_markdown().as_bytes())
    }

    /// The interval in days each answer button would give, for the labels
    /// under the buttons.
    pub fn review_preview(&self, path: &str, today: NaiveDate) -> Result<ReviewPreview> {
        let s = self.read_card(path)?.schedule;
        Ok(ReviewPreview {
            again: s.review(Rating::Again, today).interval,
            hard: s.review(Rating::Hard, today).interval,
            good: s.review(Rating::Good, today).interval,
            easy: s.review(Rating::Easy, today).interval,
        })
    }

    /// Records an answer from a practice session. Practice never changes a
    /// card's schedule; the answer only goes into the review log, marked as
    /// practice, so stats and the weak-areas view can still use it.
    pub fn log_practice(&self, path: &str, rating: Rating, today: NaiveDate) -> Result<()> {
        let card = self.read_card(path)?;
        let line = serde_json::json!({
            "at": chrono::Local::now().to_rfc3339(),
            "date": today,
            "card": card.id,
            "path": card.path,
            "topic": card.topic,
            "rating": rating,
            "practice": true,
        });
        self.append_log(&line)
    }

    fn log_review(&self, card: &Card, rating: Rating, next: &Schedule, today: NaiveDate) -> Result<()> {
        let line = serde_json::json!({
            "at": chrono::Local::now().to_rfc3339(),
            "date": today,
            "card": card.id,
            "path": card.path,
            "topic": card.topic,
            "rating": rating,
            "interval": next.interval,
        });
        self.append_log(&line)
    }

    fn append_log(&self, line: &serde_json::Value) -> Result<()> {
        let log = self.app_dir().join("reviews.jsonl");
        let mut f = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log)
            .at(&log)?;
        writeln!(f, "{line}").at(&log)
    }

    /// Cards to study now: everything due (oldest first), then up to
    /// `new_limit` cards that have never been studied.
    pub fn study_queue(&self, topic: &str, today: NaiveDate, new_limit: usize) -> Result<Vec<Card>> {
        let cards = self.list_cards(topic, true)?;
        let mut due: Vec<Card> = cards
            .iter()
            .filter(|c| c.schedule.is_due(today))
            .cloned()
            .collect();
        due.sort_by_key(|c| c.schedule.due);
        let new = cards
            .into_iter()
            .filter(|c| c.schedule.is_new())
            .take(new_limit);
        due.extend(new);
        Ok(due)
    }

    pub fn deck_summary(&self, topic: &str, today: NaiveDate) -> Result<DeckSummary> {
        let cards = self.list_cards(topic, true)?;
        Ok(DeckSummary {
            total: cards.len(),
            new: cards.iter().filter(|c| c.schedule.is_new()).count(),
            due: cards.iter().filter(|c| c.schedule.is_due(today)).count(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (tempfile::TempDir, Vault, NaiveDate) {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::open(dir.path()).unwrap();
        v.create_topic("", "Bio").unwrap();
        v.create_topic("Bio", "Cells").unwrap();
        (dir, v, NaiveDate::from_ymd_opt(2026, 12, 1).unwrap())
    }

    fn input(topic: &str, front: &str, back: &str) -> CardInput {
        CardInput {
            path: None,
            topic: topic.into(),
            front: front.into(),
            back: back.into(),
            source: None,
        }
    }

    #[test]
    fn create_and_read_back() {
        let (_d, v, today) = setup();
        let mut i = input("Bio/Cells", "What is the powerhouse of the cell?", "The **mitochondria**.\n\n---\n\nmore");
        i.source = Some("[[Lecture.pdf#page=2]]".into());
        let c = v.save_card(&i, today).unwrap();
        assert!(c.path.starts_with("Bio/Cells/Cards/what-is-the-powerhouse-of-the-cell-"));
        assert_eq!(c.topic, "Bio/Cells");
        assert_eq!(c.back, "The **mitochondria**.\n\n---\n\nmore");
        assert_eq!(c.source.as_deref(), Some("[[Lecture.pdf#page=2]]"));
        assert!(c.schedule.is_new());
        let text = v.read_text(&c.path).unwrap();
        assert!(text.contains("type: flashcard"));
        assert!(text.contains("What is the powerhouse of the cell?\n\n---\n\nThe **mitochondria**."));
    }

    #[test]
    fn front_separator_is_neutralised() {
        let (_d, v, today) = setup();
        let c = v.save_card(&input("Bio", "a\n---\nb", "c"), today).unwrap();
        assert_eq!(c.front, "a\n***\nb");
        assert_eq!(c.back, "c");
    }

    #[test]
    fn empty_front_or_bad_topic_is_refused() {
        let (_d, v, today) = setup();
        assert!(v.save_card(&input("Bio", "  ", "x"), today).is_err());
        assert!(v.save_card(&input("Nope", "q", "a"), today).is_err());
        assert!(v.save_card(&input("", "q", "a"), today).is_err());
    }

    #[test]
    fn edit_keeps_history_and_extra_props() {
        let (_d, v, today) = setup();
        let c = v.save_card(&input("Bio", "Q", "A"), today).unwrap();
        let c = v.review_card(&c.path, Rating::Good, today).unwrap();
        // Someone adds a property in Obsidian.
        let text = v.read_text(&c.path).unwrap().replacen("type: flashcard", "type: flashcard\nmood: fine", 1);
        v.write_note(&c.path, &text).unwrap();
        let edited = v
            .save_card(
                &CardInput {
                    path: Some(c.path.clone()),
                    topic: "Bio".into(),
                    front: "Q2".into(),
                    back: "A2".into(),
                    source: None,
                },
                today,
            )
            .unwrap();
        assert_eq!(edited.front, "Q2");
        assert_eq!(edited.schedule, c.schedule);
        assert_eq!(edited.id, c.id);
        assert!(v.read_text(&c.path).unwrap().contains("mood: fine"));
    }

    #[test]
    fn edit_cannot_move_outside_topic() {
        let (_d, v, today) = setup();
        let c = v.save_card(&input("Bio", "Q", "A"), today).unwrap();
        let mut i = input("Bio/Cells", "Q", "A");
        i.path = Some(c.path.clone());
        assert!(v.save_card(&i, today).is_err());
        i.topic = "Bio".into();
        i.path = Some("Bio/Bio.md".into());
        assert!(v.save_card(&i, today).is_err());
    }

    #[test]
    fn review_updates_file_and_log() {
        let (_d, v, today) = setup();
        let c = v.save_card(&input("Bio", "Q", "A"), today).unwrap();
        let r = v.review_card(&c.path, Rating::Easy, today).unwrap();
        assert_eq!(r.schedule.interval, 4);
        assert_eq!(r.schedule.due, Some(today + chrono::Days::new(4)));
        let log = fs::read_to_string(v.app_dir().join("reviews.jsonl")).unwrap();
        let p = v.review_preview(&r.path, today).unwrap();
        assert!(p.again < p.hard && p.hard <= p.good && p.good < p.easy, "{p:?}");
        assert!(log.contains("\"rating\":\"easy\""));
    }

    #[test]
    fn practice_leaves_the_schedule_alone() {
        let (_d, v, today) = setup();
        let c = v.save_card(&input("Bio", "Q", "A"), today).unwrap();
        let before = v.read_text(&c.path).unwrap();
        v.log_practice(&c.path, Rating::Again, today).unwrap();
        assert_eq!(v.read_text(&c.path).unwrap(), before);
        let log = fs::read_to_string(v.app_dir().join("reviews.jsonl")).unwrap();
        assert!(log.contains("\"practice\":true"), "{log}");
        assert!(v.log_practice("Bio/Cards/missing.md", Rating::Good, today).is_err());
    }

    #[test]
    fn queue_and_summary() {
        let (_d, v, today) = setup();
        let a = v.save_card(&input("Bio", "A", "1"), today).unwrap();
        v.save_card(&input("Bio/Cells", "B", "2"), today).unwrap();
        v.save_card(&input("Bio/Cells", "C", "3"), today).unwrap();
        v.review_card(&a.path, Rating::Again, today).unwrap();

        let s = v.deck_summary("Bio", today).unwrap();
        assert_eq!(s, DeckSummary { total: 3, new: 2, due: 1 });
        // Only the topic's own cards when not recursive.
        assert_eq!(v.list_cards("Bio", false).unwrap().len(), 1);

        let q = v.study_queue("Bio", today, 1).unwrap();
        assert_eq!(q.len(), 2);
        assert_eq!(q[0].path, a.path);
        assert!(q[1].schedule.is_new());
    }

    #[test]
    fn hand_written_card_files_are_read() {
        let (_d, v, today) = setup();
        fs::create_dir_all(v.root().join("Bio/Cards")).unwrap();
        fs::write(v.root().join("Bio/Cards/mine.md"), "Front only?\n---\nBack!\n").unwrap();
        fs::write(v.root().join("Bio/Cards/broken.md"), "---\n: [\n---\nx").unwrap();
        let cards = v.list_cards("Bio", false).unwrap();
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].front, "Front only?");
        assert_eq!(cards[0].back, "Back!");
        let r = v.review_card(&cards[0].path, Rating::Good, today).unwrap();
        assert_eq!(r.schedule.interval, 1);
        assert!(v.read_text(&r.path).unwrap().contains("id:"));
    }

    #[test]
    fn slugs() {
        assert_eq!(slug("What is 2+2?"), "what-is-2-2");
        assert_eq!(slug("???"), "card");
    }
}
