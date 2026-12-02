//! Study stats and streaks: time studied, cards reviewed, questions
//! answered and accuracy, day by day.
//!
//! Answers come from the review and attempt logs. Time comes from
//! `.studyaid/study-time.json`, where the app adds a minute for every
//! minute you're active in it.

use std::collections::BTreeMap;
use std::fs;

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::error::IoContext;
use crate::vault::write_atomic;
use crate::{Result, Vault};

const TIME_FILE: &str = "study-time.json";
/// A day with this many minutes counts toward a streak even without answers.
const STREAK_MINUTES: u32 = 5;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Minutes {
    /// Reading and writing notes.
    #[serde(default)]
    pub notes: u32,
    /// Flashcards, quizzes and exams.
    #[serde(default)]
    pub practice: u32,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DayStats {
    pub date: NaiveDate,
    pub minutes: Minutes,
    /// Flashcard reviews, practice runs included.
    pub cards: u32,
    /// Flashcards answered Again.
    pub cards_missed: u32,
    pub questions: u32,
    pub questions_right: u32,
}

impl DayStats {
    fn answers(&self) -> u32 {
        self.cards + self.questions
    }
    fn studied(&self) -> bool {
        self.answers() > 0 || self.minutes.notes + self.minutes.practice >= STREAK_MINUTES
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubjectStats {
    pub subject: String,
    pub answers: u32,
    pub right: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StudyStats {
    /// Every day in the range, oldest first, ending today.
    pub days: Vec<DayStats>,
    /// Days in a row with some study, up to today (or yesterday, while
    /// today is still open).
    pub streak: u32,
    pub best_streak: u32,
    pub studied_today: bool,
    /// Answers in the range, by subject (top-level folder), most first.
    pub subjects: Vec<SubjectStats>,
}

#[derive(Deserialize)]
struct LogLine {
    date: NaiveDate,
    #[serde(default)]
    at: Option<String>,
    #[serde(default)]
    topic: String,
    #[serde(default)]
    rating: Option<String>,
    #[serde(default)]
    correct: Option<bool>,
    #[serde(default)]
    score: Option<f64>,
}

impl Vault {
    fn load_time(&self) -> BTreeMap<NaiveDate, Minutes> {
        fs::read(self.app_dir().join(TIME_FILE))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    /// Adds active minutes to a day. `kind` is "notes" or "practice".
    pub fn add_study_minutes(&self, day: NaiveDate, kind: &str, minutes: u32) -> Result<()> {
        let mut all = self.load_time();
        let m = all.entry(day).or_default();
        // At most a day's worth, whatever a caller sends.
        let add = minutes.min(24 * 60);
        match kind {
            "practice" => m.practice = (m.practice + add).min(24 * 60),
            _ => m.notes = (m.notes + add).min(24 * 60),
        }
        let dir = self.app_dir();
        fs::create_dir_all(&dir).at(&dir)?;
        write_atomic(
            &dir.join(TIME_FILE),
            &serde_json::to_vec(&all).unwrap_or_default(),
        )
    }

    /// Stats for the `days` days ending `today`. Streaks look at all history.
    pub fn study_stats(&self, today: NaiveDate, days: u32) -> StudyStats {
        let days = days.clamp(1, 3660);
        let start = today - chrono::Duration::days(days as i64 - 1);
        let mut by_day: BTreeMap<NaiveDate, DayStats> = BTreeMap::new();
        let moves = self.load_moves();
        let mut subjects: BTreeMap<String, (u32, u32)> = BTreeMap::new();

        for (file, card) in [("reviews.jsonl", true), ("attempts.jsonl", false)] {
            let Ok(text) = fs::read_to_string(self.app_dir().join(file)) else {
                continue;
            };
            for line in text.lines() {
                let Ok(l) = serde_json::from_str::<LogLine>(line) else {
                    continue;
                };
                if l.date > today {
                    continue;
                }
                let d = by_day.entry(l.date).or_insert_with(|| DayStats {
                    date: l.date,
                    ..Default::default()
                });
                let right = if card {
                    d.cards += 1;
                    let r = l.rating.as_deref() != Some("again");
                    if !r {
                        d.cards_missed += 1;
                    }
                    r
                } else {
                    d.questions += 1;
                    let r = l.correct.unwrap_or(false) && l.score.is_none_or(|s| s >= 0.5);
                    if r {
                        d.questions_right += 1;
                    }
                    r
                };
                if l.date >= start {
                    // The subject the topic is in now.
                    let mut topic = l.topic;
                    let logged =
                        l.at.as_deref()
                            .and_then(|a| chrono::DateTime::parse_from_rfc3339(a).ok());
                    for m in &moves {
                        m.apply(&mut topic, logged);
                    }
                    let subject = topic.split('/').next().unwrap_or("").to_string();
                    if !subject.is_empty() {
                        let s = subjects.entry(subject).or_default();
                        s.0 += 1;
                        s.1 += right as u32;
                    }
                }
            }
        }
        for (date, m) in self.load_time() {
            if date <= today {
                by_day
                    .entry(date)
                    .or_insert_with(|| DayStats {
                        date,
                        ..Default::default()
                    })
                    .minutes = m;
            }
        }

        // Streaks over all history.
        let studied: Vec<NaiveDate> = by_day
            .values()
            .filter(|d| d.studied())
            .map(|d| d.date)
            .collect();
        let mut best = 0u32;
        let mut run = 0u32;
        let mut prev: Option<NaiveDate> = None;
        for &d in &studied {
            run = match prev {
                Some(p) if d - p == chrono::Duration::days(1) => run + 1,
                _ => 1,
            };
            best = best.max(run);
            prev = Some(d);
        }
        let studied_today = studied.last() == Some(&today);
        let yesterday = today - chrono::Duration::days(1);
        let streak = match studied.last() {
            Some(&last) if last == today || last == yesterday => run,
            _ => 0,
        };

        let mut out_days = Vec::with_capacity(days as usize);
        let mut d = start;
        while d <= today {
            out_days.push(by_day.remove(&d).unwrap_or(DayStats {
                date: d,
                ..Default::default()
            }));
            d += chrono::Duration::days(1);
        }
        let mut subjects: Vec<SubjectStats> = subjects
            .into_iter()
            .map(|(subject, (answers, right))| SubjectStats {
                subject,
                answers,
                right,
            })
            .collect();
        subjects.sort_by(|a, b| b.answers.cmp(&a.answers).then(a.subject.cmp(&b.subject)));
        StudyStats {
            days: out_days,
            streak,
            best_streak: best,
            studied_today,
            subjects,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_days_and_streaks() {
        let tmp = tempfile::tempdir().unwrap();
        let v = Vault::create(tmp.path()).unwrap();
        let today = NaiveDate::from_ymd_opt(2026, 12, 2).unwrap();
        let day = |n: i64| today - chrono::Duration::days(n);
        let mut reviews = String::new();
        for (n, rating) in [(5, "good"), (4, "again"), (1, "good"), (1, "easy")] {
            reviews.push_str(&format!(
                "{{\"date\":\"{}\",\"topic\":\"Bio/Cells\",\"rating\":\"{rating}\"}}\n",
                day(n)
            ));
        }
        fs::write(v.app_dir().join("reviews.jsonl"), reviews).unwrap();
        fs::write(
            v.app_dir().join("attempts.jsonl"),
            format!(
                "{{\"date\":\"{}\",\"topic\":\"Math\",\"correct\":true,\"score\":1}}\n{{\"date\":\"{}\",\"topic\":\"Math\",\"correct\":false}}\n",
                day(3),
                day(2)
            ),
        )
        .unwrap();
        // Minutes alone count once there are enough of them.
        v.add_study_minutes(day(8), "notes", 3).unwrap();
        v.add_study_minutes(day(6), "notes", 20).unwrap();
        v.add_study_minutes(day(1), "practice", 7).unwrap();

        let s = v.study_stats(today, 7);
        assert_eq!(s.days.len(), 7);
        assert_eq!(s.days[6].date, today);
        let y = &s.days[5];
        assert_eq!((y.cards, y.cards_missed, y.minutes.practice), (2, 0, 7));
        assert_eq!((s.days[4].questions, s.days[4].questions_right), (1, 0));
        // Days 6..1 in a row; today not yet.
        assert_eq!(s.streak, 6);
        assert_eq!(s.best_streak, 6);
        assert!(!s.studied_today);
        assert_eq!(s.subjects[0].subject, "Bio");
        assert_eq!((s.subjects[0].answers, s.subjects[0].right), (4, 3));
        assert_eq!((s.subjects[1].answers, s.subjects[1].right), (2, 1));

        // A gap ends the streak.
        let later = today + chrono::Duration::days(3);
        assert_eq!(v.study_stats(later, 30).streak, 0);
    }
}
