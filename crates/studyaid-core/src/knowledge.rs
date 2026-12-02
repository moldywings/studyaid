//! What the learner has been taught, as ideas: propositions (single claims
//! that stand on their own, like "Speed is distance divided by time") and
//! chains (reasoning that leads from some propositions to another).
//!
//! The cheaper model reads the tutor's teaching (never the learner's
//! words) and, when asked, a topic's notes and PDFs, and writes down the
//! propositions and chains in them. Each new proposition is checked
//! against the topic's existing ones, by the model (it says when one is
//! the same claim as one it was shown) and then here (claims that read the
//! same are merged), so an idea taught twice is one idea with two sources.
//!
//! Everything is kept in `.studyaid/knowledge.json`. The ideas show in the
//! one topic graph as a layer you can turn on, and the tutor reads them to
//! skip what was already taught.

use std::collections::{HashMap, HashSet};
use std::fs;

use chrono::{DateTime, FixedOffset, Local};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::ai::provider::ChatRequest;
use crate::error::IoContext;
use crate::links::within;
use crate::vault::write_atomic;
use crate::{Result, Vault};

const FILE: &str = "knowledge.json";
/// New teaching text needed before ideas are taken from a lesson (about
/// 4,000 tokens).
pub const EXTRACT_AFTER_CHARS: usize = 16_000;
/// The most text read in one go.
pub const MAX_EXTRACT_CHARS: usize = 40_000;
/// Existing ideas shown to the model so it can say which are the same.
const MAX_KNOWN_SHOWN: usize = 150;
/// Claims with at least this share of words in common are the same claim.
const SAME_WORDS: f64 = 0.85;

/// Where an idea came from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    /// The lesson's note, or the note or PDF the idea was read from.
    pub path: String,
    /// "lesson", "note" or "pdf".
    pub kind: String,
    /// The words it came from.
    #[serde(default)]
    pub quote: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Proposition {
    pub id: String,
    pub text: String,
    pub topic: String,
    pub sources: Vec<Source>,
    pub created: DateTime<FixedOffset>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Chain {
    pub id: String,
    /// What the reasoning shows, in a few words.
    pub label: String,
    /// Propositions in order: the last one follows from those before it.
    pub steps: Vec<String>,
    pub topic: String,
    pub sources: Vec<Source>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Knowledge {
    pub propositions: Vec<Proposition>,
    pub chains: Vec<Chain>,
}

/// What came out of one extraction.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Added {
    pub propositions: usize,
    pub merged: usize,
    pub chains: usize,
}

/// One idea the model found.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Found {
    pub text: String,
    #[serde(default)]
    pub quote: String,
    /// The id of a known idea that's the same claim.
    #[serde(default)]
    pub same_as: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct FoundChain {
    pub label: String,
    /// Each step is "n3" (the third new idea, from 1) or a known idea's id.
    pub steps: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct Extracted {
    #[serde(default)]
    pub propositions: Vec<Found>,
    #[serde(default)]
    pub chains: Vec<FoundChain>,
}

fn now() -> DateTime<FixedOffset> {
    Local::now().fixed_offset()
}

fn new_id(prefix: &str) -> String {
    format!(
        "{prefix}{}",
        &uuid::Uuid::new_v4().simple().to_string()[..10]
    )
}

/// The words of a claim, for telling claims apart.
fn words(text: &str) -> Vec<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(String::from)
        .collect()
}

fn alike(a: &str, b: &str) -> bool {
    let (wa, wb) = (words(a), words(b));
    if wa == wb {
        return true;
    }
    let sa: HashSet<&String> = wa.iter().collect();
    let sb: HashSet<&String> = wb.iter().collect();
    if sa.len() < 4 || sb.len() < 4 {
        return false;
    }
    let shared = sa.intersection(&sb).count() as f64;
    shared / sa.union(&sb).count() as f64 >= SAME_WORDS
}

fn add_source(sources: &mut Vec<Source>, s: &Source) {
    if !sources
        .iter()
        .any(|x| x.path == s.path && x.quote == s.quote)
    {
        sources.push(s.clone());
    }
}

impl Knowledge {
    /// The topic's ideas (and its subtopics').
    pub fn in_topic<'a>(&'a self, topic: &'a str) -> impl Iterator<Item = &'a Proposition> + 'a {
        self.propositions
            .iter()
            .filter(move |p| topic.is_empty() || within(&p.topic, topic))
    }

    /// Adds what the model found, merging claims already known.
    pub fn add(&mut self, topic: &str, found: Extracted, source: &Source) -> Added {
        let mut added = Added::default();
        // New idea n (from 1) → its id.
        let mut ids: Vec<String> = Vec::new();
        for f in found.propositions {
            let text = f.text.split_whitespace().collect::<Vec<_>>().join(" ");
            if text.len() < 8 {
                ids.push(String::new());
                continue;
            }
            let src = Source {
                quote: crate::tutor::short(f.quote.trim(), 300),
                ..source.clone()
            };
            let same = self
                .propositions
                .iter_mut()
                .filter(|p| within(&p.topic, topic) || within(topic, &p.topic))
                .find(|p| (!f.same_as.is_empty() && p.id == f.same_as) || alike(&p.text, &text));
            match same {
                Some(p) => {
                    add_source(&mut p.sources, &src);
                    added.merged += 1;
                    ids.push(p.id.clone());
                }
                None => {
                    let id = new_id("p");
                    self.propositions.push(Proposition {
                        id: id.clone(),
                        text,
                        topic: topic.to_string(),
                        sources: vec![src],
                        created: now(),
                    });
                    added.propositions += 1;
                    ids.push(id);
                }
            }
        }
        let known: HashSet<String> = self.propositions.iter().map(|p| p.id.clone()).collect();
        for c in found.chains {
            let steps: Vec<String> = c
                .steps
                .iter()
                .filter_map(|s| {
                    let s = s.trim();
                    match s.strip_prefix('n').and_then(|n| n.parse::<usize>().ok()) {
                        Some(n) => ids
                            .get(n.wrapping_sub(1))
                            .filter(|i| !i.is_empty())
                            .cloned(),
                        None => known.contains(s).then(|| s.to_string()),
                    }
                })
                .fold(Vec::new(), |mut acc, s| {
                    if acc.last() != Some(&s) {
                        acc.push(s);
                    }
                    acc
                });
            if steps.len() < 2 || c.label.trim().is_empty() {
                continue;
            }
            match self.chains.iter_mut().find(|x| x.steps == steps) {
                Some(x) => add_source(&mut x.sources, source),
                None => {
                    self.chains.push(Chain {
                        id: new_id("c"),
                        label: c.label.trim().to_string(),
                        steps,
                        topic: topic.to_string(),
                        sources: vec![source.clone()],
                    });
                    added.chains += 1;
                }
            }
        }
        added
    }

    /// Forgets what came from a source, keeping ideas that other sources
    /// still support.
    pub fn remove_source(&mut self, path: &str) -> usize {
        let before = self.propositions.len();
        for p in &mut self.propositions {
            p.sources.retain(|s| s.path != path);
        }
        self.propositions.retain(|p| !p.sources.is_empty());
        for c in &mut self.chains {
            c.sources.retain(|s| s.path != path);
        }
        self.tidy_chains();
        before - self.propositions.len()
    }

    /// Deletes one idea, and the chains that went through it.
    pub fn remove(&mut self, id: &str) -> bool {
        let before = self.propositions.len() + self.chains.len();
        self.propositions.retain(|p| p.id != id);
        self.chains.retain(|c| c.id != id);
        self.tidy_chains();
        before != self.propositions.len() + self.chains.len()
    }

    fn tidy_chains(&mut self) {
        let ids: HashSet<&String> = self.propositions.iter().map(|p| &p.id).collect();
        self.chains
            .retain(|c| !c.sources.is_empty() && c.steps.iter().all(|s| ids.contains(s)));
    }

    /// Keeps ideas with their topic when it's renamed or moved.
    pub fn topic_moved(&mut self, from: &str, to: &str) {
        let moved = |t: &mut String| {
            if within(t, from) {
                *t = format!("{to}{}", &t[from.len()..]);
            }
        };
        let path_moved = |p: &mut String| {
            if p.starts_with(&format!("{from}/")) {
                *p = format!("{to}{}", &p[from.len()..]);
            }
        };
        for p in &mut self.propositions {
            moved(&mut p.topic);
            p.sources.iter_mut().for_each(|s| path_moved(&mut s.path));
        }
        for c in &mut self.chains {
            moved(&mut c.topic);
            c.sources.iter_mut().for_each(|s| path_moved(&mut s.path));
        }
    }

    /// The topic's ideas and chains as text, for the tutor.
    pub fn describe(&self, topic: &str, query: &str) -> String {
        let q = words(query);
        let mut props: Vec<&Proposition> = self
            .in_topic(topic)
            .filter(|p| q.is_empty() || q.iter().any(|w| words(&p.text).contains(w)))
            .collect();
        if props.is_empty() {
            return if query.is_empty() {
                "No ideas have been recorded for this topic yet.".into()
            } else {
                format!("No recorded ideas match \"{query}\".")
            };
        }
        props.truncate(120);
        let mut out = String::from("Ideas already taught or read (with how often they came up):\n");
        let shown: HashMap<&str, usize> = props
            .iter()
            .enumerate()
            .map(|(i, p)| (p.id.as_str(), i))
            .collect();
        for p in &props {
            out.push_str(&format!("- [{}] {} ({}×)\n", p.id, p.text, p.sources.len()));
        }
        let chains: Vec<&Chain> = self
            .chains
            .iter()
            .filter(|c| c.steps.iter().any(|s| shown.contains_key(s.as_str())))
            .take(40)
            .collect();
        if !chains.is_empty() {
            out.push_str("\nReasoning chains:\n");
            for c in chains {
                out.push_str(&format!("- {}: {}\n", c.label, c.steps.join(" → ")));
            }
        }
        out
    }
}

impl Vault {
    fn knowledge_file(&self) -> std::path::PathBuf {
        self.app_dir().join(FILE)
    }

    pub fn knowledge(&self) -> Knowledge {
        fs::read(self.knowledge_file())
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    pub fn save_knowledge(&self, k: &Knowledge) -> Result<()> {
        let path = self.knowledge_file();
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).at(dir)?;
        }
        let json =
            serde_json::to_vec_pretty(k).map_err(|e| crate::Error::Refused(e.to_string()))?;
        write_atomic(&path, &json)
    }

    /// Adds what was found and saves.
    pub fn add_knowledge(&self, topic: &str, found: Extracted, source: &Source) -> Result<Added> {
        let mut k = self.knowledge();
        let added = k.add(topic, found, source);
        self.save_knowledge(&k)?;
        Ok(added)
    }

    pub(crate) fn knowledge_moved(&self, from: &str, to: &str) -> Result<()> {
        if !self.knowledge_file().exists() {
            return Ok(());
        }
        let mut k = self.knowledge();
        k.topic_moved(from, to);
        self.save_knowledge(&k)
    }

    /// The text of a topic's notes and PDFs, for taking ideas from: its own
    /// note first, then the rest, up to [`MAX_EXTRACT_CHARS`].
    pub fn extract_material(&self, topic: &str) -> String {
        let mut out = String::new();
        for m in self.material(topic) {
            if out.len() >= MAX_EXTRACT_CHARS {
                break;
            }
            let text = match m.kind.as_str() {
                "pdf" => self.pdf_text(&m.path).map(|p| {
                    let pages = m
                        .range
                        .as_deref()
                        .map(|r| crate::look::page_list(r, p.len()))
                        .unwrap_or_else(|| (0..p.len()).collect());
                    pages
                        .iter()
                        .filter_map(|i| p.get(*i))
                        .cloned()
                        .collect::<Vec<_>>()
                        .join("\n")
                }),
                _ => self.read_text(&m.path).ok(),
            };
            if let Some(t) = text.filter(|t| !t.trim().is_empty()) {
                out.push_str(&format!("\n\n## From {}\n{}", m.path, t.trim()));
            }
        }
        out.chars().take(MAX_EXTRACT_CHARS).collect()
    }
}

const SYSTEM: &str = r#"You record the ideas a student has been taught, as a knowledge graph.

Read the text and write down its propositions: single claims that stand on their own and are worth knowing, each one plain sentence with no "it" or "this" pointing outside it (like "Acceleration is the rate of change of velocity." or "In metaphase, chromosomes line up at the cell's equator."). Use the text's own terms and LaTeX between $...$ for math. Leave out examples that are only examples, questions, praise, instructions to the student, and anything the text doesn't claim. 3 to 25 propositions; fewer is fine for short text. "quote" is the few words of the text it comes from.

You are shown ideas already recorded for this topic, each with an id. When a proposition makes the same claim as one of them (even in other words), give that id in "same_as"; otherwise leave it empty. Don't record a claim twice.

Then write down the reasoning chains the text makes: where some claims lead to another ("because", "so", "therefore", derivations, cause and effect). Each chain has a short "label" (what it shows) and "steps" in order, the conclusion last, each step either "n1", "n2"… (the propositions you wrote, counted from 1) or a recorded idea's id. Only chains the text actually argues.

Answer with JSON only:
{"propositions": [{"text": "...", "quote": "...", "same_as": ""}], "chains": [{"label": "...", "steps": ["n1", "n2"]}]}"#;

fn schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "propositions": {"type": "array", "items": {
                "type": "object",
                "properties": {"text": {"type": "string"}, "quote": {"type": "string"}, "same_as": {"type": "string"}},
                "required": ["text", "quote", "same_as"],
                "additionalProperties": false
            }},
            "chains": {"type": "array", "items": {
                "type": "object",
                "properties": {"label": {"type": "string"}, "steps": {"type": "array", "items": {"type": "string"}}},
                "required": ["label", "steps"],
                "additionalProperties": false
            }}
        },
        "required": ["propositions", "chains"],
        "additionalProperties": false
    })
}

/// The request that takes ideas from `text`, given what's known.
pub fn request(k: &Knowledge, topic: &str, text: &str) -> ChatRequest {
    let mut known = String::new();
    let mut shown: Vec<&Proposition> = k.in_topic(topic).collect();
    // The newest ones are the likeliest to come up again.
    shown.sort_by_key(|p| std::cmp::Reverse(p.created));
    for p in shown.into_iter().take(MAX_KNOWN_SHOWN) {
        known.push_str(&format!("[{}] {}\n", p.id, p.text));
    }
    if known.is_empty() {
        known.push_str("(none yet)\n");
    }
    let text: String = text.trim().chars().take(MAX_EXTRACT_CHARS).collect();
    ChatRequest {
        system: SYSTEM.into(),
        user: format!(
            "Topic: {topic}\n\n<recorded>\n{known}</recorded>\n\n<text>\n{text}\n</text>"
        ),
        max_tokens: 4_000,
        json_schema: Some(schema()),
        quick: true,
        images: vec![],
    }
}

pub fn parse(text: &str) -> std::result::Result<Extracted, String> {
    let t = text.trim();
    let t = t
        .strip_prefix("```json")
        .or_else(|| t.strip_prefix("```"))
        .map(|r| r.trim_end().trim_end_matches("```"))
        .unwrap_or(t);
    let start = t.find('{').ok_or("The answer had no ideas in it.")?;
    let end = t.rfind('}').ok_or("The answer had no ideas in it.")?;
    serde_json::from_str(&t[start..=end]).map_err(|_| "The ideas couldn't be read.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn src(path: &str) -> Source {
        Source {
            path: path.into(),
            kind: "lesson".into(),
            quote: String::new(),
        }
    }

    fn found(text: &str, same_as: &str) -> Found {
        Found {
            text: text.into(),
            quote: text.into(),
            same_as: same_as.into(),
        }
    }

    #[test]
    fn ideas_merge_and_chain() {
        let mut k = Knowledge::default();
        let a = k.add(
            "Physics/Motion",
            Extracted {
                propositions: vec![
                    found("Velocity is speed with a direction.", ""),
                    found("Acceleration is the rate of change of velocity.", ""),
                    found("A car turning at constant speed is accelerating.", ""),
                ],
                chains: vec![FoundChain {
                    label: "Turning is accelerating".into(),
                    steps: vec!["n1".into(), "n2".into(), "n3".into()],
                }],
            },
            &src("Physics/Motion/Lessons/a.md"),
        );
        assert_eq!(
            a,
            Added {
                propositions: 3,
                merged: 0,
                chains: 1
            }
        );
        let vel = k.propositions[0].id.clone();
        // Taught again: the model names one, the other reads the same.
        let b = k.add(
            "Physics/Motion",
            Extracted {
                propositions: vec![
                    found("Velocity means speed together with direction.", &vel),
                    found("acceleration is the rate of change of velocity", ""),
                    found("Jerk is the rate of change of acceleration.", ""),
                ],
                chains: vec![FoundChain {
                    label: "x".into(),
                    steps: vec!["n1".into(), "n2".into(), "n3".into(), "nope".into()],
                }],
            },
            &src("Physics/Motion/Lessons/b.md"),
        );
        assert_eq!(
            b,
            Added {
                propositions: 1,
                merged: 2,
                chains: 1
            }
        );
        assert_eq!(k.propositions.len(), 4);
        assert_eq!(k.propositions[0].sources.len(), 2);
        assert!(k.describe("Physics", "").contains("(2×)"));
        assert!(k.describe("Physics", "jerk").contains("Jerk"));
        assert!(!k.describe("Physics", "jerk").contains("Velocity"));

        // Forgetting lesson a keeps what b supports.
        assert_eq!(k.remove_source("Physics/Motion/Lessons/a.md"), 1);
        assert_eq!(k.propositions.len(), 3);
        assert_eq!(k.chains.len(), 1);
        k.topic_moved("Physics", "Science/Physics");
        assert!(k
            .propositions
            .iter()
            .all(|p| p.topic == "Science/Physics/Motion"));
        assert_eq!(
            k.propositions[0].sources[0].path,
            "Science/Physics/Motion/Lessons/b.md"
        );
        let id = k.propositions[0].id.clone();
        assert!(k.remove(&id));
        assert!(k.chains.is_empty());
    }

    #[test]
    fn answers_parse() {
        let e = parse("```json\n{\"propositions\": [{\"text\": \"a b c d\", \"quote\": \"q\", \"same_as\": \"\"}], \"chains\": []}\n```").unwrap();
        assert_eq!(e.propositions.len(), 1);
        assert!(parse("no").is_err());
    }

    #[test]
    fn saved_in_the_vault() {
        let t = tempfile::tempdir().unwrap();
        let v = Vault::create(t.path()).unwrap();
        v.create_topic("", "Bio").unwrap();
        v.write_note("Bio/Bio.md", "# Bio\n\nCells divide by mitosis.")
            .unwrap();
        assert!(v.extract_material("Bio").contains("Cells divide"));
        let added = v
            .add_knowledge(
                "Bio",
                Extracted {
                    propositions: vec![found("Cells divide by mitosis.", "")],
                    chains: vec![],
                },
                &src("Bio/Bio.md"),
            )
            .unwrap();
        assert_eq!(added.propositions, 1);
        assert_eq!(v.knowledge().propositions.len(), 1);
        let r = request(&v.knowledge(), "Bio", "text");
        assert!(r.user.contains("Cells divide by mitosis."));
    }
}
