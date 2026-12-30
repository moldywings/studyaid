//! Links between topics that StudyAid keeps itself: prerequisites and
//! related topics. Both are properties of a topic's own note
//! (`Topic/Topic.md`), each a list of `[[wikilinks]]`, so Obsidian shows them
//! as ordinary properties and draws them in its graph.
//!
//! A topic's prerequisites include what the topics around it need: a
//! subtopic needs what its parent topic needs, and a topic needs what its
//! own subtopics need from outside it. Loops are refused.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs;

use serde::{Deserialize, Serialize};
use serde_yaml::Value;

use crate::frontmatter::Document;
use crate::vault::{write_atomic, NodeKind, TreeNode, Vault};
use crate::{paths, Error, Result};

pub const PREREQS_KEY: &str = "prerequisites";
pub const RELATED_KEY: &str = "related";
const DISMISSED_FILE: &str = "links.json";

/// One entry of a `prerequisites` or `related` list.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LinkRef {
    /// The link as written, without the brackets.
    pub text: String,
    /// The topic it points at, when there is one.
    pub topic: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicLinks {
    pub topic: String,
    /// The topic's own prerequisites, as listed in its note.
    pub prerequisites: Vec<LinkRef>,
    /// Prerequisites it has because a topic around it has them, with the
    /// topic each comes from.
    pub inherited: Vec<Inherited>,
    pub related: Vec<LinkRef>,
    /// Topics that list this one (or a topic it's in) as a prerequisite.
    pub needed_by: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inherited {
    pub topic: String,
    pub from: String,
}

/// A topic in a prerequisite chain.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChainStep {
    pub topic: String,
    /// 1 for a direct prerequisite, 2 for one of those's, and so on.
    pub depth: usize,
    /// The topics in the chain (or the topic itself) that need this one.
    pub needed_by: Vec<String>,
}

/// Every topic in the vault, for resolving links to topics.
pub struct Topics {
    pub paths: Vec<String>,
    set: HashSet<String>,
    by_name: HashMap<String, Vec<String>>,
}

impl Topics {
    pub fn from_tree(tree: &[TreeNode]) -> Topics {
        fn walk(nodes: &[TreeNode], out: &mut Vec<String>) {
            for n in nodes {
                if n.kind == NodeKind::Topic {
                    out.push(n.path.clone());
                    walk(&n.children, out);
                }
            }
        }
        let mut paths = Vec::new();
        walk(tree, &mut paths);
        let mut by_name: HashMap<String, Vec<String>> = HashMap::new();
        for p in &paths {
            by_name
                .entry(paths::file_name(p).to_lowercase())
                .or_default()
                .push(p.clone());
        }
        Topics {
            set: paths.iter().cloned().collect(),
            paths,
            by_name,
        }
    }

    pub fn contains(&self, topic: &str) -> bool {
        self.set.contains(topic)
    }

    /// The topic a link points at, the way Obsidian would find the topic's
    /// note: a path, a path to its note, or a name (the closest topic of
    /// that name to `from` when there are several).
    pub fn resolve(&self, link: &str, from: &str) -> Option<String> {
        let inner = strip_link(link);
        let target = inner.split('|').next()?.split('#').next()?.trim();
        let target = target
            .strip_suffix(".md")
            .unwrap_or(target)
            .trim_matches('/');
        if target.is_empty() {
            return None;
        }
        if self.set.contains(target) {
            return Some(target.to_string());
        }
        // `Topic/Topic` is the path of the topic's own note.
        let (dir, name) = (paths::parent(target), paths::file_name(target));
        if !dir.is_empty() && paths::file_name(dir) == name && self.set.contains(dir) {
            return Some(dir.to_string());
        }
        let lower = target.to_lowercase();
        if let Some(p) = self.paths.iter().find(|p| p.to_lowercase() == lower) {
            return Some(p.clone());
        }
        let want = paths::file_name(&lower);
        let candidates = self.by_name.get(want)?;
        let wanted_dir = paths::parent(&lower);
        candidates
            .iter()
            .filter(|c| {
                wanted_dir.is_empty() || c.to_lowercase().ends_with(&format!("{wanted_dir}/{want}"))
            })
            .min_by_key(|c| (folder_distance(from, c), c.len(), (*c).clone()))
            .cloned()
    }

    /// How to write a link to a topic: its name when that's unique, or the
    /// path of its note with the name shown.
    pub fn link_text(&self, topic: &str) -> String {
        let name = paths::file_name(topic);
        if self
            .by_name
            .get(&name.to_lowercase())
            .is_some_and(|v| v.len() == 1)
        {
            name.to_string()
        } else {
            format!("{topic}/{name}|{name}")
        }
    }
}

fn strip_link(s: &str) -> &str {
    let s = s.trim();
    s.strip_prefix("[[")
        .and_then(|x| x.strip_suffix("]]"))
        .unwrap_or(s)
        .trim()
}

fn folder_distance(a: &str, b: &str) -> usize {
    let x: Vec<&str> = a.split('/').filter(|s| !s.is_empty()).collect();
    let y: Vec<&str> = b.split('/').filter(|s| !s.is_empty()).collect();
    let common = x.iter().zip(&y).take_while(|(p, q)| p == q).count();
    (x.len() - common) + (y.len() - common)
}

/// Whether `inner` is `outer` or inside it.
pub fn within(inner: &str, outer: &str) -> bool {
    inner == outer || inner.starts_with(&format!("{outer}/"))
}

fn ancestors(topic: &str) -> impl Iterator<Item = &str> {
    let mut cur = topic;
    std::iter::from_fn(move || {
        let p = paths::parent(cur);
        if p.is_empty() {
            None
        } else {
            cur = p;
            Some(p)
        }
    })
}

/// The prerequisites written in every topic's note, resolved to topics.
#[derive(Debug, Clone, Default)]
pub struct Prereqs {
    /// Each topic's own prerequisites.
    pub own: BTreeMap<String, Vec<String>>,
}

impl Prereqs {
    /// What a topic needs: its own prerequisites, those of the topics it's
    /// in, and those its subtopics need from outside it.
    pub fn effective(&self, topic: &str) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        let mut add = |p: &String| {
            if !within(p, topic) && !within(topic, p) && !out.contains(p) {
                out.push(p.clone());
            }
        };
        if let Some(v) = self.own.get(topic) {
            v.iter().for_each(&mut add);
        }
        for a in ancestors(topic) {
            if let Some(v) = self.own.get(a) {
                v.iter().for_each(&mut add);
            }
        }
        let prefix = format!("{topic}/");
        for (t, v) in self.own.range(prefix.clone()..) {
            if !t.starts_with(&prefix) {
                break;
            }
            v.iter().for_each(&mut add);
        }
        out
    }

    /// The topics a topic needs, nearest first: direct ones only, or the
    /// whole chain.
    pub fn chain(&self, topic: &str, whole: bool) -> Vec<ChainStep> {
        let mut steps: Vec<ChainStep> = Vec::new();
        let mut index: HashMap<String, usize> = HashMap::new();
        let mut queue: VecDeque<(String, usize)> = VecDeque::from([(topic.to_string(), 0)]);
        let mut seen: HashSet<String> = HashSet::from([topic.to_string()]);
        while let Some((t, depth)) = queue.pop_front() {
            if depth >= 1 && !whole {
                continue;
            }
            for p in self.effective(&t) {
                if within(&p, topic) || within(topic, &p) {
                    continue;
                }
                match index.get(&p) {
                    Some(&i) => {
                        if !steps[i].needed_by.contains(&t) {
                            steps[i].needed_by.push(t.clone());
                        }
                    }
                    None => {
                        index.insert(p.clone(), steps.len());
                        steps.push(ChainStep {
                            topic: p.clone(),
                            depth: depth + 1,
                            needed_by: vec![t.clone()],
                        });
                    }
                }
                if seen.insert(p.clone()) {
                    queue.push_back((p, depth + 1));
                }
            }
        }
        steps
    }

    /// A topic's own prerequisites and those of the topics it's in.
    pub(crate) fn own_and_inherited(&self, topic: &str) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for t in std::iter::once(topic).chain(ancestors(topic)) {
            for p in self.own.get(t).into_iter().flatten() {
                if !within(p, topic) && !within(topic, p) && !out.contains(p) {
                    out.push(p.clone());
                }
            }
        }
        out
    }

    /// Topics that end up needing themselves (or a topic around or inside
    /// them). What subtopics need isn't counted here: Series in Calculus 2
    /// can need Mechanics, which needs Calculus 1, without a loop.
    pub fn loops(&self, topics: &[String]) -> BTreeSet<String> {
        let mut out = BTreeSet::new();
        for t in topics {
            let mut seen: HashSet<String> = HashSet::new();
            let mut stack = self.own_and_inherited(t);
            while let Some(p) = stack.pop() {
                if within(&p, t) || within(t, &p) {
                    out.insert(t.clone());
                    break;
                }
                if seen.insert(p.clone()) {
                    stack.extend(self.own_and_inherited(&p));
                }
            }
        }
        out
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Dismissed {
    #[serde(default)]
    dismissed: Vec<(String, String)>,
}

impl Vault {
    pub fn topics(&self) -> Result<Topics> {
        Ok(Topics::from_tree(&self.tree()?))
    }

    /// The path of a topic's own note.
    pub fn topic_note(topic: &str) -> String {
        paths::join(topic, &format!("{}.md", paths::file_name(topic)))
    }

    fn topic_doc(&self, topic: &str) -> Option<Document> {
        let text = fs::read_to_string(self.abs(&Vault::topic_note(topic)).ok()?).ok()?;
        Document::parse(&text).ok()
    }

    fn link_list(&self, topic: &str, key: &str, topics: &Topics) -> Vec<LinkRef> {
        let Some(doc) = self.topic_doc(topic) else {
            return Vec::new();
        };
        doc.get_list(key)
            .into_iter()
            .map(|raw| {
                let text = strip_link(&raw).to_string();
                LinkRef {
                    topic: topics.resolve(&text, topic),
                    text,
                }
            })
            .filter(|l| !l.text.is_empty())
            .collect()
    }

    /// Every topic's own prerequisites, resolved.
    pub fn prereqs(&self, topics: &Topics) -> Prereqs {
        let mut own = BTreeMap::new();
        for t in &topics.paths {
            let list: Vec<String> = self
                .link_list(t, PREREQS_KEY, topics)
                .into_iter()
                .filter_map(|l| l.topic)
                .filter(|p| p != t)
                .collect();
            if !list.is_empty() {
                own.insert(t.clone(), list);
            }
        }
        Prereqs { own }
    }

    /// A topic's prerequisites, related topics and the topics that need it.
    pub fn topic_links(&self, topic: &str) -> Result<TopicLinks> {
        let topics = self.topics()?;
        if !topics.contains(topic) {
            return Err(Error::NotFound(topic.to_string()));
        }
        let all = self.prereqs(&topics);
        let prerequisites = self.link_list(topic, PREREQS_KEY, &topics);
        let own: Vec<String> = prerequisites
            .iter()
            .filter_map(|l| l.topic.clone())
            .collect();
        let mut inherited = Vec::new();
        for a in ancestors(topic) {
            for p in all.own.get(a).into_iter().flatten() {
                if !own.contains(p)
                    && !within(p, topic)
                    && !within(topic, p)
                    && !inherited.iter().any(|i: &Inherited| &i.topic == p)
                {
                    inherited.push(Inherited {
                        topic: p.clone(),
                        from: a.to_string(),
                    });
                }
            }
        }
        let needed_by = all
            .own
            .iter()
            .filter(|(t, ps)| !within(t, topic) && ps.iter().any(|p| within(topic, p)))
            .map(|(t, _)| t.clone())
            .collect();
        // Related goes both ways, whichever note it's written in.
        let mut related = self.link_list(topic, RELATED_KEY, &topics);
        for t in &topics.paths {
            if t != topic
                && !related.iter().any(|l| l.topic.as_deref() == Some(t))
                && self
                    .link_list(t, RELATED_KEY, &topics)
                    .iter()
                    .any(|l| l.topic.as_deref() == Some(topic))
            {
                related.push(LinkRef {
                    text: topics.link_text(t),
                    topic: Some(t.clone()),
                });
            }
        }
        Ok(TopicLinks {
            topic: topic.to_string(),
            related,
            prerequisites,
            inherited,
            needed_by,
        })
    }

    /// A topic's prerequisite chain, nearest first.
    pub fn prerequisite_chain(&self, topic: &str, whole: bool) -> Result<Vec<ChainStep>> {
        let topics = self.topics()?;
        Ok(self.prereqs(&topics).chain(topic, whole))
    }

    /// Sets a topic's own prerequisites. Each entry is a topic's path, or a
    /// link kept as written (one that points at no topic yet). Refuses a
    /// topic inside or around this one, and anything that makes a loop.
    pub fn set_prerequisites(&self, topic: &str, list: &[String]) -> Result<TopicLinks> {
        let topics = self.topics()?;
        if !topics.contains(topic) {
            return Err(Error::NotFound(topic.to_string()));
        }
        let name = |t: &str| paths::file_name(t).to_string();
        let mut entries: Vec<String> = Vec::new();
        let mut resolved: Vec<String> = Vec::new();
        for item in list {
            let item = item.trim();
            if item.is_empty() {
                continue;
            }
            let target = if topics.contains(item) {
                Some(item.to_string())
            } else {
                topics.resolve(item, topic)
            };
            if let Some(p) = &target {
                if within(topic, p) {
                    return Err(Error::Refused(format!(
                        "{} can't need {}, because it's inside it.",
                        name(topic),
                        name(p)
                    )));
                }
                if within(p, topic) {
                    return Err(Error::Refused(format!(
                        "{} can't need {}, because {} is part of it.",
                        name(topic),
                        name(p),
                        name(p)
                    )));
                }
                if resolved.contains(p) {
                    continue;
                }
                resolved.push(p.clone());
            }
            let text = if topics.contains(item) {
                topics.link_text(item)
            } else {
                strip_link(item).to_string()
            };
            entries.push(format!("[[{text}]]"));
        }

        // Refuse a prerequisite that would make a loop that wasn't there.
        let mut map = self.prereqs(&topics);
        let before = map.loops(&topics.paths);
        let mut kept: Vec<String> = Vec::new();
        for p in &resolved {
            kept.push(p.clone());
            map.own.insert(topic.to_string(), kept.clone());
            let after = map.loops(&topics.paths);
            if after.difference(&before).next().is_some() {
                return Err(Error::Refused(format!(
                    "{} can't need {}: {} already needs {}, so they would go round in a loop.",
                    name(topic),
                    name(p),
                    name(p),
                    name(topic)
                )));
            }
        }

        self.set_topic_list(topic, PREREQS_KEY, entries)?;
        self.topic_links(topic)
    }

    /// Writes a list property in a topic's note, making the note if needed.
    fn set_topic_list(&self, topic: &str, key: &str, entries: Vec<String>) -> Result<()> {
        let note = Vault::topic_note(topic);
        let abs = self.abs(&note)?;
        let mut doc = match fs::read_to_string(&abs) {
            Ok(text) => Document::parse(&text)?,
            Err(_) if entries.is_empty() => return Ok(()),
            Err(_) => Document {
                body: format!("# {}\n", paths::file_name(topic)),
                ..Default::default()
            },
        };
        if entries.is_empty() {
            doc.remove(key);
        } else {
            doc.set(
                key,
                Value::Sequence(entries.into_iter().map(Value::String).collect()),
            );
        }
        write_atomic(&abs, doc.to_markdown().as_bytes())
    }

    /// Links two topics as related (in the first one's note).
    pub fn add_related(&self, topic: &str, other: &str) -> Result<TopicLinks> {
        let topics = self.topics()?;
        for t in [topic, other] {
            if !topics.contains(t) {
                return Err(Error::NotFound(t.to_string()));
            }
        }
        let current = self.link_list(topic, RELATED_KEY, &topics);
        if !current.iter().any(|l| l.topic.as_deref() == Some(other)) {
            let mut entries: Vec<String> =
                current.iter().map(|l| format!("[[{}]]", l.text)).collect();
            entries.push(format!("[[{}]]", topics.link_text(other)));
            self.set_topic_list(topic, RELATED_KEY, entries)?;
        }
        self.topic_links(topic)
    }

    /// Removes a related link between two topics, from either note.
    pub fn remove_related(&self, topic: &str, other: &str) -> Result<()> {
        let topics = self.topics()?;
        for (a, b) in [(topic, other), (other, topic)] {
            if !topics.contains(a) {
                continue;
            }
            let current = self.link_list(a, RELATED_KEY, &topics);
            if current.iter().any(|l| l.topic.as_deref() == Some(b)) {
                let entries = current
                    .iter()
                    .filter(|l| l.topic.as_deref() != Some(b))
                    .map(|l| format!("[[{}]]", l.text))
                    .collect();
                self.set_topic_list(a, RELATED_KEY, entries)?;
            }
        }
        Ok(())
    }

    fn load_dismissed(&self) -> Dismissed {
        fs::read_to_string(self.app_dir().join(DISMISSED_FILE))
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default()
    }

    /// Pairs of topics whose suggested link was dismissed.
    pub fn dismissed_links(&self) -> HashSet<(String, String)> {
        self.load_dismissed()
            .dismissed
            .into_iter()
            .map(|(a, b)| if a <= b { (a, b) } else { (b, a) })
            .collect()
    }

    /// Stops suggesting a link between two topics.
    pub fn dismiss_link(&self, a: &str, b: &str) -> Result<()> {
        let mut d = self.load_dismissed();
        let pair = if a <= b {
            (a.to_string(), b.to_string())
        } else {
            (b.to_string(), a.to_string())
        };
        if !d.dismissed.contains(&pair) {
            d.dismissed.push(pair);
        }
        let text = serde_json::to_string_pretty(&d).unwrap_or_default();
        write_atomic(&self.app_dir().join(DISMISSED_FILE), text.as_bytes())
    }

    /// Keeps prerequisite and related links, and dismissed suggestions,
    /// pointing at a topic after it moves or is renamed.
    pub(crate) fn topic_links_moved(&self, from: &str, to: &str) -> Result<()> {
        let topics = self.topics()?;
        let old_name = paths::file_name(from);
        let new_name = paths::file_name(to);
        let renamed = old_name != new_name;
        for t in &topics.paths {
            let Some(doc) = self.topic_doc(t) else {
                continue;
            };
            let mut changed = false;
            let mut doc = doc;
            for key in [PREREQS_KEY, RELATED_KEY] {
                let list = doc.get_list(key);
                if list.is_empty() {
                    continue;
                }
                let mut out = Vec::new();
                for raw in &list {
                    let inner = strip_link(raw);
                    let target = inner
                        .split('|')
                        .next()
                        .unwrap_or("")
                        .split('#')
                        .next()
                        .unwrap_or("")
                        .trim();
                    let target = target.strip_suffix(".md").unwrap_or(target);
                    let target_topic = {
                        let (dir, name) = (paths::parent(target), paths::file_name(target));
                        if !dir.is_empty() && paths::file_name(dir) == name {
                            dir
                        } else {
                            target
                        }
                    };
                    let points_here = if target_topic.contains('/') {
                        within(target_topic, from)
                    } else {
                        renamed && target_topic.eq_ignore_ascii_case(old_name)
                    };
                    if points_here {
                        let moved = format!(
                            "{to}{}",
                            &target_topic[from.len().min(target_topic.len())..]
                        );
                        let moved = if target_topic.contains('/') {
                            moved
                        } else {
                            to.to_string()
                        };
                        out.push(format!("[[{}]]", topics.link_text(&moved)));
                        changed = true;
                    } else {
                        out.push(raw.clone());
                    }
                }
                doc.set(
                    key,
                    Value::Sequence(out.into_iter().map(Value::String).collect()),
                );
            }
            if changed {
                let abs = self.abs(&Vault::topic_note(t))?;
                write_atomic(&abs, doc.to_markdown().as_bytes())?;
            }
        }
        let mut d = self.load_dismissed();
        if !d.dismissed.is_empty() {
            let mv = |p: &String| {
                if within(p, from) {
                    format!("{to}{}", &p[from.len()..])
                } else {
                    p.clone()
                }
            };
            d.dismissed = d.dismissed.iter().map(|(a, b)| (mv(a), mv(b))).collect();
            let text = serde_json::to_string_pretty(&d).unwrap_or_default();
            write_atomic(&self.app_dir().join(DISMISSED_FILE), text.as_bytes())?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (tempfile::TempDir, Vault) {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::create(dir.path()).unwrap();
        for (p, n) in [
            ("", "Math"),
            ("Math", "Calculus 1"),
            ("Math", "Calculus 2"),
            ("Math/Calculus 2", "Series"),
            ("Math", "Calculus 3"),
            ("", "Physics"),
            ("Physics", "Mechanics"),
        ] {
            v.create_topic(p, n).unwrap();
        }
        (dir, v)
    }

    #[test]
    fn prerequisites_are_saved_as_properties_and_chain() {
        let (_d, v) = setup();
        v.set_prerequisites("Math/Calculus 2", &["Math/Calculus 1".into()])
            .unwrap();
        v.set_prerequisites("Math/Calculus 3", &["Math/Calculus 2".into()])
            .unwrap();
        let note = v.read_text("Math/Calculus 3/Calculus 3.md").unwrap();
        assert!(
            note.contains("prerequisites:\n- '[[Calculus 2]]'"),
            "{note}"
        );
        // A subtopic needs what its topic needs.
        let links = v.topic_links("Math/Calculus 2/Series").unwrap();
        assert_eq!(links.inherited[0].topic, "Math/Calculus 1");
        // A topic needs what its subtopics need from outside it.
        v.set_prerequisites("Physics/Mechanics", &["Math/Calculus 1".into()])
            .unwrap();
        let chain = v.prerequisite_chain("Physics", true).unwrap();
        assert_eq!(
            chain.iter().map(|s| s.topic.as_str()).collect::<Vec<_>>(),
            ["Math/Calculus 1"]
        );
        let chain = v.prerequisite_chain("Math/Calculus 3", true).unwrap();
        let got: Vec<(&str, usize)> = chain.iter().map(|s| (s.topic.as_str(), s.depth)).collect();
        assert_eq!(got, [("Math/Calculus 2", 1), ("Math/Calculus 1", 2)]);
        let direct = v.prerequisite_chain("Math/Calculus 3", false).unwrap();
        assert_eq!(direct.len(), 1);
        assert_eq!(
            v.topic_links("Math/Calculus 1").unwrap().needed_by,
            ["Math/Calculus 2", "Physics/Mechanics"]
        );
    }

    #[test]
    fn loops_and_nesting_are_refused() {
        let (_d, v) = setup();
        v.set_prerequisites("Math/Calculus 2", &["Math/Calculus 1".into()])
            .unwrap();
        v.set_prerequisites("Math/Calculus 3", &["Math/Calculus 2".into()])
            .unwrap();
        let e = v
            .set_prerequisites("Math/Calculus 1", &["Math/Calculus 3".into()])
            .unwrap_err();
        assert!(e.to_string().contains("loop"), "{e}");
        assert!(v
            .set_prerequisites("Math/Calculus 2", &["Math".into()])
            .is_err());
        assert!(v
            .set_prerequisites("Math/Calculus 2", &["Math/Calculus 2/Series".into()])
            .is_err());
        // Through a subtopic: Series needs Mechanics, so Mechanics can't need Calculus 2.
        v.set_prerequisites("Math/Calculus 2/Series", &["Physics/Mechanics".into()])
            .unwrap();
        assert!(v
            .set_prerequisites("Physics/Mechanics", &["Math/Calculus 2".into()])
            .is_err());
        assert!(v
            .set_prerequisites("Physics/Mechanics", &["Math/Calculus 1".into()])
            .is_ok());
    }

    #[test]
    fn unknown_links_are_kept_and_renames_follow() {
        let (_d, v) = setup();
        v.set_prerequisites(
            "Math/Calculus 2",
            &["Math/Calculus 1".into(), "Chemistry".into()],
        )
        .unwrap();
        let links = v.topic_links("Math/Calculus 2").unwrap();
        assert_eq!(
            links.prerequisites[1],
            LinkRef {
                text: "Chemistry".into(),
                topic: None
            }
        );
        v.add_related("Physics/Mechanics", "Math/Calculus 2")
            .unwrap();
        v.rename("Math/Calculus 1", "Calc 1").unwrap();
        v.move_entry("Math/Calculus 2", "Physics", None).unwrap();
        let links = v.topic_links("Physics/Calculus 2").unwrap();
        assert_eq!(links.prerequisites[0].topic.as_deref(), Some("Math/Calc 1"));
        let mech = v.topic_links("Physics/Mechanics").unwrap();
        assert_eq!(mech.related[0].topic.as_deref(), Some("Physics/Calculus 2"));
        let calc = v.topic_links("Physics/Calculus 2").unwrap();
        assert_eq!(calc.related[0].topic.as_deref(), Some("Physics/Mechanics"));
        v.remove_related("Math/Calculus 2", "Physics/Mechanics")
            .unwrap();
        v.remove_related("Physics/Calculus 2", "Physics/Mechanics")
            .unwrap();
        assert!(v
            .topic_links("Physics/Mechanics")
            .unwrap()
            .related
            .is_empty());
    }

    #[test]
    fn same_names_use_paths() {
        let (_d, v) = setup();
        v.create_topic("Physics", "Series").unwrap();
        v.set_prerequisites("Math/Calculus 3", &["Math/Calculus 2/Series".into()])
            .unwrap();
        let note = v.read_text("Math/Calculus 3/Calculus 3.md").unwrap();
        assert!(
            note.contains("[[Math/Calculus 2/Series/Series|Series]]"),
            "{note}"
        );
        assert_eq!(
            v.topic_links("Math/Calculus 3").unwrap().prerequisites[0]
                .topic
                .as_deref(),
            Some("Math/Calculus 2/Series")
        );
    }
}
