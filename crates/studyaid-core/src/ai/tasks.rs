//! The AI jobs and their instructions. Every provider gets the same plain,
//! model-neutral instructions, and structured answers are checked before
//! they are used, so all models behave the same way from the app's side.

use std::collections::hash_map::DefaultHasher;
use std::collections::HashSet;
use std::hash::{Hash, Hasher};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::pricing::estimate_tokens;
use super::provider::ChatRequest;

/// The largest request the app sends, in (estimated) tokens. Bigger material
/// has to be split by the user, so nothing is silently cut off.
pub const MAX_INPUT_TOKENS: u64 = 30_000;
pub const MAX_CARDS: u32 = 30;

/// Which model a job uses: the cheaper "fast" one or the stronger one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Tier {
    Fast,
    Smart,
}

pub fn fingerprint(task: &str, model: &str, req: &ChatRequest) -> u64 {
    let mut h = DefaultHasher::new();
    task.hash(&mut h);
    model.hash(&mut h);
    req.system.hash(&mut h);
    req.user.hash(&mut h);
    h.finish()
}

pub fn input_estimate(req: &ChatRequest) -> u64 {
    let schema = req
        .json_schema
        .as_ref()
        .map(|s| s.to_string())
        .unwrap_or_default();
    estimate_tokens(&req.system) + estimate_tokens(&req.user) + estimate_tokens(&schema)
}

pub fn check_size(req: &ChatRequest) -> Result<(), String> {
    let n = input_estimate(req);
    if n > MAX_INPUT_TOKENS {
        Err(format!(
            "That's too much text for one request (about {} words; the limit is about {}). Select a smaller part and try again.",
            n * 3 / 4 / 1000 * 1000,
            MAX_INPUT_TOKENS * 3 / 4 / 1000 * 1000,
        ))
    } else {
        Ok(())
    }
}

pub fn test_request() -> ChatRequest {
    ChatRequest {
        system: "You are checking that a connection works. Reply with the single word OK.".into(),
        user: "Connection test.".into(),
        max_tokens: 512,
        json_schema: None,
        quick: true,
    }
}

// ---- Flashcards -----------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GeneratedCard {
    pub front: String,
    pub back: String,
}

fn cards_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "cards": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "front": {"type": "string"},
                        "back": {"type": "string"}
                    },
                    "required": ["front", "back"],
                    "additionalProperties": false
                }
            }
        },
        "required": ["cards"],
        "additionalProperties": false
    })
}

const CARDS_SYSTEM: &str = "You write flashcards for a student's spaced-repetition deck.

Write cards only from the material the student gives you. Each card tests one idea: a clear question or prompt on the front, and a short, complete answer on the back. Prefer understanding (why, how, what happens if) over trivia, and skip anything that isn't worth remembering. Don't repeat the same fact on two cards. Keep the student's terms and notation. Use Markdown, and LaTeX between $...$ (inline) or $$...$$ (display) for math.

Answer with JSON only, in exactly this shape:
{\"cards\": [{\"front\": \"...\", \"back\": \"...\"}]}";

pub fn cards_request(material: &str, topic: &str, count: u32) -> ChatRequest {
    let count = count.clamp(1, MAX_CARDS);
    ChatRequest {
        system: CARDS_SYSTEM.into(),
        user: format!(
            "Topic: {topic}\nWrite up to {count} flashcards from this material. Fewer is fine if the material is short.\n\n<material>\n{}\n</material>",
            material.trim()
        ),
        max_tokens: 1_500 + 350 * count,
        json_schema: Some(cards_schema()),
        quick: true,
    }
}

/// Some models wrap JSON in a Markdown code fence even when asked not to.
fn strip_fence(text: &str) -> &str {
    let t = text.trim();
    let Some(rest) = t.strip_prefix("```") else {
        return t;
    };
    let rest = rest.trim_start_matches(|c: char| c.is_ascii_alphabetic());
    rest.trim_end().strip_suffix("```").unwrap_or(rest).trim()
}

pub fn parse_cards(text: &str, max: u32) -> Result<Vec<GeneratedCard>, String> {
    #[derive(Deserialize)]
    struct Answer {
        cards: Vec<GeneratedCard>,
    }
    let answer: Answer = serde_json::from_str(strip_fence(text))
        .map_err(|e| format!("the answer wasn't valid card JSON ({e})"))?;
    let mut seen = HashSet::new();
    let cards: Vec<GeneratedCard> = answer
        .cards
        .into_iter()
        .map(|c| GeneratedCard {
            front: c.front.trim().to_string(),
            back: c.back.trim().to_string(),
        })
        .filter(|c| !c.front.is_empty() && !c.back.is_empty())
        .filter(|c| seen.insert(c.front.to_lowercase()))
        .take(max.clamp(1, MAX_CARDS) as usize)
        .collect();
    if cards.is_empty() {
        return Err("the answer had no usable cards".into());
    }
    Ok(cards)
}

// ---- Explain this ---------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExplainStyle {
    Simpler,
    Example,
    Analogy,
}

const EXPLAIN_SYSTEM: &str = "You help a student understand a passage from their own study material.

Be accurate and brief: a few short paragraphs at most. Build on what the student is reading rather than going off on tangents, and say so if the passage looks wrong or unclear. Use Markdown, and LaTeX between $...$ (inline) or $$...$$ (display) for math. Don't start with a preamble such as \"Sure\" or restate the question.";

pub fn explain_request(passage: &str, context: &str, style: ExplainStyle) -> ChatRequest {
    let ask = match style {
        ExplainStyle::Simpler => "Explain this passage in simpler words.",
        ExplainStyle::Example => {
            "Give a concrete worked example that shows what this passage means."
        }
        ExplainStyle::Analogy => {
            "Explain this passage with an everyday analogy, then say where the analogy breaks down."
        }
    };
    let context = context.trim();
    let context = if context.is_empty() {
        String::new()
    } else {
        format!("\n\nSurrounding text, for context:\n<context>\n{context}\n</context>")
    };
    ChatRequest {
        system: EXPLAIN_SYSTEM.into(),
        user: format!(
            "{ask}\n\n<passage>\n{}\n</passage>{context}",
            passage.trim()
        ),
        max_tokens: 3_000,
        json_schema: None,
        quick: true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cards_with_or_without_a_fence() {
        let plain = r#"{"cards":[{"front":"Q1","back":"A1"},{"front":" q1 ","back":"dup"},{"front":"","back":"x"},{"front":"Q2","back":"A2"}]}"#;
        let cards = parse_cards(plain, 10).unwrap();
        assert_eq!(cards.len(), 2);
        assert_eq!(
            cards[1],
            GeneratedCard {
                front: "Q2".into(),
                back: "A2".into()
            }
        );

        let fenced = format!("```json\n{plain}\n```");
        assert_eq!(parse_cards(&fenced, 1).unwrap().len(), 1);

        assert!(parse_cards("Sure! Here are cards", 5).is_err());
        assert!(parse_cards(r#"{"cards":[]}"#, 5).is_err());
    }

    #[test]
    fn card_request_scales_its_output_limit() {
        let r = cards_request("Mitosis has four phases.", "Cell Biology", 10);
        assert_eq!(r.max_tokens, 5_000);
        assert!(r.user.contains("up to 10 flashcards"));
        assert!(r.json_schema.is_some());
        assert_eq!(
            cards_request("x", "t", 500).max_tokens,
            1_500 + 350 * MAX_CARDS
        );
    }

    #[test]
    fn oversized_requests_are_refused_not_truncated() {
        let big = "lorem ipsum ".repeat(10_000);
        assert!(check_size(&cards_request(&big, "t", 5)).is_err());
        assert!(check_size(&cards_request("small", "t", 5)).is_ok());
    }

    #[test]
    fn fingerprints_differ_by_content() {
        let a = explain_request("a", "", ExplainStyle::Simpler);
        let b = explain_request("b", "", ExplainStyle::Simpler);
        assert_ne!(
            fingerprint("explain", "m", &a),
            fingerprint("explain", "m", &b)
        );
        assert_eq!(
            fingerprint("explain", "m", &a),
            fingerprint("explain", "m", &a.clone())
        );
    }
}
