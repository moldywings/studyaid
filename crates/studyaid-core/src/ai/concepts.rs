//! A map of a topic's key ideas and how they connect ("zoom into a
//! topic" in the graph). The AI reads the topic's material and names its
//! main ideas, each with a one-line summary, and the links between them.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::provider::ChatRequest;

pub const MAX_IDEAS: usize = 15;
pub const MAX_LINKS: usize = 30;
/// The most material sent, in characters.
pub const MAX_MATERIAL: usize = 40_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Idea {
    pub name: String,
    #[serde(default)]
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaLink {
    pub from: String,
    pub to: String,
    /// How they connect, in a few words ("comes before", "is a kind of").
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ConceptMap {
    pub ideas: Vec<Idea>,
    pub links: Vec<IdeaLink>,
}

fn schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "ideas": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {"name": {"type": "string"}, "summary": {"type": "string"}},
                    "required": ["name", "summary"],
                    "additionalProperties": false
                }
            },
            "links": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {"from": {"type": "string"}, "to": {"type": "string"}, "label": {"type": "string"}},
                    "required": ["from", "to", "label"],
                    "additionalProperties": false
                }
            }
        },
        "required": ["ideas", "links"],
        "additionalProperties": false
    })
}

const SYSTEM: &str = r#"You map the key ideas of one topic a student is studying, from their own material (notes, flashcards, questions, slides).

Name the topic's 5 to 15 most important ideas: concepts, steps, rules, structures or results the student must know. Each "name" is short (1 to 5 words, like "Metaphase" or "Chain rule"), and each "summary" is one plain sentence saying what it is. Use the material's own terms. Leave out side remarks, examples and admin (dates, page numbers).

Then link the ideas that are directly connected, 1 to 3 links per idea: "from" and "to" are idea names copied exactly, and "label" says how they connect in 1 to 4 words, read as "from label to" (like "comes before", "is a kind of", "is used in", "causes", "is the opposite of"). Only links the material supports.

Use LaTeX between $...$ for math. Answer with JSON only, in exactly this shape:
{"ideas": [{"name": "...", "summary": "..."}], "links": [{"from": "...", "to": "...", "label": "..."}]}"#;

/// The request for a topic's key ideas, from its material.
pub fn request(topic: &str, material: &str) -> ChatRequest {
    let material: String = material.trim().chars().take(MAX_MATERIAL).collect();
    ChatRequest {
        system: SYSTEM.into(),
        user: format!("The topic is {topic}.\n\n<material>\n{material}\n</material>"),
        max_tokens: 3_000,
        json_schema: Some(schema()),
        quick: true,
        images: vec![],
    }
}

fn strip_fence(text: &str) -> &str {
    let t = text.trim();
    let Some(rest) = t.strip_prefix("```") else {
        return t;
    };
    let rest = rest.trim_start_matches(|c: char| c.is_ascii_alphabetic());
    rest.trim_end().strip_suffix("```").unwrap_or(rest).trim()
}

fn clean(s: &str, max: usize) -> String {
    let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    let s = s
        .trim_matches(|c: char| c == '*' || c == '"')
        .trim()
        .to_string();
    if s.chars().count() <= max {
        s
    } else {
        format!("{}…", s.chars().take(max).collect::<String>().trim_end())
    }
}

/// Tidies a map: unique, short names (no characters that would break the
/// note it's saved in), and links only between named ideas.
pub fn tidy(map: ConceptMap) -> ConceptMap {
    let mut seen = HashSet::new();
    let ideas: Vec<Idea> = map
        .ideas
        .into_iter()
        .map(|i| Idea {
            name: clean(&i.name, 60)
                .replace(['→', '[', ']', '*'], " ")
                .replace(':', " -")
                .trim()
                .to_string(),
            summary: clean(&i.summary, 300),
        })
        .filter(|i| i.name.chars().any(|c| c.is_alphanumeric()))
        .filter(|i| seen.insert(i.name.to_lowercase()))
        .take(MAX_IDEAS)
        .collect();
    let find = |n: &str| {
        let n = clean(n, 60).to_lowercase();
        ideas
            .iter()
            .find(|i| i.name.to_lowercase() == n)
            .map(|i| i.name.clone())
    };
    let mut pairs = HashSet::new();
    let links = map
        .links
        .into_iter()
        .filter_map(|l| {
            let (from, to) = (find(&l.from)?, find(&l.to)?);
            (from != to && pairs.insert((from.clone(), to.clone()))).then(|| IdeaLink {
                from,
                to,
                label: clean(&l.label, 40).replace(':', " -"),
            })
        })
        .take(MAX_LINKS)
        .collect();
    ConceptMap { ideas, links }
}

/// Reads the model's answer.
pub fn parse(text: &str) -> Result<ConceptMap, String> {
    let map: ConceptMap = serde_json::from_str(strip_fence(text))
        .map_err(|e| format!("the answer wasn't valid JSON ({e})"))?;
    let map = tidy(map);
    if map.ideas.len() < 2 {
        return Err("the answer named fewer than two ideas".into());
    }
    Ok(map)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_are_tidied() {
        let m = parse(
            r#"{"ideas":[{"name":"Prophase","summary":"Chromosomes condense."},{"name":"**Metaphase**","summary":"They line up."},{"name":"prophase","summary":"dup"}],
               "links":[{"from":"prophase","to":"Metaphase","label":"comes before"},{"from":"Prophase","to":"Nowhere","label":"x"},{"from":"Metaphase","to":"Metaphase","label":"self"}]}"#,
        )
        .unwrap();
        assert_eq!(m.ideas.len(), 2);
        assert_eq!(m.ideas[1].name, "Metaphase");
        assert_eq!(
            m.links,
            vec![IdeaLink {
                from: "Prophase".into(),
                to: "Metaphase".into(),
                label: "comes before".into()
            }]
        );
        assert!(parse(r#"{"ideas":[{"name":"One","summary":""}],"links":[]}"#).is_err());
        assert!(request("Mitosis", "notes")
            .user
            .contains("<material>\nnotes\n</material>"));
    }
}
