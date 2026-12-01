//! The spending record: one JSON line per AI request, with the token counts
//! the provider reported and what they cost. Monthly and daily totals are
//! worked out from it, so the record is the single source of truth.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Datelike, FixedOffset, NaiveDate};
use serde::{Deserialize, Serialize};

use super::pricing::Micros;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRecord {
    /// When the request finished, with the local UTC offset.
    pub at: DateTime<FixedOffset>,
    pub provider: String,
    pub model: String,
    pub task: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost_micros: Micros,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Spent {
    pub month: Micros,
    pub today: Micros,
}

pub struct Ledger {
    file: PathBuf,
}

impl Ledger {
    pub fn new(file: impl Into<PathBuf>) -> Ledger {
        Ledger { file: file.into() }
    }

    pub fn path(&self) -> &Path {
        &self.file
    }

    pub fn append(&self, record: &UsageRecord) -> std::io::Result<()> {
        if let Some(dir) = self.file.parent() {
            fs::create_dir_all(dir)?;
        }
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.file)?;
        let mut line = serde_json::to_string(record).map_err(std::io::Error::other)?;
        line.push('\n');
        f.write_all(line.as_bytes())
    }

    /// Records from this calendar month (by the record's own local date).
    pub fn this_month(&self, today: NaiveDate) -> Vec<UsageRecord> {
        let Ok(text) = fs::read_to_string(&self.file) else {
            return Vec::new();
        };
        text.lines()
            .filter_map(|l| serde_json::from_str::<UsageRecord>(l).ok())
            .filter(|r| {
                let d = r.at.date_naive();
                d.year() == today.year() && d.month() == today.month()
            })
            .collect()
    }

    pub fn spent(&self, today: NaiveDate) -> Spent {
        let mut s = Spent::default();
        for r in self.this_month(today) {
            s.month += r.cost_micros;
            if r.at.date_naive() == today {
                s.today += r.cost_micros;
            }
        }
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(at: &str, cost: Micros) -> UsageRecord {
        UsageRecord {
            at: DateTime::parse_from_rfc3339(at).unwrap(),
            provider: "anthropic".into(),
            model: "claude-haiku-5-5".into(),
            task: "cards".into(),
            input_tokens: 10,
            output_tokens: 10,
            cost_micros: cost,
        }
    }

    #[test]
    fn totals_by_month_and_day() {
        let dir = tempfile::tempdir().unwrap();
        let l = Ledger::new(dir.path().join("sub/ai-usage.jsonl"));
        l.append(&rec("2026-11-30T23:00:00-05:00", 1_000)).unwrap();
        l.append(&rec("2026-12-01T09:00:00-05:00", 2_000)).unwrap();
        l.append(&rec("2026-12-02T09:00:00-05:00", 3_000)).unwrap();
        let today = NaiveDate::from_ymd_opt(2026, 12, 2).unwrap();
        assert_eq!(
            l.spent(today),
            Spent {
                month: 5_000,
                today: 3_000
            }
        );
        let nov = NaiveDate::from_ymd_opt(2026, 11, 30).unwrap();
        assert_eq!(
            l.spent(nov),
            Spent {
                month: 1_000,
                today: 1_000
            }
        );
    }

    #[test]
    fn missing_or_damaged_lines_are_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let l = Ledger::new(dir.path().join("ai-usage.jsonl"));
        let today = NaiveDate::from_ymd_opt(2026, 12, 2).unwrap();
        assert_eq!(l.spent(today), Spent::default());
        l.append(&rec("2026-12-02T09:00:00-05:00", 7)).unwrap();
        fs::OpenOptions::new()
            .append(true)
            .open(l.path())
            .unwrap()
            .write_all(b"{oops\n")
            .unwrap();
        assert_eq!(l.spent(today).month, 7);
    }
}
