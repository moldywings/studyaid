//! A topic's key ideas, saved as an ordinary note (`Topic/Key ideas.md`)
//! that reads well in any editor and in Obsidian:
//!
//! ```text
//! ---
//! type: key-ideas
//! ---
//! # Key ideas in Mitosis
//!
//! - **Prophase**: chromosomes condense and the spindle forms.
//! - **Metaphase**: chromosomes line up in the middle.
//!
//! ## How they connect
//!
//! - **Prophase** → **Metaphase**: comes before
//! ```
//!
//! Editing the note changes the map in the graph.

use std::fs;

use crate::ai::concepts::{tidy, ConceptMap, Idea, IdeaLink};
use crate::exams::EXAMS_DIR;
use crate::frontmatter::Document;
use crate::vault::{extension, write_atomic, Vault, ATTACHMENTS_DIR, CARDS_DIR, QUESTIONS_DIR};
use crate::{paths, Error, Result};

pub const IDEAS_NOTE: &str = "Key ideas.md";
const CONNECT_HEADING: &str = "## How they connect";

/// The note for a map of a topic's key ideas.
pub fn to_note(topic_name: &str, map: &ConceptMap) -> String {
    let mut out = format!("---\ntype: key-ideas\n---\n# Key ideas in {topic_name}\n\n");
    for i in &map.ideas {
        if i.summary.is_empty() {
            out.push_str(&format!("- **{}**\n", i.name));
        } else {
            out.push_str(&format!("- **{}**: {}\n", i.name, i.summary));
        }
    }
    if !map.links.is_empty() {
        out.push_str(&format!("\n{CONNECT_HEADING}\n\n"));
        for l in &map.links {
            if l.label.is_empty() {
                out.push_str(&format!("- **{}** → **{}**\n", l.from, l.to));
            } else {
                out.push_str(&format!("- **{}** → **{}**: {}\n", l.from, l.to, l.label));
            }
        }
    }
    out
}

/// `**name**` at the start of `s`, and what follows it.
fn bold(s: &str) -> Option<(&str, &str)> {
    let rest = s.trim_start().strip_prefix("**")?;
    let end = rest.find("**")?;
    Some((rest[..end].trim(), &rest[end + 2..]))
}

/// Reads a key-ideas note back into a map.
pub fn from_note(text: &str) -> ConceptMap {
    let body = Document::parse(text)
        .map(|d| d.body)
        .unwrap_or_else(|_| text.to_string());
    let mut map = ConceptMap::default();
    let mut connecting = false;
    for line in body.lines() {
        let t = line.trim();
        if t.starts_with("## ") {
            connecting = t.eq_ignore_ascii_case(CONNECT_HEADING);
            continue;
        }
        let Some(item) = t.strip_prefix("- ").or_else(|| t.strip_prefix("* ")) else {
            continue;
        };
        let Some((name, rest)) = bold(item) else {
            continue;
        };
        if connecting {
            let rest = rest.trim_start();
            let Some(rest) = rest.strip_prefix('→').or_else(|| rest.strip_prefix("->")) else {
                continue;
            };
            let Some((to, label)) = bold(rest) else {
                continue;
            };
            map.links.push(IdeaLink {
                from: name.to_string(),
                to: to.to_string(),
                label: label.trim().trim_start_matches(':').trim().to_string(),
            });
        } else {
            map.ideas.push(Idea {
                name: name.to_string(),
                summary: rest.trim().trim_start_matches(':').trim().to_string(),
            });
        }
    }
    tidy(map)
}

impl Vault {
    /// The text of a topic's material (its notes, cards, questions and PDF
    /// text, subtopics included), up to `max` characters, for the AI.
    pub fn topic_material(&self, topic: &str, max: usize) -> Result<String> {
        let dir = self.abs(topic)?;
        if !dir.is_dir() {
            return Err(Error::NotFound(topic.to_string()));
        }
        let mut files: Vec<String> = self
            .all_files()
            .into_iter()
            .filter(|f| f.starts_with(&format!("{topic}/")))
            .collect();
        // The topic's own notes first, then cards and questions, then PDFs.
        let rank = |f: &String| {
            let rest = &f[topic.len() + 1..];
            let first = rest.split('/').next().unwrap_or("");
            match (first, extension(f).as_str()) {
                (_, "md") if !rest.contains('/') => 0,
                (CARDS_DIR | QUESTIONS_DIR, _) => 2,
                (_, "md") => 1,
                _ => 3,
            }
        };
        files.sort_by_key(|f| (rank(f), f.clone()));
        let mut out = String::new();
        for f in files {
            if out.len() >= max {
                break;
            }
            let rest = &f[topic.len() + 1..];
            if rest.starts_with(&format!("{ATTACHMENTS_DIR}/"))
                || rest.contains(&format!("{EXAMS_DIR}/"))
                || paths::file_name(&f) == IDEAS_NOTE
            {
                continue;
            }
            let text = match extension(&f).as_str() {
                "md" => fs::read_to_string(self.abs(&f)?)
                    .ok()
                    .map(|t| Document::parse(&t).map(|d| d.body).unwrap_or(t)),
                "pdf" => self.pdf_text(&f).map(|p| p.join("\n")),
                _ => None,
            };
            let Some(text) = text.filter(|t| !t.trim().is_empty()) else {
                continue;
            };
            out.push_str(&format!("--- {} ---\n", rest.trim_end_matches(".md")));
            out.push_str(text.trim());
            out.push_str("\n\n");
        }
        Ok(out.chars().take(max).collect())
    }

    pub fn ideas_note(topic: &str) -> String {
        paths::join(topic, IDEAS_NOTE)
    }

    /// The topic's map of key ideas, if it has one.
    pub fn concept_map(&self, topic: &str) -> Option<ConceptMap> {
        let text = fs::read_to_string(self.abs(&Vault::ideas_note(topic)).ok()?).ok()?;
        Some(from_note(&text))
    }

    /// Saves a map of key ideas as the topic's `Key ideas.md`.
    pub fn save_concept_map(&self, topic: &str, map: &ConceptMap) -> Result<String> {
        let dir = self.abs(topic)?;
        if !dir.is_dir() {
            return Err(Error::NotFound(topic.to_string()));
        }
        let rel = Vault::ideas_note(topic);
        write_atomic(
            &self.abs(&rel)?,
            to_note(paths::file_name(topic), map).as_bytes(),
        )?;
        Ok(rel)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_round_trip_through_the_note() {
        let map = ConceptMap {
            ideas: vec![
                Idea {
                    name: "Prophase".into(),
                    summary: "Chromosomes condense.".into(),
                },
                Idea {
                    name: "Metaphase".into(),
                    summary: String::new(),
                },
            ],
            links: vec![IdeaLink {
                from: "Prophase".into(),
                to: "Metaphase".into(),
                label: "comes before".into(),
            }],
        };
        let note = to_note("Mitosis", &map);
        assert!(
            note.contains("- **Prophase** → **Metaphase**: comes before"),
            "{note}"
        );
        assert_eq!(from_note(&note), map);
        // Hand edits: a new idea, an ASCII arrow.
        let edited = format!("{note}- **Metaphase** -> **Anaphase**\n").replace(
            "- **Metaphase**\n",
            "- **Metaphase**\n- **Anaphase**: Chromatids part.\n",
        );
        let m = from_note(&edited);
        assert_eq!(m.ideas.len(), 3);
        assert_eq!(m.links.len(), 2);
    }

    #[test]
    fn material_and_saving() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::create(dir.path()).unwrap();
        v.create_topic("", "Biology").unwrap();
        v.create_topic("Biology", "Mitosis").unwrap();
        v.write_note(
            "Biology/Mitosis/Mitosis.md",
            "---\ntags: [x]\n---\n# Mitosis\n\nFour phases.\n",
        )
        .unwrap();
        let text = v.topic_material("Biology", 10_000).unwrap();
        assert!(
            text.contains("--- Mitosis/Mitosis ---\n# Mitosis\n\nFour phases."),
            "{text}"
        );
        assert!(!text.contains("tags"));
        let map = ConceptMap {
            ideas: vec![
                Idea {
                    name: "A".into(),
                    summary: "a".into(),
                },
                Idea {
                    name: "B".into(),
                    summary: "b".into(),
                },
            ],
            links: vec![],
        };
        let p = v.save_concept_map("Biology/Mitosis", &map).unwrap();
        assert_eq!(p, "Biology/Mitosis/Key ideas.md");
        assert_eq!(v.concept_map("Biology/Mitosis").unwrap(), map);
        assert!(!v
            .topic_material("Biology/Mitosis", 10_000)
            .unwrap()
            .contains("Key ideas"));
    }
}
