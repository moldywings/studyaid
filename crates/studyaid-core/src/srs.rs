//! Spaced repetition scheduling.
//!
//! This is the SM-2 family of schedulers (the one Anki started from) with
//! four answer buttons. Cards you miss come back the same day; cards you know
//! come back after longer and longer gaps. Everything runs offline.

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

pub const START_EASE: f64 = 2.5;
pub const MIN_EASE: f64 = 1.3;
const MAX_INTERVAL: u32 = 36_500;

/// How well the user remembered a card.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Rating {
    Again,
    Hard,
    Good,
    Easy,
}

/// The scheduling state stored with every card.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Schedule {
    /// The day the card is next due. `None` means it is new and never studied.
    pub due: Option<NaiveDate>,
    /// Days between the last review and `due`.
    pub interval: u32,
    pub ease: f64,
    /// Successful reviews in a row.
    pub reps: u32,
    /// Times the card was forgotten after being learned.
    pub lapses: u32,
    pub last_reviewed: Option<NaiveDate>,
}

impl Default for Schedule {
    fn default() -> Self {
        Schedule {
            due: None,
            interval: 0,
            ease: START_EASE,
            reps: 0,
            lapses: 0,
            last_reviewed: None,
        }
    }
}

impl Schedule {
    pub fn is_new(&self) -> bool {
        self.due.is_none()
    }

    pub fn is_due(&self, today: NaiveDate) -> bool {
        matches!(self.due, Some(d) if d <= today)
    }

    /// The schedule after answering the card with `rating` on `today`.
    pub fn review(&self, rating: Rating, today: NaiveDate) -> Schedule {
        let mut next = self.clone();
        next.last_reviewed = Some(today);
        let learned = self.reps > 0 && self.interval > 0;
        // A card reviewed late was remembered over a longer gap than planned,
        // so count the real gap (as Anki does) when it is longer.
        let elapsed = match (self.last_reviewed, self.due) {
            (Some(last), Some(due)) if due < today => {
                (today - last).num_days().max(self.interval as i64) as u32
            }
            _ => self.interval,
        };

        let interval = match rating {
            Rating::Again => {
                if learned {
                    next.lapses += 1;
                }
                next.reps = 0;
                next.ease = (self.ease - 0.2).max(MIN_EASE);
                0
            }
            Rating::Hard => {
                next.reps += 1;
                next.ease = (self.ease - 0.15).max(MIN_EASE);
                if learned {
                    ((elapsed as f64) * 1.2).round().max(elapsed as f64 + 1.0) as u32
                } else {
                    1
                }
            }
            Rating::Good => {
                next.reps += 1;
                good_interval(self, elapsed)
            }
            Rating::Easy => {
                next.reps += 1;
                next.ease = self.ease + 0.15;
                let good = good_interval(self, elapsed);
                if learned {
                    ((elapsed as f64) * self.ease * 1.3).round().max(good as f64 + 1.0) as u32
                } else {
                    4
                }
            }
        };
        next.interval = interval.min(MAX_INTERVAL);
        next.due = Some(today + chrono::Days::new(next.interval as u64));
        next
    }
}

fn good_interval(s: &Schedule, elapsed: u32) -> u32 {
    if s.reps == 0 || s.interval == 0 {
        1
    } else if s.interval == 1 && s.reps == 1 {
        3
    } else {
        let hard = ((elapsed as f64) * 1.2).round().max(elapsed as f64 + 1.0);
        ((elapsed as f64) * s.ease).round().max(hard + 1.0) as u32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn day(n: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, 1, 1).unwrap() + chrono::Days::new(n as u64)
    }

    #[test]
    fn new_card_paths() {
        let s = Schedule::default();
        assert!(s.is_new());
        assert_eq!(s.review(Rating::Again, day(0)).due, Some(day(0)));
        assert_eq!(s.review(Rating::Hard, day(0)).due, Some(day(1)));
        assert_eq!(s.review(Rating::Good, day(0)).due, Some(day(1)));
        assert_eq!(s.review(Rating::Easy, day(0)).due, Some(day(4)));
    }

    #[test]
    fn good_grows_intervals() {
        let mut s = Schedule::default();
        let mut today = day(0);
        let mut intervals = vec![];
        for _ in 0..6 {
            s = s.review(Rating::Good, today);
            intervals.push(s.interval);
            today = s.due.unwrap();
        }
        assert_eq!(&intervals[..3], &[1, 3, 8]);
        assert!(intervals.windows(2).all(|w| w[1] > w[0]), "{intervals:?}");
    }

    #[test]
    fn buttons_are_ordered_for_learned_cards() {
        let mut s = Schedule::default();
        s = s.review(Rating::Good, day(0));
        s = s.review(Rating::Good, day(1));
        s = s.review(Rating::Good, day(4));
        let t = s.due.unwrap();
        let hard = s.review(Rating::Hard, t).interval;
        let good = s.review(Rating::Good, t).interval;
        let easy = s.review(Rating::Easy, t).interval;
        assert!(0 < hard && hard < good && good < easy, "{hard} {good} {easy}");
    }

    #[test]
    fn again_counts_a_lapse_and_lowers_ease() {
        let mut s = Schedule::default();
        s = s.review(Rating::Good, day(0));
        s = s.review(Rating::Good, day(1));
        let lapsed = s.review(Rating::Again, s.due.unwrap());
        assert_eq!(lapsed.lapses, 1);
        assert_eq!(lapsed.reps, 0);
        assert_eq!(lapsed.interval, 0);
        assert!(lapsed.ease < s.ease);
        // Relearning starts over at one day.
        let relearned = lapsed.review(Rating::Good, lapsed.due.unwrap());
        assert_eq!(relearned.interval, 1);
    }

    #[test]
    fn ease_has_a_floor() {
        let mut s = Schedule::default();
        for i in 0..30 {
            s = s.review(Rating::Again, day(i));
        }
        assert!((s.ease - MIN_EASE).abs() < 1e-9);
    }

    #[test]
    fn late_reviews_use_the_real_gap() {
        let mut s = Schedule::default();
        s = s.review(Rating::Good, day(0));
        s = s.review(Rating::Good, day(1)); // interval 3, due day 4
        let on_time = s.review(Rating::Good, day(4)).interval;
        let late = s.review(Rating::Good, day(20)).interval;
        assert!(late > on_time);
    }

    #[test]
    fn due_check() {
        let s = Schedule::default().review(Rating::Good, day(0));
        assert!(!s.is_due(day(0)));
        assert!(s.is_due(day(1)));
        assert!(!Schedule::default().is_due(day(0)));
    }
}
