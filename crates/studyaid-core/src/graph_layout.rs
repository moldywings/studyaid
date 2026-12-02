//! What the graph view remembers for a library, in `.studyaid/graph.json`:
//! its display, physics and orientation settings, and where each dot
//! settled or was dragged to, so the graph opens the way it was left.
//!
//! The view owns the shape of the settings (it checks every value when it
//! reads them), so they're kept here as plain JSON. Dot positions are
//! keyed by path, and follow topics that move or are renamed.

use std::fs;

use serde_json::{Map, Value};

use crate::vault::{write_atomic, Vault};
use crate::Result;

pub const LAYOUT_FILE: &str = "graph.json";
const POSITIONS_KEY: &str = "positions";

impl Vault {
    /// The graph view's saved settings and positions, or `null`.
    pub fn graph_layout(&self) -> Value {
        fs::read_to_string(self.app_dir().join(LAYOUT_FILE))
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or(Value::Null)
    }

    pub fn save_graph_layout(&self, layout: &Value) -> Result<()> {
        let text = serde_json::to_string(layout).unwrap_or_default();
        write_atomic(&self.app_dir().join(LAYOUT_FILE), text.as_bytes())
    }

    /// Keeps the saved positions of a topic (and everything in it) when it
    /// moves from `from` to `to`.
    pub(crate) fn graph_layout_moved(&self, from: &str, to: &str) -> Result<()> {
        let mut layout = self.graph_layout();
        let Some(positions) = layout.get_mut(POSITIONS_KEY).and_then(Value::as_object_mut) else {
            return Ok(());
        };
        let moved = |id: &str| -> Option<String> {
            if id == from {
                Some(to.to_string())
            } else {
                let rest = id.strip_prefix(from)?;
                // Key ideas are `topic#idea:Name`; files are `topic/...`.
                (rest.starts_with('/') || rest.starts_with('#')).then(|| format!("{to}{rest}"))
            }
        };
        if !positions.keys().any(|k| moved(k).is_some()) {
            return Ok(());
        }
        let renamed: Map<String, Value> = std::mem::take(positions)
            .into_iter()
            .map(|(k, v)| (moved(&k).unwrap_or(k), v))
            .collect();
        *positions = renamed;
        self.save_graph_layout(&layout)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn layout_is_saved_and_follows_moves() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::create(dir.path()).unwrap();
        assert_eq!(v.graph_layout(), Value::Null);
        let layout = json!({
            "settings": {"physics": {"repulsion": 300}},
            "positions": {
                "Math/Calculus": [1.0, 2.0],
                "Math/Calculus/Limits.md": [3.0, 4.0],
                "Math/Calculus#idea:Chain rule": [5.0, 6.0],
                "Math/Calculus 2": [7.0, 8.0]
            }
        });
        v.save_graph_layout(&layout).unwrap();
        assert_eq!(v.graph_layout(), layout);
        v.graph_layout_moved("Math/Calculus", "Math/Calculus 1")
            .unwrap();
        let p = v.graph_layout()["positions"].clone();
        assert_eq!(p["Math/Calculus 1"], json!([1.0, 2.0]));
        assert_eq!(p["Math/Calculus 1/Limits.md"], json!([3.0, 4.0]));
        assert_eq!(p["Math/Calculus 1#idea:Chain rule"], json!([5.0, 6.0]));
        assert_eq!(p["Math/Calculus 2"], json!([7.0, 8.0]));
        assert!(p.get("Math/Calculus").is_none());
        assert_eq!(v.graph_layout()["settings"]["physics"]["repulsion"], 300);
    }
}
