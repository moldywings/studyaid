//! The weak-areas view: which topics, cards and questions you miss most,
//! worked out from the review log (`reviews.jsonl`) and the question log
//! (`attempts.jsonl`). Recent answers count more than old ones.

use std::collections::HashMap;
use std::fs;

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::vault::Vault;

/// How quickly old answers fade: an answer this many days old counts half.
const HALF_LIFE_DAYS: f64 = 30.0;
/// Topics with fewer answers than this are listed but not ranked as weak.
pub const MIN_ANSWERS: usize = 3;
/// Most missed cards and questions listed.
const MAX_ITEMS: usize = 300;

/// The exam folder of a graded run id (`folder#graded-time`).
fn paper_of(run: &str) -> String {
    run.split("#graded-").next().unwrap_or(run).to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicStat {
    pub topic: String,
    pub answers: usize,
    pub misses: usize,
    /// Share answered right, from 0 to 1, with recent answers weighted more.
    pub accuracy: f64,
    pub last: NaiveDate,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemStat {
    pub path: String,
    /// "card", "question", "chat" (a point from an imported chat), "lesson"
    /// or "project" (a rubric line of a graded project).
    pub kind: String,
    pub topic: String,
    pub label: String,
    pub answers: usize,
    pub misses: usize,
    pub last_correct: bool,
    pub last: NaiveDate,
    /// For graded work: why it lost marks the last time it was missed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    /// The graded paper it was last missed on, when it was.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paper: Option<String>,
}

/// A graded paper you uploaded, and how you did on it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperStat {
    /// The graded paper's exam folder.
    pub exam: String,
    /// The topic it's filed under.
    pub topic: String,
    pub date: NaiveDate,
    pub problems: usize,
    pub missed: usize,
    /// Share of the marks you got, 0 to 1.
    pub score: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WeakAreas {
    pub since: NaiveDate,
    /// Weakest first; topics with too few answers to judge come last.
    pub topics: Vec<TopicStat>,
    /// The most-missed cards and questions that still exist.
    pub items: Vec<ItemStat>,
    /// Graded papers, newest first.
    pub papers: Vec<PaperStat>,
}

#[derive(Deserialize)]
struct LogLine {
    date: NaiveDate,
    #[serde(default)]
    at: Option<String>,
    path: String,
    topic: String,
    #[serde(default)]
    rating: Option<String>,
    #[serde(default)]
    correct: Option<bool>,
    #[serde(default)]
    score: Option<f64>,
    /// For a point from an imported chat: what it was about.
    #[serde(default)]
    point: Option<String>,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    exam: Option<String>,
    #[serde(default)]
    why: Option<String>,
}

struct Answer {
    date: NaiveDate,
    at: String,
    path: String,
    topic: String,
    kind: &'static str,
    right: bool,
    score: f64,
    label: Option<String>,
    /// For graded work: the paper's run id and why marks were lost.
    graded: Option<String>,
    why: Option<String>,
}

fn read_log(path: &std::path::Path, kind: &'static str, since: NaiveDate, out: &mut Vec<Answer>) {
    let Ok(text) = fs::read_to_string(path) else {
        return;
    };
    for line in text.lines() {
        let Ok(l) = serde_json::from_str::<LogLine>(line) else {
            continue;
        };
        if l.date < since {
            continue;
        }
        let right = match (kind, &l.rating, l.correct) {
            ("card", Some(r), _) => r != "again",
            (_, _, Some(c)) => c && l.score.is_none_or(|s| s >= 0.5),
            _ => continue,
        };
        out.push(Answer {
            date: l.date,
            at: l.at.unwrap_or_default(),
            path: l.path,
            topic: l.topic,
            kind,
            right,
            score: l.score.unwrap_or(if right { 1.0 } else { 0.0 }).clamp(0.0, 1.0),
            label: l.point,
            graded: l.exam.filter(|_| l.mode.as_deref() == Some("graded")),
            why: l.why.filter(|w| !w.trim().is_empty()),
        });
    }
}

fn weight(date: NaiveDate, today: NaiveDate) -> f64 {
    let age = (today - date).num_days().max(0) as f64;
    0.5f64.powf(age / HALF_LIFE_DAYS)
}

impl Vault {
    /// Topics, cards and questions ranked by how often they're missed over
    /// the last `days` days. When `topic` is given, only that topic and its
    /// subtopics are included.
    pub fn weak_areas(&self, today: NaiveDate, days: u32, topic: Option<&str>) -> WeakAreas {
        let since = today - chrono::Duration::days(days as i64);
        let mut answers = Vec::new();
        read_log(
            &self.app_dir().join("reviews.jsonl"),
            "card",
            since,
            &mut answers,
        );
        read_log(
            &self.app_dir().join("attempts.jsonl"),
            "question",
            since,
            &mut answers,
        );
        read_log(
            &self.app_dir().join(crate::chats::CHATS_LOG),
            "chat",
            since,
            &mut answers,
        );
        read_log(
            &self.app_dir().join(crate::tutor::LESSONS_LOG),
            "lesson",
            since,
            &mut answers,
        );
        read_log(
            &self.app_dir().join(crate::projects::PROJECTS_LOG),
            "project",
            since,
            &mut answers,
        );
        // History logged before a topic was moved or renamed follows it.
        let moves = self.load_moves();
        if !moves.is_empty() {
            for a in &mut answers {
                let logged = chrono::DateTime::parse_from_rfc3339(&a.at).ok();
                for m in &moves {
                    m.apply(&mut a.path, logged);
                    m.apply(&mut a.topic, logged);
                }
            }
        }
        if let Some(t) = topic.map(|t| t.trim_matches('/')).filter(|t| !t.is_empty()) {
            answers.retain(|a| a.topic == t || a.topic.starts_with(&format!("{t}/")));
        }
        answers.sort_by(|a, b| a.date.cmp(&b.date).then_with(|| a.at.cmp(&b.at)));

        struct Acc {
            answers: usize,
            misses: usize,
            weight: f64,
            right_weight: f64,
            last: NaiveDate,
            last_right: bool,
            topic: String,
            kind: &'static str,
            label: Option<String>,
            why: Option<String>,
            paper: Option<String>,
        }
        let mut topics: HashMap<String, Acc> = HashMap::new();
        let mut items: HashMap<String, Acc> = HashMap::new();
        for a in &answers {
            let w = weight(a.date, today);
            for (map, key) in [(&mut topics, a.topic.clone()), (&mut items, a.path.clone())] {
                let e = map.entry(key).or_insert(Acc {
                    answers: 0,
                    misses: 0,
                    weight: 0.0,
                    right_weight: 0.0,
                    last: a.date,
                    last_right: a.right,
                    topic: a.topic.clone(),
                    kind: a.kind,
                    label: a.label.clone(),
                    why: None,
                    paper: None,
                });
                e.answers += 1;
                e.weight += w;
                if a.right {
                    e.right_weight += w;
                } else {
                    e.misses += 1;
                    e.why = a.why.clone();
                    e.paper = a.graded.as_deref().map(paper_of);
                }
                e.last = a.date;
                e.last_right = a.right;
            }
        }

        let accuracy = |a: &Acc| {
            if a.weight > 0.0 {
                a.right_weight / a.weight
            } else {
                1.0
            }
        };
        let mut topic_stats: Vec<TopicStat> = topics
            .into_iter()
            .filter(|(t, _)| self.abs(t).is_ok_and(|p| p.is_dir()))
            .map(|(t, a)| TopicStat {
                topic: t,
                answers: a.answers,
                misses: a.misses,
                accuracy: accuracy(&a),
                last: a.last,
            })
            .collect();
        topic_stats.sort_by(|a, b| {
            let enough = |s: &TopicStat| s.answers >= MIN_ANSWERS;
            enough(b)
                .cmp(&enough(a))
                .then(a.accuracy.total_cmp(&b.accuracy))
                .then(b.misses.cmp(&a.misses))
                .then_with(|| a.topic.cmp(&b.topic))
        });

        let mut item_stats: Vec<(f64, ItemStat)> = items
            .into_iter()
            .filter(|(_, a)| a.misses > 0)
            .filter_map(|(path, a)| {
                let label = match a.kind {
                    "card" => self.read_card(&path).ok().map(|c| c.front)?,
                    "project" => {
                        // The project must still exist.
                        let folder = path.rsplit_once('#').map_or(path.as_str(), |(f, _)| f);
                        self.abs(folder).ok().filter(|p| p.is_dir())?;
                        a.label.clone().unwrap_or_default()
                    }
                    "chat" | "lesson" => {
                        // The chat's note must still exist.
                        let note = crate::chats::note_of(&path);
                        self.abs(note).ok().filter(|p| p.is_file())?;
                        a.label.clone().unwrap_or_default()
                    }
                    _ => self.read_question(&path).ok().map(|q| q.label())?,
                };
                let label: String = label
                    .lines()
                    .next()
                    .unwrap_or("")
                    .chars()
                    .take(140)
                    .collect();
                let wrong_weight = a.weight - a.right_weight;
                Some((
                    wrong_weight + if a.last_right { 0.0 } else { 1.0 },
                    ItemStat {
                        path,
                        kind: a.kind.to_string(),
                        topic: a.topic.clone(),
                        label,
                        answers: a.answers,
                        misses: a.misses,
                        last_correct: a.last_right,
                        last: a.last,
                        why: a.why.clone(),
                        paper: a.paper.clone(),
                    },
                ))
            })
            .collect();
        item_stats.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.path.cmp(&b.1.path)));

        // Graded papers: each upload's marks are logged as one run.
        let mut runs: Vec<(String, PaperStat)> = Vec::new();
        for a in &answers {
            let Some(run) = &a.graded else { continue };
            let exam = paper_of(run);
            if !self.abs(&exam).is_ok_and(|p| p.is_dir()) {
                continue;
            }
            let i = match runs.iter().position(|(r, _)| r == run) {
                Some(i) => i,
                None => {
                    let topic = crate::exams::exam_owner(&exam).unwrap_or_default().to_string();
                    runs.push((
                        run.clone(),
                        PaperStat {
                            exam: exam.clone(),
                            topic,
                            date: a.date,
                            problems: 0,
                            missed: 0,
                            score: 0.0,
                        },
                    ));
                    runs.len() - 1
                }
            };
            let p = &mut runs[i].1;
            p.problems += 1;
            p.score += a.score;
            if !a.right {
                p.missed += 1;
            }
        }
        let mut papers: Vec<PaperStat> = runs
            .into_iter()
            .map(|(_, mut p)| {
                p.score /= p.problems.max(1) as f64;
                p
            })
            .collect();
        papers.sort_by(|a, b| b.date.cmp(&a.date).then_with(|| a.exam.cmp(&b.exam)));
        WeakAreas {
            since,
            topics: topic_stats,
            items: item_stats.into_iter().take(MAX_ITEMS).map(|(_, s)| s).collect(),
            papers,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cards::CardInput;
    use crate::questions::{Attempt, QuestionInput, QuestionKind};
    use crate::srs::Rating;

    #[test]
    fn ranks_topics_and_items_by_misses() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::create(dir.path()).unwrap();
        v.create_topic("", "Bio").unwrap();
        v.create_topic("Bio", "Cells").unwrap();
        v.create_topic("", "Math").unwrap();
        let today = NaiveDate::from_ymd_opt(2026, 12, 1).unwrap();
        let card = v
            .save_card(
                &CardInput {
                    path: None,
                    topic: "Bio/Cells".into(),
                    front: "Powerhouse?".into(),
                    back: "Mitochondria".into(),
                    source: None,
                },
                today,
            )
            .unwrap();
        let q = v
            .save_question(
                &QuestionInput {
                    path: None,
                    topic: "Math".into(),
                    kind: QuestionKind::TrueFalse,
                    prompt: "2 + 2 = 5".into(),
                    choices: vec![],
                    answer: "false".into(),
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
        // Cells: 3 misses out of 4. Math: 1 miss out of 4.
        v.log_practice(&card.path, Rating::Again, today).unwrap();
        v.log_practice(&card.path, Rating::Again, today).unwrap();
        v.log_practice(&card.path, Rating::Good, today).unwrap();
        v.log_practice(&card.path, Rating::Again, today).unwrap();
        for correct in [true, false, true, true] {
            let a = Attempt {
                path: q.path.clone(),
                correct,
                score: None,
                mode: "quiz".into(),
                exam: None,
                why: None,
                my_answer: None,
                quiz: None,
            };
            v.log_attempt(&a, today).unwrap();
        }
        let w = v.weak_areas(today, 90, None);
        assert_eq!(w.topics.len(), 2);
        assert_eq!(w.topics[0].topic, "Bio/Cells");
        assert_eq!(w.topics[0].misses, 3);
        assert!((w.topics[0].accuracy - 0.25).abs() < 1e-9);
        assert_eq!(w.topics[1].topic, "Math");
        assert_eq!(w.items[0].label, "Powerhouse?");
        assert_eq!(w.items[0].kind, "card");
        assert!(!w.items[0].last_correct);
        assert_eq!(w.items[1].label, "2 + 2 = 5");

        // Only one subject.
        let w = v.weak_areas(today, 90, Some("Bio"));
        assert_eq!(w.topics.len(), 1);
        assert_eq!(w.items.len(), 1);

        // History follows a topic when it moves or is renamed.
        v.move_entry("Bio/Cells", "Math", None).unwrap();
        v.rename("Math/Cells", "Cell Biology").unwrap();
        let w = v.weak_areas(today, 90, None);
        assert_eq!(w.topics[0].topic, "Math/Cell Biology");
        assert_eq!(w.topics[0].misses, 3);
        let card_name = crate::paths::file_name(&card.path);
        assert_eq!(w.items[0].path, format!("Math/Cell Biology/Cards/{card_name}"));
        let card = crate::cards::Card { path: w.items[0].path.clone(), ..card };

        // Answers older than the window are left out, and deleted items
        // drop off the list.
        let later = today + chrono::Duration::days(100);
        assert!(v.weak_areas(later, 90, None).topics.is_empty());
        v.trash(&card.path).unwrap();
        let w = v.weak_areas(today, 90, None);
        assert_eq!(w.items.len(), 1);
        assert_eq!(w.items[0].kind, "question");
    }

    #[test]
    fn recent_answers_count_more() {
        assert!(
            (weight(
                NaiveDate::from_ymd_opt(2026, 11, 1).unwrap(),
                NaiveDate::from_ymd_opt(2026, 12, 1).unwrap()
            ) - 0.5)
                .abs()
                < 1e-9
        );
    }

    #[test]
    fn graded_papers_and_reasons() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::create(dir.path()).unwrap();
        v.create_topic("", "Math").unwrap();
        v.create_topic("Math", "Calc").unwrap();
        let today = NaiveDate::from_ymd_opt(2026, 12, 1).unwrap();
        let key = v
            .create_exam("Math/Calc", "Exam 2", crate::exams::ExamGroup::Past, today)
            .unwrap();
        let paper = v
            .create_exam("Math/Calc", "Exam 2 graded", crate::exams::ExamGroup::Mine, today)
            .unwrap();
        let paper = v.set_exam_key_exam(&paper.path, Some(&key.path)).unwrap();
        assert_eq!(paper.key_exam.as_deref(), Some(key.path.as_str()));
        assert!(v.set_exam_key_exam(&paper.path, Some(&paper.path)).is_err());
        let q = |prompt: &str| {
            v.save_question(
                &QuestionInput {
                    path: None,
                    topic: key.path.clone(),
                    kind: QuestionKind::ShortAnswer,
                    prompt: prompt.into(),
                    choices: vec![],
                    answer: "a".into(),
                    explanation: String::new(),
                    variables: vec![],
                    conditions: vec![],
                    decimals: None,
                    unit: None,
                    source: None,
                    covers: Some("Math/Calc".into()),
                    number: None,
                    language: None,
                },
                today,
            )
            .unwrap()
        };
        let (q1, q2) = (q("Differentiate"), q("Integrate"));
        let run = format!("{}#graded-2026-12-01T10:00:00Z", paper.path);
        for (qq, score, why) in [(&q1, 1.0, None), (&q2, 0.25, Some("Forgot the + C."))] {
            v.log_attempt(
                &Attempt {
                    path: qq.path.clone(),
                    correct: score >= 1.0,
                    score: Some(score),
                    mode: "graded".into(),
                    exam: Some(run.clone()),
                    why: why.map(String::from),
                    my_answer: Some("x^2".into()),
                    quiz: None,
                },
                today,
            )
            .unwrap();
        }
        let log = std::fs::read_to_string(v.app_dir().join("attempts.jsonl")).unwrap();
        assert!(log.contains("\"why\":\"Forgot the + C.\"") && log.contains("\"myAnswer\":\"x^2\""));
        let w = v.weak_areas(today, 90, None);
        assert_eq!(w.papers.len(), 1);
        let p = &w.papers[0];
        assert_eq!((p.exam.as_str(), p.topic.as_str(), p.problems, p.missed), (paper.path.as_str(), "Math/Calc", 2, 1));
        assert!((p.score - 0.625).abs() < 1e-9);
        let missed = w.items.iter().find(|i| i.path == q2.path).unwrap();
        assert_eq!(missed.why.as_deref(), Some("Forgot the + C."));
        assert_eq!(missed.paper.as_deref(), Some(paper.path.as_str()));
        assert_eq!(missed.topic, "Math/Calc");
    }
}
