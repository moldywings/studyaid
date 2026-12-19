//! The topic graph: every topic (and, if asked, every note and PDF) with
//! the lines between them. Lines come from `[[links]]` in notes, cards and
//! questions, from topics being inside one another, and from the
//! prerequisites and related topics kept in topic notes.
//!
//! Suggested links are worked out here too, on the computer and without
//! AI: each topic's material is compared word by word (TF-IDF), and topics
//! that talk about the same things but aren't linked yet are suggested,
//! with the words they share as the reason.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;

use serde::Serialize;
use serde_yaml::Value;

use crate::exams::EXAMS_DIR;
use crate::frontmatter::Document;
use crate::links::{within, Topics, PREREQS_KEY, RELATED_KEY};
use crate::vault::{extension, Vault, ATTACHMENTS_DIR, CARDS_DIR, QUESTIONS_DIR};
use crate::{paths, Result};

/// The most text read from one topic for suggestions.
const MAX_TOPIC_TEXT: usize = 150_000;
/// Topics with fewer words than this get no suggestions.
const MIN_WORDS: usize = 15;
const MIN_SCORE: f64 = 0.1;
const SUGGESTIONS_PER_TOPIC: usize = 3;
const MAX_SUGGESTIONS: usize = 80;
/// Words kept per topic when comparing topics.
const MAX_TERMS: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum GraphNodeKind {
    Topic,
    Note,
    File,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphNode {
    /// The topic's or file's path.
    pub id: String,
    pub name: String,
    pub kind: GraphNodeKind,
    /// The top-level subject it's in (for colors).
    pub subject: String,
    /// The topic it's directly in, if any.
    pub parent: Option<String>,
    /// How much material it holds: notes, files, cards and questions.
    pub size: usize,
    /// A topic marked to show as a circle around what's inside it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub circle: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EdgeKind {
    /// A topic inside another, or a note in its topic.
    Parent,
    /// A `[[link]]` in a note, card or question.
    Link,
    /// Topics linked as related (an accepted suggestion, or by hand).
    Related,
    /// From a prerequisite to the topic that needs it.
    Prerequisite,
    /// Suggested by comparing the topics' material; not a link yet.
    Suggested,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphEdge {
    pub source: String,
    pub target: String,
    pub kind: EdgeKind,
    /// How many links make up this line.
    pub weight: usize,
    /// For a suggestion: words both topics use a lot.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub shared: Vec<String>,
    /// For a suggestion: how alike the topics are, 0 to 1.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Graph {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
}

/// What a file is, for the graph.
#[derive(PartialEq)]
enum Role {
    TopicNote,
    Note,
    Pdf,
    Card,
    Question,
    Exam,
    Other,
}

impl Vault {
    /// The graph of topics, with notes and PDFs as their own dots when
    /// `with_notes` is set, and suggested links.
    pub fn graph(&self, with_notes: bool) -> Result<Graph> {
        let tree = self.tree()?;
        let topics = Topics::from_tree(&tree);
        let prereqs = self.prereqs(&topics);
        let circles = self.circle_topics();
        let subject = |p: &str| p.split('/').next().unwrap_or(p).to_string();

        let mut nodes: Vec<GraphNode> = topics
            .paths
            .iter()
            .map(|t| GraphNode {
                id: t.clone(),
                name: paths::file_name(t).to_string(),
                kind: GraphNodeKind::Topic,
                subject: subject(t),
                parent: Some(paths::parent(t).to_string()).filter(|p| !p.is_empty()),
                size: 0,
                circle: circles.contains(t),
            })
            .collect();
        let mut index: HashMap<String, usize> = nodes
            .iter()
            .enumerate()
            .map(|(i, n)| (n.id.clone(), i))
            .collect();

        // Every file, by the topic it's in.
        let files = self.all_files();
        let topic_of = |file: &str| -> Option<String> {
            let mut dir = paths::parent(file);
            loop {
                if dir.is_empty() {
                    return None;
                }
                if topics.contains(dir) {
                    return Some(dir.to_string());
                }
                dir = paths::parent(dir);
            }
        };
        let role_of = |file: &str, topic: Option<&str>| -> Role {
            let rest = match topic {
                Some(t) => &file[t.len() + 1..],
                None => file,
            };
            let first = rest.split('/').next().unwrap_or("");
            let ext = extension(file);
            if rest.contains('/') {
                return match first {
                    CARDS_DIR if ext == "md" => Role::Card,
                    QUESTIONS_DIR if ext == "md" => Role::Question,
                    EXAMS_DIR => Role::Exam,
                    ATTACHMENTS_DIR => Role::Other,
                    _ if ext == "md" => Role::Note,
                    _ if ext == "pdf" => Role::Pdf,
                    _ => Role::Other,
                };
            }
            match (topic, ext.as_str()) {
                (Some(t), "md") if rest == format!("{}.md", paths::file_name(t)) => Role::TopicNote,
                (_, "md") => Role::Note,
                (_, "pdf") => Role::Pdf,
                _ => Role::Other,
            }
        };

        // Files by name, for resolving links.
        let mut by_name: HashMap<String, Vec<String>> = HashMap::new();
        for f in &files {
            let lower = f.to_lowercase();
            let name = paths::file_name(&lower).to_string();
            if let Some(stem) = name.strip_suffix(".md") {
                by_name.entry(stem.to_string()).or_default().push(f.clone());
            }
            by_name.entry(name).or_default().push(f.clone());
        }
        let resolve_file = |target: &str, from: &str| -> Option<String> {
            let t = target.trim().trim_matches('/').to_lowercase();
            if t.is_empty() {
                return None;
            }
            let name = paths::file_name(&t);
            let dir = paths::parent(&t);
            by_name
                .get(name)?
                .iter()
                .filter(|f| {
                    dir.is_empty() || {
                        let fl = f.to_lowercase();
                        let want = if extension(&t).is_empty() {
                            format!("{t}.md")
                        } else {
                            t.clone()
                        };
                        fl == want || fl.ends_with(&format!("/{want}"))
                    }
                })
                .min_by_key(|f| {
                    (
                        folder_distance(paths::parent(from), paths::parent(f)),
                        f.len(),
                        (*f).clone(),
                    )
                })
                .cloned()
        };

        let mut texts: BTreeMap<String, String> = BTreeMap::new();
        let mut raw_links: Vec<(String, String)> = Vec::new();
        let mut related: Vec<(String, String)> = Vec::new();
        let mut file_nodes: HashMap<String, String> = HashMap::new();

        for f in &files {
            let topic = topic_of(f);
            let role = role_of(f, topic.as_deref());
            if let Some(t) = &topic {
                let attachment = f[t.len() + 1..].starts_with(&format!("{ATTACHMENTS_DIR}/"));
                if role != Role::TopicNote && !attachment {
                    nodes[index[t]].size += 1;
                }
            }
            if with_notes && matches!(role, Role::Note | Role::Pdf) {
                let i = nodes.len();
                index.insert(f.clone(), i);
                file_nodes.insert(f.clone(), f.clone());
                nodes.push(GraphNode {
                    id: f.clone(),
                    name: if role == Role::Note {
                        paths::file_name(f).trim_end_matches(".md").to_string()
                    } else {
                        paths::file_name(f).to_string()
                    },
                    kind: if role == Role::Note {
                        GraphNodeKind::Note
                    } else {
                        GraphNodeKind::File
                    },
                    subject: subject(f),
                    parent: topic.clone(),
                    size: 1,
                    circle: false,
                });
            }
            let text_budget = |texts: &BTreeMap<String, String>, t: &str| {
                MAX_TOPIC_TEXT.saturating_sub(texts.get(t).map_or(0, |s| s.len()))
            };
            match role {
                Role::Pdf => {
                    if let Some(t) = &topic {
                        let left = text_budget(&texts, t);
                        if left > 0 {
                            if let Some(pages) = self.pdf_text(f) {
                                let all = pages.join("\n");
                                let cut: String = all.chars().take(left).collect();
                                let e = texts.entry(t.clone()).or_default();
                                e.push('\n');
                                e.push_str(&cut);
                            }
                        }
                    }
                }
                Role::Note | Role::TopicNote | Role::Card | Role::Question | Role::Exam
                    if extension(f) == "md" =>
                {
                    let Ok(text) = fs::read_to_string(self.abs(f)?) else {
                        continue;
                    };
                    let doc = Document::parse(&text).unwrap_or(Document {
                        props: Default::default(),
                        body: text.clone(),
                    });
                    let mut found = Vec::new();
                    wikilinks(&strip_code(&doc.body), &mut found);
                    for (k, v) in &doc.props {
                        let key = k.as_str().unwrap_or("");
                        if role == Role::TopicNote && (key == PREREQS_KEY || key == RELATED_KEY) {
                            if key == RELATED_KEY {
                                let mut rel = Vec::new();
                                value_links(v, &mut rel);
                                for r in rel {
                                    if let (Some(t), Some(o)) =
                                        (&topic, topics.resolve(&r, topic.as_deref().unwrap_or("")))
                                    {
                                        related.push((t.clone(), o));
                                    }
                                }
                            }
                            continue;
                        }
                        value_links(v, &mut found);
                    }
                    for l in found {
                        raw_links.push((f.clone(), l));
                    }
                    if let Some(t) = &topic {
                        let left = text_budget(&texts, t);
                        if left > 0 {
                            let cut: String = doc.body.chars().take(left).collect();
                            let e = texts.entry(t.clone()).or_default();
                            e.push('\n');
                            e.push_str(&cut);
                        }
                    }
                }
                _ => {}
            }
        }

        // The dot a file stands for: its own, or its topic's.
        let dot_for = |file: &str| -> Option<String> {
            if file_nodes.contains_key(file) {
                return Some(file.to_string());
            }
            topic_of(file)
        };

        let mut edges: BTreeMap<(String, String, EdgeKind), usize> = BTreeMap::new();
        let add = |a: &str,
                   b: &str,
                   kind: EdgeKind,
                   edges: &mut BTreeMap<(String, String, EdgeKind), usize>| {
            if a == b {
                return;
            }
            let key = if kind == EdgeKind::Prerequisite || a < b {
                (a.to_string(), b.to_string(), kind)
            } else {
                (b.to_string(), a.to_string(), kind)
            };
            *edges.entry(key).or_insert(0) += 1;
        };
        for n in &nodes {
            if let Some(p) = &n.parent {
                add(p, &n.id, EdgeKind::Parent, &mut edges);
            }
        }
        for (from, target) in &raw_links {
            let target = target
                .split('|')
                .next()
                .unwrap_or("")
                .split('#')
                .next()
                .unwrap_or("")
                .trim();
            if target.is_empty() {
                continue;
            }
            let to = resolve_file(target, from)
                .and_then(|f| dot_for(&f))
                .or_else(|| topics.resolve(target, paths::parent(from)));
            let (Some(src), Some(dst)) = (dot_for(from), to) else {
                continue;
            };
            // A topic's link to its own subtopic is already a line.
            if (paths::parent(&dst) == src || paths::parent(&src) == dst)
                && topics.contains(&src)
                && topics.contains(&dst)
            {
                continue;
            }
            add(&src, &dst, EdgeKind::Link, &mut edges);
        }
        for (a, b) in &related {
            add(a, b, EdgeKind::Related, &mut edges);
        }
        for (t, ps) in &prereqs.own {
            for p in ps {
                add(p, t, EdgeKind::Prerequisite, &mut edges);
            }
        }

        // Topics already connected, which aren't suggested again.
        let mut connected: HashSet<(String, String)> = HashSet::new();
        for (a, b, _) in edges.keys() {
            let (ta, tb) = (
                topic_or_self(a, &topics, &topic_of),
                topic_or_self(b, &topics, &topic_of),
            );
            connected.insert(pair(&ta, &tb));
        }
        let dismissed = self.dismissed_links();
        let suggestions = suggest(&texts, &topics, |a, b| {
            within(a, b)
                || within(b, a)
                || connected.contains(&pair(a, b))
                || dismissed.contains(&pair(a, b))
        });

        let mut out: Vec<GraphEdge> = edges
            .into_iter()
            .map(|((source, target, kind), weight)| GraphEdge {
                source,
                target,
                kind,
                weight,
                shared: Vec::new(),
                score: None,
            })
            .collect();
        out.extend(suggestions);
        Ok(Graph { nodes, edges: out })
    }

    /// Only the suggested links, best first.
    pub fn link_suggestions(&self) -> Result<Vec<GraphEdge>> {
        let mut s: Vec<GraphEdge> = self
            .graph(false)?
            .edges
            .into_iter()
            .filter(|e| e.kind == EdgeKind::Suggested)
            .collect();
        s.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        Ok(s)
    }
}

fn topic_or_self(id: &str, topics: &Topics, topic_of: &dyn Fn(&str) -> Option<String>) -> String {
    if topics.contains(id) {
        id.to_string()
    } else {
        topic_of(id).unwrap_or_else(|| id.to_string())
    }
}

fn pair(a: &str, b: &str) -> (String, String) {
    if a <= b {
        (a.to_string(), b.to_string())
    } else {
        (b.to_string(), a.to_string())
    }
}

fn folder_distance(a: &str, b: &str) -> usize {
    let x: Vec<&str> = a.split('/').filter(|s| !s.is_empty()).collect();
    let y: Vec<&str> = b.split('/').filter(|s| !s.is_empty()).collect();
    let common = x.iter().zip(&y).take_while(|(p, q)| p == q).count();
    (x.len() - common) + (y.len() - common)
}

/// Text without fenced code blocks or inline code, where `[[` isn't a link.
fn strip_code(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut fenced = false;
    for line in text.lines() {
        if line.trim_start().starts_with("```") {
            fenced = !fenced;
            continue;
        }
        if fenced {
            continue;
        }
        let mut in_code = false;
        for c in line.chars() {
            if c == '`' {
                in_code = !in_code;
            } else if !in_code {
                out.push(c);
            }
        }
        out.push('\n');
    }
    out
}

/// The targets of `[[links]]` and `![[embeds]]` in some text.
pub fn wikilinks(text: &str, out: &mut Vec<String>) {
    let mut rest = text;
    while let Some(i) = rest.find("[[") {
        let after = &rest[i + 2..];
        let Some(j) = after.find("]]") else { break };
        let inner = &after[..j];
        if !inner.contains('\n') && !inner.trim().is_empty() {
            out.push(inner.trim().to_string());
        }
        rest = &after[j + 2..];
    }
}

fn value_links(v: &Value, out: &mut Vec<String>) {
    match v {
        Value::String(s) => wikilinks(s, out),
        Value::Sequence(items) => items.iter().for_each(|x| value_links(x, out)),
        Value::Mapping(m) => m.values().for_each(|x| value_links(x, out)),
        _ => {}
    }
}

const STOPWORDS: &[&str] = &[
    "the",
    "and",
    "for",
    "are",
    "but",
    "not",
    "you",
    "all",
    "any",
    "can",
    "had",
    "her",
    "was",
    "one",
    "our",
    "out",
    "has",
    "have",
    "his",
    "how",
    "its",
    "may",
    "new",
    "now",
    "old",
    "see",
    "two",
    "way",
    "who",
    "did",
    "get",
    "let",
    "say",
    "she",
    "too",
    "use",
    "that",
    "with",
    "this",
    "from",
    "they",
    "will",
    "would",
    "there",
    "their",
    "what",
    "about",
    "which",
    "when",
    "make",
    "like",
    "time",
    "just",
    "him",
    "know",
    "take",
    "into",
    "year",
    "your",
    "some",
    "could",
    "them",
    "than",
    "then",
    "look",
    "only",
    "come",
    "over",
    "also",
    "back",
    "after",
    "first",
    "well",
    "even",
    "want",
    "because",
    "these",
    "give",
    "most",
    "each",
    "where",
    "more",
    "other",
    "such",
    "very",
    "been",
    "were",
    "does",
    "done",
    "here",
    "many",
    "much",
    "same",
    "both",
    "should",
    "used",
    "using",
    "uses",
    "between",
    "through",
    "while",
    "being",
    "those",
    "under",
    "upon",
    "within",
    "without",
    "into",
    "onto",
    "than",
    "then",
    "thus",
    "therefore",
    "however",
    "example",
    "examples",
    "note",
    "notes",
    "page",
    "pages",
    "question",
    "questions",
    "answer",
    "answers",
    "true",
    "false",
    "type",
    "card",
    "flashcard",
    "topic",
    "source",
    "created",
    "interval",
    "ease",
    "reps",
    "lapses",
    "due",
    "last",
    "reviewed",
    "kind",
    "choices",
    "correct",
    "explanation",
    "variables",
    "conditions",
    "decimals",
    "unit",
    "covers",
    "number",
    "short",
    "multiple",
    "choice",
    "fill",
    "blank",
    "template",
    "id",
    "md",
    "pdf",
    "png",
    "jpg",
    "http",
    "https",
    "www",
    "com",
    "html",
    "lecture",
    "chapter",
    "section",
    "exam",
    "exams",
    "test",
    "quiz",
    "homework",
    "find",
    "show",
    "write",
    "given",
    "using",
    "which",
    "what",
    "why",
    "who",
    "whom",
    "whose",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "per",
    "via",
    "etc",
    "yes",
    "every",
    "less",
    "least",
    "own",
    "part",
];

fn stopwords() -> &'static HashSet<&'static str> {
    static SET: std::sync::OnceLock<HashSet<&'static str>> = std::sync::OnceLock::new();
    SET.get_or_init(|| STOPWORDS.iter().copied().collect())
}

/// Counts the words worth comparing in some text into `counts`, by their
/// number in `vocab`.
fn count_words(
    text: &str,
    weight: f64,
    vocab: &mut HashMap<String, u32>,
    counts: &mut HashMap<u32, f64>,
) -> usize {
    let stop = stopwords();
    let mut n = 0;
    let mut lower = String::new();
    for w in text.split(|c: char| !c.is_alphanumeric()) {
        if w.len() < 3 || w.chars().count() < 3 || w.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        lower.clear();
        lower.extend(w.chars().flat_map(char::to_lowercase));
        if stop.contains(lower.as_str()) {
            continue;
        }
        let next = vocab.len() as u32;
        let id = match vocab.get(lower.as_str()) {
            Some(&id) => id,
            None => {
                vocab.insert(lower.clone(), next);
                next
            }
        };
        *counts.entry(id).or_default() += weight;
        n += 1;
    }
    n
}

/// Topics whose material is alike but that aren't linked yet.
fn suggest(
    texts: &BTreeMap<String, String>,
    topics: &Topics,
    skip: impl Fn(&str, &str) -> bool,
) -> Vec<GraphEdge> {
    // Word counts per topic; the topic's name counts extra.
    let mut vocab: HashMap<String, u32> = HashMap::new();
    let mut counts: Vec<(&String, HashMap<u32, f64>)> = Vec::new();
    for t in &topics.paths {
        let body = texts.get(t).map(String::as_str).unwrap_or("");
        let mut c = HashMap::new();
        if count_words(body, 1.0, &mut vocab, &mut c) < MIN_WORDS {
            continue;
        }
        count_words(paths::file_name(t), 3.0, &mut vocab, &mut c);
        counts.push((t, c));
    }
    if counts.len() < 2 {
        return Vec::new();
    }
    let n = counts.len() as f64;
    let mut df: HashMap<u32, f64> = HashMap::new();
    for (_, c) in &counts {
        for w in c.keys() {
            *df.entry(*w).or_default() += 1.0;
        }
    }
    // Weighted words per topic (TF-IDF), keeping each topic's most telling
    // ones. A word in only one topic can't link it to another.
    let vectors: Vec<(&String, HashMap<u32, f64>)> = counts
        .into_iter()
        .map(|(t, c)| {
            let mut v: Vec<(u32, f64)> = c
                .into_iter()
                .filter(|(w, _)| df[w] > 1.0 || n <= 2.0)
                .map(|(w, tf)| (w, (1.0 + tf.ln()) * ((n + 1.0) / df[&w]).ln()))
                .filter(|(_, x)| *x > 0.0)
                .collect();
            if v.len() > MAX_TERMS {
                v.sort_by(|a, b| {
                    b.1.partial_cmp(&a.1)
                        .unwrap_or(std::cmp::Ordering::Equal)
                        .then(a.0.cmp(&b.0))
                });
                v.truncate(MAX_TERMS);
            }
            let norm = v.iter().map(|(_, x)| x * x).sum::<f64>().sqrt();
            (
                t,
                v.into_iter()
                    .map(|(w, x)| (w, if norm > 0.0 { x / norm } else { x }))
                    .collect(),
            )
        })
        .collect();

    // Scores through an index of which topics use each word, so only
    // topics that share words are compared.
    let mut postings: HashMap<u32, Vec<(usize, f64)>> = HashMap::new();
    for (i, (_, v)) in vectors.iter().enumerate() {
        for (w, x) in v {
            postings.entry(*w).or_default().push((i, *x));
        }
    }
    let mut scores: Vec<HashMap<usize, f64>> = vec![HashMap::new(); vectors.len()];
    for list in postings.values() {
        for (a, &(i, x)) in list.iter().enumerate() {
            for &(j, y) in &list[a + 1..] {
                let (lo, hi) = if i < j { (i, j) } else { (j, i) };
                *scores[lo].entry(hi).or_default() += x * y;
            }
        }
    }
    let mut found: Vec<(f64, usize, usize)> = scores
        .iter()
        .enumerate()
        .flat_map(|(i, row)| {
            row.iter()
                .filter(|(_, s)| **s >= MIN_SCORE)
                .map(move |(&j, &s)| (s, i, j))
        })
        .collect();
    // Best first, the same order every time.
    found.sort_by(|p, q| {
        q.0.partial_cmp(&p.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| (p.1, p.2).cmp(&(q.1, q.2)))
    });

    let words: HashMap<u32, &str> = vocab.iter().map(|(w, id)| (*id, w.as_str())).collect();
    let mut per_topic: HashMap<usize, usize> = HashMap::new();
    let mut out = Vec::new();
    for (score, i, j) in found {
        if out.len() >= MAX_SUGGESTIONS {
            break;
        }
        let full = |k: usize| per_topic.get(&k).copied().unwrap_or(0) >= SUGGESTIONS_PER_TOPIC;
        let ((a, va), (b, vb)) = (&vectors[i], &vectors[j]);
        if full(i) || full(j) || skip(a, b) {
            continue;
        }
        // The reason: the words that count most in both.
        let mut shared: Vec<(f64, &str)> = va
            .iter()
            .filter_map(|(w, x)| vb.get(w).map(|y| (x.min(*y), words[w])))
            .collect();
        if shared.len() < 2 {
            continue;
        }
        shared.sort_by(|p, q| {
            q.0.partial_cmp(&p.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| p.1.cmp(q.1))
        });
        *per_topic.entry(i).or_default() += 1;
        *per_topic.entry(j).or_default() += 1;
        out.push(GraphEdge {
            source: (*a).clone(),
            target: (*b).clone(),
            kind: EdgeKind::Suggested,
            weight: 1,
            shared: shared.iter().take(4).map(|(_, w)| w.to_string()).collect(),
            score: Some((score * 100.0).round() / 100.0),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (tempfile::TempDir, Vault) {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::create(dir.path()).unwrap();
        for (p, n) in [
            ("", "Biology"),
            ("Biology", "Cells"),
            ("Biology", "Genetics"),
            ("", "Chemistry"),
            ("Chemistry", "Molecules"),
            ("", "Art"),
        ] {
            v.create_topic(p, n).unwrap();
        }
        v.write_note(
            "Biology/Cells/Cells.md",
            "# Cells\n\nCells hold DNA in the nucleus. Proteins are built by ribosomes. See [[Molecules]] and [[Genetics/Inheritance]].\n```\n[[Not a link]]\n```\n",
        )
        .unwrap();
        v.write_note(
            "Biology/Genetics/Inheritance.md",
            "# Inheritance\n\nGenes are stretches of DNA. DNA is copied before division, and proteins read genes. Mutations change DNA bases; nucleotide bases pair up. Chromosomes carry genes.\n",
        )
        .unwrap();
        v.write_note(
            "Chemistry/Molecules/Molecules.md",
            "# Molecules\n\nAtoms bond into molecules: water, carbon, nucleotide bases and amino acids. DNA is a polymer of nucleotide bases, and proteins are polymers of amino acids. Chromosomes are DNA wound on proteins. Bonds hold genes together.\n",
        )
        .unwrap();
        v.write_note("Art/Art.md", "# Art\n\nPainting, color, perspective, sculpture, brush strokes, canvas, galleries, museums, portraits, landscapes, light, shadow and composition.\n").unwrap();
        (dir, v)
    }

    #[test]
    fn links_inside_and_prerequisites_make_lines() {
        let (_d, v) = setup();
        v.set_prerequisites("Biology/Genetics", &["Biology/Cells".into()])
            .unwrap();
        let g = v.graph(false).unwrap();
        let has = |a: &str, b: &str, k: EdgeKind| {
            g.edges
                .iter()
                .any(|e| e.source == a && e.target == b && e.kind == k)
        };
        assert!(has("Biology", "Biology/Cells", EdgeKind::Parent));
        assert!(has("Biology/Cells", "Chemistry/Molecules", EdgeKind::Link));
        assert!(has("Biology/Cells", "Biology/Genetics", EdgeKind::Link));
        assert!(has(
            "Biology/Cells",
            "Biology/Genetics",
            EdgeKind::Prerequisite
        ));
        assert!(!g.edges.iter().any(|e| e.target.contains("Not a link")));
        let genetics = g.nodes.iter().find(|n| n.id == "Biology/Genetics").unwrap();
        assert_eq!(genetics.size, 1);

        let g = v.graph(true).unwrap();
        assert!(g
            .nodes
            .iter()
            .any(|n| n.id == "Biology/Genetics/Inheritance.md" && n.kind == GraphNodeKind::Note));
        assert!(g.edges.iter().any(|e| e.source == "Biology/Cells"
            && e.target == "Biology/Genetics/Inheritance.md"
            && e.kind == EdgeKind::Link));
    }

    #[test]
    fn alike_topics_are_suggested_until_linked_or_dismissed() {
        let (_d, v) = setup();
        let s = v.link_suggestions().unwrap();
        let found = s
            .iter()
            .find(|e| e.source == "Biology/Genetics" && e.target == "Chemistry/Molecules");
        let found = found.unwrap_or_else(|| panic!("{s:?}"));
        assert!(
            found.shared.contains(&"dna".to_string()),
            "{:?}",
            found.shared
        );
        assert!(!s.iter().any(|e| e.source == "Art" || e.target == "Art"));
        // Already linked: not suggested.
        assert!(!s
            .iter()
            .any(|e| e.source == "Biology/Cells" && e.target == "Chemistry/Molecules"));
        v.add_related("Biology/Genetics", "Chemistry/Molecules")
            .unwrap();
        let g = v.graph(false).unwrap();
        assert!(g
            .edges
            .iter()
            .any(|e| e.kind == EdgeKind::Related && e.source == "Biology/Genetics"));
        assert!(!v
            .link_suggestions()
            .unwrap()
            .iter()
            .any(|e| e.source == "Biology/Genetics" && e.target == "Chemistry/Molecules"));
        v.remove_related("Biology/Genetics", "Chemistry/Molecules")
            .unwrap();
        v.dismiss_link("Chemistry/Molecules", "Biology/Genetics")
            .unwrap();
        assert!(!v
            .link_suggestions()
            .unwrap()
            .iter()
            .any(|e| e.source == "Biology/Genetics" && e.target == "Chemistry/Molecules"));
    }
}
