//! Spaced review with the tutor: when each idea you were taught should come
//! back, what a review session covers and in what order.
//!
//! Ideas (the propositions in `knowledge.json`) follow the same schedule as
//! flashcards ([`crate::srs`]). An idea's schedule isn't stored: every review
//! is a line in `.studyaid/idea-reviews.jsonl`, and the schedule is worked
//! out from those lines, so taking a review back is removing its line.
//! Flashcards reviewed with the tutor keep their schedule in their own file,
//! as always.
//!
//! A session has a fixed size. When more is due than fits, it takes turns
//! between the lessons the material came from, so a backlog makes sessions
//! more varied and not longer. Topics that others need come first.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs;
use std::io::Write;
use std::sync::{Mutex, MutexGuard};

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::cards::ReviewPreview;
use crate::error::IoContext;
use crate::links::{within, Prereqs};
use crate::srs::{Rating, Schedule};
use crate::vault::write_atomic;
use crate::{Result, Vault};

pub const IDEA_LOG: &str = "idea-reviews.jsonl";
/// The most a session can cover.
pub const MAX_SESSION: usize = 40;

/// Several lessons can be open at once, and taking a review back rewrites
/// the log.
static LOG: Mutex<()> = Mutex::new(());

fn locked() -> MutexGuard<'static, ()> {
    LOG.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ItemKind {
    Idea,
    Card,
}

/// Something a review session goes over.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewItem {
    /// An idea's id, or "k-" and the start of a card's.
    pub id: String,
    pub kind: ItemKind,
    pub topic: String,
    /// The idea, or the card's front.
    pub text: String,
    /// A card's back.
    #[serde(default)]
    pub answer: String,
    /// A card's file.
    #[serde(default)]
    pub path: String,
    /// The lesson, note or topic it came from.
    #[serde(default)]
    pub from: String,
    /// `None` for an idea read from notes and never reviewed.
    #[serde(default)]
    pub due: Option<NaiveDate>,
    /// Items in the same session to review before this one: they're from
    /// topics this one's topic needs.
    #[serde(default)]
    pub after: Vec<String>,
}

/// An item a problem tested, and how its schedule changed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reviewed {
    pub id: String,
    pub kind: ItemKind,
    pub topic: String,
    pub text: String,
    #[serde(default)]
    pub path: String,
    /// The rest is filled in when the problem is concluded.
    #[serde(default)]
    pub before: Option<Schedule>,
    #[serde(default)]
    pub rating: Option<Rating>,
    #[serde(default)]
    pub date: Option<NaiveDate>,
    /// Days until it comes back.
    #[serde(default)]
    pub days: Option<i64>,
    /// It wasn't due yet, so a right answer leaves its schedule alone.
    #[serde(default)]
    pub early: bool,
    /// Days until it would come back for each rating.
    #[serde(default)]
    pub options: Option<ReviewPreview>,
}

impl Reviewed {
    pub fn of(i: &ReviewItem) -> Reviewed {
        Reviewed {
            id: i.id.clone(),
            kind: i.kind,
            topic: i.topic.clone(),
            text: i.text.clone(),
            path: i.path.clone(),
            before: None,
            rating: None,
            date: None,
            days: None,
            early: false,
            options: None,
        }
    }
}

/// What's waiting in one topic (not counting its subtopics).
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicReview {
    pub topic: String,
    /// Ideas due now.
    pub due: usize,
    /// Ideas never reviewed.
    pub fresh: usize,
    /// Flashcards due now.
    pub cards: usize,
    /// When the next idea that isn't due yet comes back.
    pub next: Option<NaiveDate>,
}

/// The session a choice of topics gives.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewPlan {
    /// In the order they're reviewed.
    pub items: Vec<ReviewItem>,
    /// Everything due in the chosen topics, in the session or not.
    pub due: usize,
    pub fresh: usize,
    /// How many lessons, notes or topics the session draws on.
    pub sources: usize,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReviewChoice {
    /// The topics to draw on, each without its subtopics.
    pub topics: Vec<String>,
    /// Items left out.
    pub exclude: Vec<String>,
    pub size: usize,
    /// Go over due flashcards too.
    pub cards: bool,
}

#[derive(Serialize, Deserialize)]
struct Line {
    at: String,
    date: NaiveDate,
    idea: String,
    rating: Rating,
    lesson: String,
    problem: String,
}

/// The schedule after an answer. Getting something right before it's due
/// says little about how long it will stay, so that changes nothing;
/// forgetting it does.
pub fn after(before: &Schedule, rating: Rating, today: NaiveDate) -> Schedule {
    if is_early(before, today) && rating != Rating::Again {
        before.clone()
    } else {
        before.review(rating, today)
    }
}

fn is_early(s: &Schedule, today: NaiveDate) -> bool {
    !s.is_new() && !s.is_due(today)
}

fn days_left(s: &Schedule, today: NaiveDate) -> i64 {
    s.due.map_or(0, |d| (d - today).num_days().max(0))
}

/// The rating an answer earns: solved without help is Good, solved with
/// hints or on a later try (or partly) is Hard, and a miss is Again.
pub fn rating_for(verdict: &str, helped: bool) -> Rating {
    match verdict {
        "solved" if !helped => Rating::Good,
        "solved" | "partly" => Rating::Hard,
        _ => Rating::Again,
    }
}

/// Whether two schedules are the same (a card's file rounds the ease).
fn same(a: &Schedule, b: &Schedule) -> bool {
    (a.due, a.interval, a.reps, a.lapses, a.last_reviewed)
        == (b.due, b.interval, b.reps, b.lapses, b.last_reviewed)
}

fn card_id(id: &str) -> String {
    format!("k-{}", id.chars().take(13).collect::<String>())
}

/// Everything a topic needs first: its own prerequisites and those of the
/// topics it's in, then all that those need.
fn needs(p: &Prereqs, topic: &str) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let mut queue: VecDeque<String> = p.own_and_inherited(topic).into();
    while let Some(t) = queue.pop_front() {
        if within(&t, topic) || within(topic, &t) || !out.insert(t.clone()) {
            continue;
        }
        queue.extend(p.effective(&t));
    }
    out
}

/// For each topic, those of `topics` that come before it.
fn come_first(p: &Prereqs, topics: &BTreeSet<String>) -> BTreeMap<String, BTreeSet<String>> {
    let all: BTreeMap<&String, BTreeSet<String>> = topics.iter().map(|t| (t, needs(p, t))).collect();
    let needed = |by: &String, t: &String| all[by].iter().any(|n| within(t, n));
    topics
        .iter()
        .map(|t| {
            let first = topics
                .iter()
                // Topics that need each other (through subtopics) have no order.
                .filter(|o| *o != t && needed(t, o) && !needed(o, t))
                .cloned()
                .collect();
            (t.clone(), first)
        })
        .collect()
}

/// How many steps of prerequisites are under each topic: a topic's level is
/// always above those of the topics it needs.
fn levels(first: &BTreeMap<String, BTreeSet<String>>) -> HashMap<String, usize> {
    let mut out: HashMap<String, usize> = HashMap::new();
    let mut level = 0;
    while out.len() < first.len() {
        let mut free: Vec<String> = first
            .iter()
            .filter(|(t, need)| !out.contains_key(*t) && need.iter().all(|n| out.contains_key(n)))
            .map(|(t, _)| t.clone())
            .collect();
        if free.is_empty() {
            // A loop in hand-edited notes: carry on from any topic in it.
            free.extend(first.keys().find(|t| !out.contains_key(*t)).cloned());
        }
        for t in free {
            out.insert(t, level);
        }
        level += 1;
    }
    out
}

/// Puts items whose topics others need first, and says which come before
/// which. Items on the same level keep their order.
fn in_order(p: &Prereqs, mut items: Vec<ReviewItem>) -> Vec<ReviewItem> {
    let topics: BTreeSet<String> = items.iter().map(|i| i.topic.clone()).collect();
    let first = come_first(p, &topics);
    let level = levels(&first);
    items.sort_by_key(|i| level[&i.topic]);
    for n in 0..items.len() {
        let need = &first[&items[n].topic];
        let before = items[..n]
            .iter()
            .filter(|i| need.contains(&i.topic))
            .map(|i| i.id.clone())
            .collect();
        items[n].after = before;
    }
    items
}

/// Takes turns between where the items came from, until there are `size`.
fn take_turns(items: Vec<ReviewItem>, size: usize) -> Vec<ReviewItem> {
    let mut groups: Vec<(String, VecDeque<ReviewItem>)> = Vec::new();
    for i in items {
        match groups.iter_mut().find(|g| g.0 == i.from) {
            Some(g) => g.1.push_back(i),
            None => groups.push((i.from.clone(), VecDeque::from([i]))),
        }
    }
    let mut out = Vec::new();
    while out.len() < size {
        let before = out.len();
        for g in &mut groups {
            if out.len() < size {
                out.extend(g.1.pop_front());
            }
        }
        if out.len() == before {
            break;
        }
    }
    out
}

impl Vault {
    fn idea_log(&self) -> std::path::PathBuf {
        self.app_dir().join(IDEA_LOG)
    }

    /// When each reviewed idea is due, from its reviews.
    pub fn idea_schedules(&self) -> HashMap<String, Schedule> {
        let text = fs::read_to_string(self.idea_log()).unwrap_or_default();
        let mut lines: Vec<Line> = text
            .lines()
            .filter_map(|l| serde_json::from_str(l).ok())
            .collect();
        lines.sort_by_key(|l| l.date);
        let mut out: HashMap<String, Schedule> = HashMap::new();
        for l in lines {
            let s = out.entry(l.idea).or_default();
            *s = after(s, l.rating, l.date);
        }
        out
    }

    /// Every idea, and every flashcard due when `cards` is set.
    fn review_pool(&self, cards: bool, today: NaiveDate) -> Vec<ReviewItem> {
        let schedules = self.idea_schedules();
        let mut out: Vec<ReviewItem> = self
            .knowledge()
            .propositions
            .into_iter()
            .map(|p| ReviewItem {
                // Something a lesson taught is first due the day after; ideas
                // read out of notes wait until you choose to go over them.
                due: schedules.get(&p.id).and_then(|s| s.due).or_else(|| {
                    p.sources
                        .iter()
                        .any(|s| s.kind == "lesson")
                        .then(|| p.created.date_naive() + chrono::Days::new(1))
                }),
                from: p.sources.first().map(|s| s.path.clone()).unwrap_or_default(),
                id: p.id,
                kind: ItemKind::Idea,
                topic: p.topic,
                text: p.text,
                answer: String::new(),
                path: String::new(),
                after: Vec::new(),
            })
            .collect();
        if cards {
            out.extend(
                self.list_cards("", true)
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|c| c.schedule.is_due(today))
                    .map(|c| ReviewItem {
                        id: card_id(&c.id),
                        kind: ItemKind::Card,
                        from: format!("{}/Cards", c.topic),
                        topic: c.topic,
                        text: c.front,
                        answer: c.back,
                        path: c.path,
                        due: c.schedule.due,
                        after: Vec::new(),
                    }),
            );
        }
        out
    }

    /// What's waiting to be reviewed in each topic that has anything.
    pub fn review_overview(&self, today: NaiveDate) -> Vec<TopicReview> {
        let mut out: BTreeMap<String, TopicReview> = BTreeMap::new();
        for i in self.review_pool(true, today) {
            let t = out.entry(i.topic.clone()).or_insert_with(|| TopicReview {
                topic: i.topic.clone(),
                ..Default::default()
            });
            match (i.kind, i.due) {
                (ItemKind::Card, _) => t.cards += 1,
                (_, None) => t.fresh += 1,
                (_, Some(d)) if d <= today => t.due += 1,
                (_, Some(d)) => t.next = Some(t.next.map_or(d, |n| n.min(d))),
            }
        }
        out.into_values().collect()
    }

    /// The session a choice gives: what's due (longest overdue first), then
    /// ideas never reviewed while there's room.
    pub fn review_plan(&self, c: &ReviewChoice, today: NaiveDate) -> Result<ReviewPlan> {
        let topics: HashSet<&String> = c.topics.iter().collect();
        let exclude: HashSet<&String> = c.exclude.iter().collect();
        let mut pool = self.review_pool(c.cards, today);
        pool.retain(|i| topics.contains(&i.topic) && !exclude.contains(&i.id));
        let (mut due, mut fresh) = (Vec::new(), Vec::new());
        for i in pool {
            match i.due {
                None => fresh.push(i),
                Some(d) if d <= today => due.push(i),
                Some(_) => {}
            }
        }
        due.sort_by_key(|i| i.due);
        let size = c.size.clamp(1, MAX_SESSION);
        let counts = (due.len(), fresh.len());
        // Each turn starts with the topics others need, so when there isn't
        // room for everything the basics get in first.
        let prereqs = self.prereqs(&self.topics()?);
        let mut items = take_turns(in_order(&prereqs, due), size);
        let room = size - items.len();
        items.extend(take_turns(in_order(&prereqs, fresh), room));
        let sources = items.iter().map(|i| &i.from).collect::<HashSet<_>>().len();
        Ok(ReviewPlan {
            items: in_order(&prereqs, items),
            due: counts.0,
            fresh: counts.1,
            sources,
        })
    }

    /// The items with these ids, in the order to review them.
    pub fn review_items(&self, ids: &[String], today: NaiveDate) -> Result<Vec<ReviewItem>> {
        let mut pool: HashMap<String, ReviewItem> = self
            .review_pool(true, today)
            .into_iter()
            .map(|i| (i.id.clone(), i))
            .collect();
        let items = ids
            .iter()
            .filter_map(|id| pool.remove(id))
            .take(MAX_SESSION)
            .collect();
        Ok(in_order(&self.prereqs(&self.topics()?), items))
    }

    fn schedule_now(&self, r: &Reviewed) -> Result<Schedule> {
        Ok(match r.kind {
            ItemKind::Card => self.read_card(&r.path)?.schedule,
            ItemKind::Idea => self.idea_schedules().remove(&r.id).unwrap_or_default(),
        })
    }

    /// Records a review of an item in problem `problem` of a lesson.
    pub fn record_review(
        &self,
        r: &mut Reviewed,
        rating: Rating,
        lesson: &str,
        problem: &str,
        today: NaiveDate,
    ) -> Result<()> {
        let _guard = locked();
        let before = self.schedule_now(r)?;
        let next = after(&before, rating, today);
        let early = is_early(&before, today);
        match r.kind {
            ItemKind::Card if early && rating != Rating::Again => {}
            ItemKind::Card => {
                self.review_card_as(&r.path, rating, &next, today, &format!("{lesson}#{problem}"))?
            }
            ItemKind::Idea => {
                let line = Line {
                    at: chrono::Local::now().to_rfc3339(),
                    date: today,
                    idea: r.id.clone(),
                    rating,
                    lesson: lesson.into(),
                    problem: problem.into(),
                };
                let log = self.idea_log();
                let mut f = fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&log)
                    .at(&log)?;
                writeln!(f, "{}", serde_json::to_string(&line).unwrap_or_default()).at(&log)?;
            }
        }
        let gap = |x| days_left(&after(&before, x, today), today) as u32;
        r.options = Some(ReviewPreview {
            again: gap(Rating::Again),
            hard: gap(Rating::Hard),
            good: gap(Rating::Good),
            easy: gap(Rating::Easy),
        });
        r.days = Some(days_left(&next, today));
        r.early = early;
        r.rating = Some(rating);
        r.date = Some(today);
        r.before = Some(before);
        Ok(())
    }

    /// Takes a recorded review back. Returns false (and changes nothing) if
    /// the item has been reviewed again since.
    pub fn undo_review(&self, r: &mut Reviewed, lesson: &str, problem: &str) -> Result<bool> {
        let (Some(before), Some(rating), Some(date)) = (r.before.clone(), r.rating, r.date) else {
            return Ok(true);
        };
        let _guard = locked();
        let expected = after(&before, rating, date);
        if !same(&self.schedule_now(r)?, &expected) {
            return Ok(false);
        }
        match r.kind {
            ItemKind::Card if r.early && rating != Rating::Again => {}
            ItemKind::Card => {
                self.undo_card_review(&r.path, &before, &format!("{lesson}#{problem}"))?
            }
            ItemKind::Idea => {
                let log = self.idea_log();
                let text = fs::read_to_string(&log).unwrap_or_default();
                let kept: String = text
                    .lines()
                    .filter(|l| {
                        serde_json::from_str::<Line>(l).map_or(true, |x| {
                            x.idea != r.id || x.lesson != lesson || x.problem != problem
                        })
                    })
                    .map(|l| format!("{l}\n"))
                    .collect();
                write_atomic(&log, kept.as_bytes())?;
            }
        }
        r.before = None;
        r.rating = None;
        r.date = None;
        r.days = None;
        r.options = None;
        r.early = false;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cards::CardInput;
    use crate::knowledge::{Extracted, Found, Source};

    fn day(n: u64) -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, 12, 1).unwrap() + chrono::Days::new(n)
    }

    fn vault() -> (tempfile::TempDir, Vault) {
        let tmp = tempfile::tempdir().unwrap();
        let v = Vault::create(tmp.path()).unwrap();
        for (p, t) in [
            ("", "Physics"),
            ("Physics", "Motion"),
            ("", "Math"),
            ("Math", "Calculus"),
            ("", "Art"),
        ] {
            v.create_topic(p, t).unwrap();
        }
        v.set_prerequisites("Physics", &["Math".into()]).unwrap();
        (tmp, v)
    }

    /// Adds `n` ideas from a lesson; returns their ids.
    fn teach(v: &Vault, topic: &str, lesson: &str, n: usize) -> Vec<String> {
        let had = v.knowledge().propositions.len();
        let words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
        let found = Extracted {
            propositions: (0..n)
                .map(|i| Found {
                    text: format!("{} {lesson} {topic}", words[i]),
                    quote: String::new(),
                    same_as: String::new(),
                })
                .collect(),
            chains: vec![],
        };
        let source = Source {
            path: format!("{topic}/Lessons/{lesson}.md"),
            kind: "note".into(),
            quote: String::new(),
        };
        v.add_knowledge(topic, found, &source).unwrap();
        v.knowledge().propositions[had..].iter().map(|p| p.id.clone()).collect()
    }

    fn review(v: &Vault, id: &str, rating: Rating, today: NaiveDate) -> Reviewed {
        let item = v.review_items(&[id.to_string()], today).unwrap().remove(0);
        let mut r = Reviewed::of(&item);
        v.record_review(&mut r, rating, "L", "p1", today).unwrap();
        r
    }

    fn all(v: &Vault, size: usize) -> ReviewChoice {
        ReviewChoice {
            topics: v.topics().unwrap().paths,
            exclude: vec![],
            size,
            cards: true,
        }
    }

    #[test]
    fn ideas_come_back_after_longer_gaps() {
        let (_t, v) = vault();
        let id = teach(&v, "Physics/Motion", "one", 1).remove(0);
        assert_eq!(v.review_overview(day(0))[0].fresh, 1);
        assert_eq!(review(&v, &id, Rating::Good, day(0)).days, Some(1));
        // Right again before it's due: nothing changes.
        let r = review(&v, &id, Rating::Good, day(0));
        assert!(r.early && r.days == Some(1));
        assert_eq!(v.review_plan(&all(&v, 10), day(0)).unwrap().items.len(), 0);
        assert_eq!(v.review_plan(&all(&v, 10), day(1)).unwrap().due, 1);
        assert_eq!(review(&v, &id, Rating::Good, day(1)).days, Some(3));
        assert_eq!(review(&v, &id, Rating::Good, day(4)).days, Some(8));
        // Forgetting it early does count, and it's due again at once.
        assert_eq!(review(&v, &id, Rating::Again, day(5)).days, Some(0));
        let o = v.review_overview(day(5));
        assert_eq!((o[0].topic.as_str(), o[0].due, o[0].fresh), ("Physics/Motion", 1, 0));
    }

    #[test]
    fn a_backlog_makes_sessions_varied_not_longer() {
        let (_t, v) = vault();
        for (n, lesson) in ["one", "two", "three"].iter().enumerate() {
            for id in teach(&v, "Art", lesson, 6) {
                review(&v, &id, Rating::Good, day(n as u64));
            }
        }
        // Only one lesson is due: the session is just that.
        let p = v.review_plan(&all(&v, 6), day(1)).unwrap();
        assert_eq!((p.items.len(), p.due, p.sources), (6, 6, 1));
        // A week later all three are, and the session is no longer.
        let p = v.review_plan(&all(&v, 6), day(9)).unwrap();
        assert_eq!((p.items.len(), p.due, p.sources), (6, 18, 3));
        // New ideas wait while there's a backlog.
        teach(&v, "Art", "four", 3);
        let p = v.review_plan(&all(&v, 6), day(9)).unwrap();
        assert!(p.items.iter().all(|i| i.due.is_some()));
        assert_eq!(p.fresh, 3);
    }

    #[test]
    fn prerequisites_come_first_and_material_can_be_left_out() {
        let (_t, v) = vault();
        let motion = teach(&v, "Physics/Motion", "m", 2);
        let calc = teach(&v, "Math/Calculus", "c", 2);
        let art = teach(&v, "Art", "a", 1);
        for id in &motion {
            review(&v, id, Rating::Good, day(0));
        }
        for id in &calc {
            review(&v, id, Rating::Good, day(3));
        }
        review(&v, &art[0], Rating::Good, day(4));
        // Motion has been due for longer, but Physics needs Math.
        let p = v.review_plan(&all(&v, 10), day(9)).unwrap();
        let at = |id: &String| p.items.iter().position(|i| &i.id == id).unwrap();
        assert!(calc.iter().all(|c| motion.iter().all(|m| at(c) < at(m))));
        assert_eq!(p.items[at(&motion[0])].after.len(), 2);
        assert!(p.items[at(&art[0])].after.is_empty());

        // With room for only one, it's a prerequisite.
        let p = v.review_plan(&all(&v, 1), day(9)).unwrap();
        assert_eq!(p.items[0].topic, "Math/Calculus");

        let mut c = all(&v, 10);
        c.topics.retain(|t| t != "Art");
        c.exclude = vec![calc[0].clone()];
        let ids: Vec<String> = v.review_plan(&c, day(9)).unwrap().items.into_iter().map(|i| i.id).collect();
        assert_eq!(ids.len(), 3);
        assert!(!ids.contains(&calc[0]) && !ids.contains(&art[0]));
    }

    #[test]
    fn what_a_lesson_taught_is_due_the_next_day() {
        let (_t, v) = vault();
        let id = teach(&v, "Art", "a", 1).remove(0);
        let mut k = v.knowledge();
        k.propositions[0].sources[0].kind = "lesson".into();
        k.propositions[0].created = "2026-12-01T20:00:00-06:00".parse().unwrap();
        v.save_knowledge(&k).unwrap();
        assert_eq!((v.review_overview(day(0))[0].due, v.review_overview(day(0))[0].next), (0, Some(day(1))));
        assert_eq!(v.review_overview(day(1))[0].due, 1);
        assert_eq!(review(&v, &id, Rating::Good, day(1)).days, Some(1));
    }

    #[test]
    fn loops_in_prerequisites_still_give_an_order() {
        let first = BTreeMap::from([
            ("A".to_string(), BTreeSet::from(["B".to_string()])),
            ("B".to_string(), BTreeSet::from(["C".to_string()])),
            ("C".to_string(), BTreeSet::from(["A".to_string()])),
        ]);
        assert_eq!(levels(&first).len(), 3);
    }

    #[test]
    fn reviews_can_be_taken_back() {
        let (_t, v) = vault();
        let id = teach(&v, "Art", "a", 1).remove(0);
        let mut r = review(&v, &id, Rating::Good, day(0));
        assert!(v.undo_review(&mut r, "L", "p1").unwrap());
        assert!(v.idea_schedules().is_empty());

        // A due flashcard, reviewed with the tutor.
        let input = CardInput {
            path: None,
            topic: "Art".into(),
            front: "Who painted it?".into(),
            back: "Vermeer".into(),
            source: None,
        };
        let c = v.save_card(&input, day(0)).unwrap();
        v.review_card(&c.path, Rating::Good, day(0)).unwrap();
        let before = v.read_card(&c.path).unwrap().schedule;
        let log = || fs::read_to_string(v.app_dir().join("reviews.jsonl")).unwrap();
        let had = log();
        let id = v
            .review_plan(&all(&v, 5), day(2))
            .unwrap()
            .items
            .into_iter()
            .find(|i| i.kind == ItemKind::Card)
            .unwrap()
            .id;
        let mut r = review(&v, &id, Rating::Hard, day(2));
        assert_eq!(v.read_card(&c.path).unwrap().schedule.last_reviewed, Some(day(2)));
        assert!(log().len() > had.len());
        assert!(v.undo_review(&mut r, "L", "p1").unwrap());
        assert_eq!(v.read_card(&c.path).unwrap().schedule, before);
        assert_eq!(log(), had);

        // Studied since: left as it is.
        let mut r = review(&v, &id, Rating::Again, day(2));
        v.review_card(&c.path, Rating::Easy, day(2)).unwrap();
        assert!(!v.undo_review(&mut r, "L", "p1").unwrap());
    }
}
