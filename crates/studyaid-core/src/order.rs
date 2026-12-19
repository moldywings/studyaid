//! The order of topics in the sidebar, and moving topics around.
//!
//! Folders have no order of their own, so the order you set by dragging is
//! kept in `.studyaid/order.json`, as a list of names for each folder:
//!
//! ```json
//! { "Biology": ["Cell Biology", "Genetics", "Ecology"], "": ["Math", "Biology"] }
//! ```
//!
//! Obsidian ignores that file and keeps sorting by name. Topics missing from
//! a list (new ones, or ones made outside the app) come after the listed
//! ones, sorted by name.
//!
//! Topic moves and renames are also noted in `.studyaid/moves.jsonl`, so
//! review and quiz history logged under an old path still counts for the
//! topic in its new place.

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;

use chrono::{DateTime, FixedOffset};

use crate::error::IoContext;
use crate::vault::{write_atomic, TreeNode, Vault};
use crate::{paths, Error, Result};

const ORDER_FILE: &str = "order.json";
const MOVES_FILE: &str = "moves.jsonl";

/// A topic that was renamed or moved: anything logged under `from` before
/// `at` now lives under `to`.
#[derive(Debug, Clone)]
pub(crate) struct Move {
    pub at: DateTime<FixedOffset>,
    pub from: String,
    pub to: String,
}

impl Move {
    /// Where `path`, logged at `logged`, lives after this move. Paths logged
    /// after the move are left alone, since a new topic may reuse the name.
    pub fn apply(&self, path: &mut String, logged: Option<DateTime<FixedOffset>>) {
        if logged.is_some_and(|t| t >= self.at) {
            return;
        }
        if *path == self.from {
            *path = self.to.clone();
        } else if path.starts_with(&self.from) && path[self.from.len()..].starts_with('/') {
            *path = format!("{}{}", self.to, &path[self.from.len()..]);
        }
    }
}

type Order = BTreeMap<String, Vec<String>>;

impl Vault {
    pub(crate) fn load_order(&self) -> Order {
        fs::read_to_string(self.app_dir().join(ORDER_FILE))
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default()
    }

    fn save_order(&self, order: &Order) -> Result<()> {
        let dir = self.app_dir();
        fs::create_dir_all(&dir).at(&dir)?;
        let text = serde_json::to_string_pretty(order).unwrap_or_else(|_| "{}".into());
        write_atomic(&dir.join(ORDER_FILE), text.as_bytes())
    }

    /// Puts the topics of a tree level in the saved order.
    pub(crate) fn apply_order(&self, parent: &str, topics: &mut [TreeNode]) {
        let order = self.load_order();
        let Some(names) = order.get(parent.trim_matches('/')) else {
            return;
        };
        let rank = |n: &TreeNode| {
            names
                .iter()
                .position(|x| *x == n.name)
                .unwrap_or(usize::MAX)
        };
        // Stable, so unlisted topics keep their alphabetical order at the end.
        topics.sort_by_key(rank);
    }

    /// Saves the order of the topics inside `parent` ("" for subjects).
    pub fn set_order(&self, parent: &str, names: &[String]) -> Result<()> {
        let parent = parent.trim_matches('/');
        let dir = self.abs(parent)?;
        if !dir.is_dir() {
            return Err(Error::NotFound(parent.to_string()));
        }
        let mut order = self.load_order();
        let mut seen = std::collections::HashSet::new();
        let names: Vec<String> = names
            .iter()
            .filter(|n| dir.join(n).is_dir() && seen.insert(n.to_string()))
            .cloned()
            .collect();
        order.insert(parent.to_string(), names);
        self.save_order(&order)
    }

    /// Topic moves and renames, oldest first.
    pub(crate) fn load_moves(&self) -> Vec<Move> {
        let Ok(text) = fs::read_to_string(self.app_dir().join(MOVES_FILE)) else {
            return Vec::new();
        };
        text.lines()
            .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
            .filter_map(|v| {
                Some(Move {
                    at: DateTime::parse_from_rfc3339(v.get("at")?.as_str()?).ok()?,
                    from: v.get("from")?.as_str()?.to_string(),
                    to: v.get("to")?.as_str()?.to_string(),
                })
            })
            .collect()
    }

    fn log_move(&self, from: &str, to: &str) -> Result<()> {
        let dir = self.app_dir();
        fs::create_dir_all(&dir).at(&dir)?;
        let log = dir.join(MOVES_FILE);
        let line = serde_json::json!({
            "at": chrono::Local::now().to_rfc3339(),
            "from": from,
            "to": to,
        });
        let mut f = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log)
            .at(&log)?;
        writeln!(f, "{line}").at(&log)
    }

    /// Keeps saved orders and history in step when a topic is renamed or
    /// moved.
    pub(crate) fn topic_moved(&self, from: &str, to: &str) -> Result<()> {
        self.log_move(from, to)?;
        self.exam_covers_moved(from, to)?;
        self.topic_links_moved(from, to)?;
        self.graph_layout_moved(from, to)?;
        self.circles_moved(from, to)?;
        self.knowledge_moved(from, to)?;
        let mut order = self.load_order();
        if order.is_empty() {
            return Ok(());
        }
        let (from_parent, from_name) = (paths::parent(from), paths::file_name(from));
        let (to_parent, to_name) = (paths::parent(to), paths::file_name(to));
        if from_parent == to_parent {
            if let Some(list) = order.get_mut(from_parent) {
                for n in list.iter_mut() {
                    if n == from_name {
                        *n = to_name.to_string();
                    }
                }
            }
        } else if let Some(list) = order.get_mut(from_parent) {
            list.retain(|n| n != from_name);
        }
        // Orders saved for the topic's own subfolders move with it.
        let prefix = format!("{from}/");
        let moved: Vec<(String, Vec<String>)> = order
            .iter()
            .filter(|(k, _)| *k == from || k.starts_with(&prefix))
            .map(|(k, v)| (format!("{to}{}", &k[from.len()..]), v.clone()))
            .collect();
        order.retain(|k, _| k != from && !k.starts_with(&prefix));
        order.extend(moved);
        self.save_order(&order)
    }

    /// Moves a topic (with everything in it) or a file into another topic,
    /// or a topic to the top level with `new_parent` "". When `before` names
    /// a topic in the new place, the moved topic goes just before it in the
    /// sidebar; otherwise it goes last. Returns the new path.
    pub fn move_entry(&self, rel: &str, new_parent: &str, before: Option<&str>) -> Result<String> {
        let rel = rel.trim_matches('/');
        let new_parent = new_parent.trim_matches('/');
        if rel.is_empty() {
            return Err(Error::InvalidPath("the vault itself".into()));
        }
        let from = self.abs(rel)?;
        if !from.exists() {
            return Err(Error::NotFound(rel.to_string()));
        }
        let is_dir = from.is_dir();
        if new_parent == rel || new_parent.starts_with(&format!("{rel}/")) {
            return Err(Error::InvalidPath("a topic can't go inside itself".into()));
        }
        if !is_dir && new_parent.is_empty() {
            return Err(Error::InvalidPath(
                "files belong inside a subject or topic".into(),
            ));
        }
        let dest_dir = self.abs(new_parent)?;
        if !dest_dir.is_dir() {
            return Err(Error::NotFound(new_parent.to_string()));
        }
        let name = paths::file_name(rel).to_string();
        let new_rel = paths::join(new_parent, &name);
        if new_rel != rel {
            let to = self.abs(&new_rel)?;
            if to.exists() {
                return Err(Error::AlreadyExists(new_rel));
            }
            fs::rename(&from, &to).at(&from)?;
            self.history_moved(rel, &new_rel)?;
            self.kinds_moved(rel, &new_rel)?;
            if is_dir {
                self.topic_moved(rel, &new_rel)?;
            }
        }
        if is_dir {
            // Place it among its new siblings.
            let mut names: Vec<String> = self
                .tree_level(new_parent)?
                .into_iter()
                .filter(|n| n != &name)
                .collect();
            let at = before
                .and_then(|b| names.iter().position(|n| n == b))
                .unwrap_or(names.len());
            names.insert(at, name);
            self.set_order(new_parent, &names)?;
        }
        Ok(new_rel)
    }

    /// The names of the topics directly inside a folder, in sidebar order.
    fn tree_level(&self, parent: &str) -> Result<Vec<String>> {
        let nodes = if parent.is_empty() {
            self.tree()?
        } else {
            fn find<'a>(nodes: &'a [TreeNode], path: &str) -> Option<&'a TreeNode> {
                nodes.iter().find_map(|n| {
                    if n.path == path {
                        Some(n)
                    } else {
                        find(&n.children, path)
                    }
                })
            }
            let tree = self.tree()?;
            find(&tree, parent)
                .map(|n| n.children.clone())
                .unwrap_or_default()
        };
        Ok(nodes
            .into_iter()
            .filter(|n| n.kind == crate::vault::NodeKind::Topic)
            .map(|n| n.name)
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(nodes: &[TreeNode]) -> Vec<&str> {
        nodes
            .iter()
            .filter(|n| n.kind == crate::vault::NodeKind::Topic)
            .map(|n| n.name.as_str())
            .collect()
    }

    fn setup() -> (tempfile::TempDir, Vault) {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::create(dir.path()).unwrap();
        for s in ["Biology", "Math"] {
            v.create_topic("", s).unwrap();
        }
        for t in ["Cells", "Ecology", "Genetics"] {
            v.create_topic("Biology", t).unwrap();
        }
        (dir, v)
    }

    #[test]
    fn saved_order_is_used_and_new_topics_go_last() {
        let (_d, v) = setup();
        assert_eq!(names(&v.tree().unwrap()), ["Biology", "Math"]);
        v.set_order("", &["Math".into(), "Biology".into(), "Nope".into()])
            .unwrap();
        v.set_order("Biology", &["Genetics".into(), "Cells".into()])
            .unwrap();
        let tree = v.tree().unwrap();
        assert_eq!(names(&tree), ["Math", "Biology"]);
        assert_eq!(names(&tree[1].children), ["Genetics", "Cells", "Ecology"]);
        v.create_topic("Biology", "Anatomy").unwrap();
        let tree = v.tree().unwrap();
        assert_eq!(
            names(&tree[1].children),
            ["Genetics", "Cells", "Anatomy", "Ecology"]
        );
        // Names that don't exist aren't saved.
        let saved = std::fs::read_to_string(v.app_dir().join(ORDER_FILE)).unwrap();
        assert!(!saved.contains("Nope"));
    }

    #[test]
    fn moving_into_another_topic_and_reordering() {
        let (_d, v) = setup();
        v.write_note("Biology/Genetics/Genetics.md", "# Genetics")
            .unwrap();
        v.create_topic("Biology/Genetics", "DNA").unwrap();
        v.set_order("Biology/Genetics", &["DNA".into()]).unwrap();

        // Into another topic.
        let to = v
            .move_entry("Biology/Genetics", "Biology/Cells", None)
            .unwrap();
        assert_eq!(to, "Biology/Cells/Genetics");
        assert!(v.exists("Biology/Cells/Genetics/Genetics.md"));
        assert!(v.exists("Biology/Cells/Genetics/DNA"));
        let order = v.load_order();
        assert!(
            order.contains_key("Biology/Cells/Genetics"),
            "nested order moved: {order:?}"
        );
        assert!(!order.contains_key("Biology/Genetics"));

        // To the top level, before Biology.
        let to = v
            .move_entry("Biology/Cells/Genetics", "", Some("Biology"))
            .unwrap();
        assert_eq!(to, "Genetics");
        assert_eq!(names(&v.tree().unwrap()), ["Genetics", "Biology", "Math"]);

        // Reorder within the same parent.
        v.move_entry("Math", "", Some("Genetics")).unwrap();
        assert_eq!(names(&v.tree().unwrap()), ["Math", "Genetics", "Biology"]);
        v.move_entry("Math", "", None).unwrap();
        assert_eq!(names(&v.tree().unwrap()), ["Genetics", "Biology", "Math"]);
    }

    #[test]
    fn bad_moves_are_refused() {
        let (_d, v) = setup();
        assert!(
            v.move_entry("Biology", "Biology/Cells", None).is_err(),
            "into itself"
        );
        assert!(v.move_entry("Biology", "Biology", None).is_err());
        assert!(v.move_entry("Biology/Cells", "Nowhere", None).is_err());
        v.create_topic("Math", "Cells").unwrap();
        assert!(matches!(
            v.move_entry("Biology/Cells", "Math", None),
            Err(Error::AlreadyExists(_))
        ));
        v.write_note("Biology/note.md", "x").unwrap();
        assert!(
            v.move_entry("Biology/note.md", "", None).is_err(),
            "files need a topic"
        );
        assert_eq!(
            v.move_entry("Biology/note.md", "Math", None).unwrap(),
            "Math/note.md"
        );
    }

    #[test]
    fn renaming_keeps_the_order() {
        let (_d, v) = setup();
        v.set_order(
            "Biology",
            &["Genetics".into(), "Cells".into(), "Ecology".into()],
        )
        .unwrap();
        v.rename("Biology/Cells", "Cell Biology").unwrap();
        let tree = v.tree().unwrap();
        assert_eq!(
            names(&tree[0].children),
            ["Genetics", "Cell Biology", "Ecology"]
        );
    }
}
