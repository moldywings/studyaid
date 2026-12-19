//! Topics marked to show as circles in the graph. A marked topic isn't a
//! dot of its own: it's a see-through circle, with its name on it, around
//! everything inside it. Topics inside a marked topic can be marked too,
//! and their circles sit inside its circle.
//!
//! Marking only changes the graph, so it's kept with the app's own files,
//! not in your notes, in `.studyaid/topic-circles.json`:
//!
//! ```json
//! ["Math/Pre-Calculus and Trigonometry"]
//! ```

use std::collections::BTreeSet;
use std::fs;

use crate::error::IoContext;
use crate::vault::{write_atomic, Vault};
use crate::{Error, Result};

const CIRCLES_FILE: &str = "topic-circles.json";

impl Vault {
    fn circles_path(&self) -> std::path::PathBuf {
        self.app_dir().join(CIRCLES_FILE)
    }

    /// The topics marked to show as circles in the graph.
    pub fn circle_topics(&self) -> BTreeSet<String> {
        fs::read_to_string(self.circles_path())
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default()
    }

    fn save_circles(&self, circles: &BTreeSet<String>) -> Result<()> {
        let dir = self.app_dir();
        fs::create_dir_all(&dir).at(&dir)?;
        let json = serde_json::to_vec_pretty(circles).expect("strings always serialize");
        write_atomic(&self.circles_path(), &json)
    }

    /// Marks a topic to show as a circle around what's inside it in the
    /// graph, or (`on` false) as a dot again.
    pub fn set_topic_circle(&self, topic: &str, on: bool) -> Result<()> {
        let topic = topic.trim_matches('/');
        if !self.topics()?.contains(topic) {
            return Err(Error::NotFound(topic.to_string()));
        }
        let mut circles = self.circle_topics();
        let changed = if on {
            circles.insert(topic.to_string())
        } else {
            circles.remove(topic)
        };
        if changed {
            self.save_circles(&circles)?;
        }
        Ok(())
    }

    /// Keeps marked topics marked when they (or a topic they're in) move
    /// or are renamed.
    pub(crate) fn circles_moved(&self, from: &str, to: &str) -> Result<()> {
        let circles = self.circle_topics();
        let prefix = format!("{from}/");
        if !circles.iter().any(|c| c == from || c.starts_with(&prefix)) {
            return Ok(());
        }
        let moved = circles
            .into_iter()
            .map(|c| {
                if c == from || c.starts_with(&prefix) {
                    format!("{to}{}", &c[from.len()..])
                } else {
                    c
                }
            })
            .collect();
        self.save_circles(&moved)
    }
}

#[cfg(test)]
mod tests {
    use crate::Vault;

    #[test]
    fn circles_are_marked_shown_and_follow_moves() {
        let t = tempfile::tempdir().unwrap();
        let v = Vault::open(t.path()).unwrap();
        v.create_topic("", "Math").unwrap();
        v.create_topic("Math", "Pre-Calc").unwrap();
        v.create_topic("Math/Pre-Calc", "Trig").unwrap();
        assert!(v.set_topic_circle("Math/Nope", true).is_err());
        v.set_topic_circle("Math/Pre-Calc", true).unwrap();
        v.set_topic_circle("Math/Pre-Calc/Trig", true).unwrap();

        let tree = v.tree().unwrap();
        let math = &tree[0];
        assert!(!math.circle);
        assert!(math.children[0].circle);
        assert!(math.children[0].children[0].circle);

        let g = v.graph(false).unwrap();
        let circle = |id: &str| g.nodes.iter().find(|n| n.id == id).unwrap().circle;
        assert!(!circle("Math"));
        assert!(circle("Math/Pre-Calc"));

        v.rename("Math/Pre-Calc", "Precalculus").unwrap();
        let c = v.circle_topics();
        assert!(c.contains("Math/Precalculus"));
        assert!(c.contains("Math/Precalculus/Trig"));
        assert!(!c.contains("Math/Pre-Calc"));

        v.set_topic_circle("Math/Precalculus", false).unwrap();
        assert_eq!(v.circle_topics().len(), 1);
    }
}
