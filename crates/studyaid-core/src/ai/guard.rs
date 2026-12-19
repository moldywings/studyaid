//! The spending guard: every AI request asks it for permission first.
//!
//! It refuses a request when the most it could cost would take you past the
//! monthly cap or the daily limit (counting requests still in flight), when
//! too many requests were made in the last minute, or (when the setting is on)
//! when the same request keeps repeating, which can mean something is stuck in
//! a loop. In that last case AI is paused until you resume it.

use std::collections::VecDeque;

use serde::Serialize;

use super::ledger::Spent;
use super::pricing::{micros_to_dollars, Micros};

/// Requests allowed in any 60 seconds.
pub const MAX_CALLS_PER_MINUTE: usize = 12;
/// The same request this many times in 2 minutes pauses AI.
pub const LOOP_REPEATS: usize = 4;
const LOOP_WINDOW_MS: u64 = 120_000;
const MINUTE_MS: u64 = 60_000;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Limits {
    pub monthly_cap: Micros,
    /// `None` means no daily limit.
    pub daily_limit: Option<Micros>,
    /// Pause AI when the same request keeps repeating. Off by default: long
    /// assistant tasks repeat requests on purpose, and the Stop button ends a
    /// real loop.
    pub pause_on_repeat: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Blocked {
    /// No monthly cap is set, so AI stays off.
    NoCap,
    MonthlyCap {
        would_reach: Micros,
        cap: Micros,
    },
    DailyLimit {
        would_reach: Micros,
        limit: Micros,
    },
    TooFast,
    Paused {
        reason: String,
    },
}

impl std::fmt::Display for Blocked {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Blocked::NoCap => write!(f, "Set a monthly spending cap in Settings before using AI."),
            Blocked::MonthlyCap { cap, .. } => write!(
                f,
                "This could take you past your ${:.2} monthly cap, so it wasn't sent. Raise the cap in Settings, or wait until next month.",
                micros_to_dollars(*cap)
            ),
            Blocked::DailyLimit { limit, .. } => write!(
                f,
                "This could take you past your ${:.2} daily limit, so it wasn't sent. It resets tomorrow, or you can raise it in Settings.",
                micros_to_dollars(*limit)
            ),
            Blocked::TooFast => write!(f, "Too many AI requests in the last minute. Wait a moment and try again."),
            Blocked::Paused { reason } => write!(f, "AI is paused: {reason} Resume it in Settings."),
        }
    }
}

/// Permission for one request, holding its worst-case cost until it
/// finishes. Hand it back with [`Guard::finish`].
#[derive(Debug)]
#[must_use = "finish the ticket so its reservation is released"]
pub struct Ticket {
    reserved: Micros,
}

#[derive(Debug, Default)]
pub struct Guard {
    calls: VecDeque<u64>,
    recent: VecDeque<(u64, u64)>,
    reserved: Micros,
    paused: Option<String>,
    /// Whether the pause came from the repeat check (not, say, a ledger
    /// error), so turning that check off can lift it.
    paused_by_repeat: bool,
}

const REPEAT_REASON: &str =
    "the same request was sent several times in a row, which looks like a loop.";

impl Guard {
    pub fn new() -> Guard {
        Guard::default()
    }

    pub fn paused(&self) -> Option<&str> {
        self.paused.as_deref()
    }

    pub fn pause(&mut self, reason: impl Into<String>) {
        self.paused = Some(reason.into());
        self.paused_by_repeat = false;
    }

    pub fn resume(&mut self) {
        self.paused = None;
        self.paused_by_repeat = false;
        self.recent.clear();
    }

    /// Lifts a pause made by the repeat check, for when that check is
    /// turned off. Other pauses stay.
    pub fn lift_repeat_pause(&mut self) {
        if self.paused_by_repeat {
            self.resume();
        }
    }

    /// Spending still in flight, already counted against the limits.
    pub fn reserved(&self) -> Micros {
        self.reserved
    }

    /// Asks to send a request whose worst case is `max_cost`.
    /// `fingerprint` identifies the request's content, for loop detection;
    /// `now_ms` is a monotonic clock in milliseconds.
    pub fn admit(
        &mut self,
        max_cost: Micros,
        fingerprint: u64,
        spent: Spent,
        limits: Limits,
        now_ms: u64,
    ) -> Result<Ticket, Blocked> {
        if !limits.pause_on_repeat {
            self.lift_repeat_pause();
        }
        if let Some(reason) = &self.paused {
            return Err(Blocked::Paused {
                reason: reason.clone(),
            });
        }
        if max_cost > 0 {
            if limits.monthly_cap == 0 {
                return Err(Blocked::NoCap);
            }
            let would_reach = spent.month + self.reserved + max_cost;
            if would_reach > limits.monthly_cap {
                return Err(Blocked::MonthlyCap {
                    would_reach,
                    cap: limits.monthly_cap,
                });
            }
            if let Some(limit) = limits.daily_limit {
                let would_reach = spent.today + self.reserved + max_cost;
                if would_reach > limit {
                    return Err(Blocked::DailyLimit { would_reach, limit });
                }
            }
        }

        while self
            .calls
            .front()
            .is_some_and(|t| now_ms.saturating_sub(*t) >= MINUTE_MS)
        {
            self.calls.pop_front();
        }
        if self.calls.len() >= MAX_CALLS_PER_MINUTE {
            return Err(Blocked::TooFast);
        }

        while self
            .recent
            .front()
            .is_some_and(|(t, _)| now_ms.saturating_sub(*t) >= LOOP_WINDOW_MS)
        {
            self.recent.pop_front();
        }
        let repeats = self
            .recent
            .iter()
            .filter(|(_, f)| *f == fingerprint)
            .count();
        if limits.pause_on_repeat && repeats + 1 >= LOOP_REPEATS {
            let reason = REPEAT_REASON.to_string();
            self.paused = Some(reason.clone());
            self.paused_by_repeat = true;
            return Err(Blocked::Paused { reason });
        }

        self.calls.push_back(now_ms);
        self.recent.push_back((now_ms, fingerprint));
        self.reserved += max_cost;
        Ok(Ticket { reserved: max_cost })
    }

    /// Releases a ticket's reservation. Record the real cost in the ledger
    /// before calling this, so the money is never uncounted in between.
    pub fn finish(&mut self, ticket: Ticket) {
        self.reserved = self.reserved.saturating_sub(ticket.reserved);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMITS: Limits = Limits {
        monthly_cap: 5_000_000,
        daily_limit: None,
        pause_on_repeat: true,
    };

    fn spent(month: Micros, today: Micros) -> Spent {
        Spent { month, today }
    }

    #[test]
    fn allows_within_cap_and_blocks_past_it() {
        let mut g = Guard::new();
        let t = g
            .admit(1_000_000, 1, spent(3_000_000, 0), LIMITS, 0)
            .unwrap();
        g.finish(t);
        let err = g
            .admit(2_000_001, 2, spent(3_000_000, 0), LIMITS, 1)
            .unwrap_err();
        assert!(matches!(err, Blocked::MonthlyCap { .. }));
        // Exactly reaching the cap is fine.
        assert!(g
            .admit(2_000_000, 3, spent(3_000_000, 0), LIMITS, 2)
            .is_ok());
    }

    #[test]
    fn in_flight_requests_count_against_the_cap() {
        let mut g = Guard::new();
        let a = g.admit(3_000_000, 1, spent(0, 0), LIMITS, 0).unwrap();
        assert!(g.admit(3_000_000, 2, spent(0, 0), LIMITS, 1).is_err());
        g.finish(a);
        assert_eq!(g.reserved(), 0);
        assert!(g.admit(3_000_000, 2, spent(0, 0), LIMITS, 2).is_ok());
    }

    #[test]
    fn daily_limit() {
        let mut g = Guard::new();
        let limits = Limits {
            monthly_cap: 5_000_000,
            daily_limit: Some(500_000),
            pause_on_repeat: true,
        };
        assert!(g
            .admit(100_000, 1, spent(1_000_000, 400_000), limits, 0)
            .is_ok());
        let err = g
            .admit(1, 2, spent(1_000_000, 400_000), limits, 1)
            .unwrap_err();
        assert!(matches!(err, Blocked::DailyLimit { .. }));
    }

    #[test]
    fn no_cap_means_no_paid_ai_but_free_models_work() {
        let mut g = Guard::new();
        let none = Limits {
            monthly_cap: 0,
            daily_limit: None,
            pause_on_repeat: true,
        };
        assert_eq!(
            g.admit(1, 1, spent(0, 0), none, 0).unwrap_err(),
            Blocked::NoCap
        );
        assert!(g.admit(0, 1, spent(0, 0), none, 0).is_ok());
    }

    #[test]
    fn rate_limit_per_minute() {
        let mut g = Guard::new();
        for i in 0..MAX_CALLS_PER_MINUTE as u64 {
            let t = g.admit(1, i, spent(0, 0), LIMITS, i * 1000).unwrap();
            g.finish(t);
        }
        assert_eq!(
            g.admit(1, 99, spent(0, 0), LIMITS, 30_000).unwrap_err(),
            Blocked::TooFast
        );
        assert!(g.admit(1, 99, spent(0, 0), LIMITS, 60_000).is_ok());
    }

    #[test]
    fn repeating_the_same_request_pauses_ai() {
        let mut g = Guard::new();
        for i in 0..(LOOP_REPEATS as u64 - 1) {
            let t = g.admit(1, 42, spent(0, 0), LIMITS, i * 1000).unwrap();
            g.finish(t);
        }
        assert!(matches!(
            g.admit(1, 42, spent(0, 0), LIMITS, 5000),
            Err(Blocked::Paused { .. })
        ));
        // Everything is paused, not just that request.
        assert!(matches!(
            g.admit(1, 7, spent(0, 0), LIMITS, 6000),
            Err(Blocked::Paused { .. })
        ));
        g.resume();
        assert!(g.admit(1, 42, spent(0, 0), LIMITS, 7000).is_ok());
    }

    #[test]
    fn repeats_far_apart_are_not_a_loop() {
        let mut g = Guard::new();
        for i in 0..10u64 {
            let t = g.admit(1, 42, spent(0, 0), LIMITS, i * 60_000).unwrap();
            g.finish(t);
        }
    }

    #[test]
    fn repeats_are_allowed_when_the_check_is_off() {
        let mut g = Guard::new();
        let off = Limits {
            pause_on_repeat: false,
            ..LIMITS
        };
        for i in 0..10u64 {
            let t = g.admit(1, 42, spent(0, 0), off, i * 5000).unwrap();
            g.finish(t);
        }
        assert_eq!(g.paused(), None);
    }

    #[test]
    fn turning_the_check_off_lifts_its_pause_only() {
        let mut g = Guard::new();
        for i in 0..LOOP_REPEATS as u64 {
            if let Ok(t) = g.admit(1, 42, spent(0, 0), LIMITS, i * 1000) {
                g.finish(t);
            }
        }
        assert!(g.paused().is_some());
        let off = Limits {
            pause_on_repeat: false,
            ..LIMITS
        };
        assert!(g.admit(1, 42, spent(0, 0), off, 9000).is_ok());

        g.pause("the spending record couldn't be saved.");
        g.lift_repeat_pause();
        assert!(matches!(
            g.admit(1, 1, spent(0, 0), off, 10_000),
            Err(Blocked::Paused { .. })
        ));
    }
}
