//! Reading a study chat held with another AI (such as ChatGPT walking the
//! student through an assignment) for what the student struggled with and
//! what they did well. The points are filed under the student's topics and
//! count in the weak-areas view. The app sends a long chat in parts of
//! about 60,000 characters.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::provider::ChatRequest;

/// Most points kept from one part.
const MAX_STRUGGLES: usize = 15;
const MAX_STRENGTHS: usize = 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PointKind {
    /// Something the student got wrong, needed help with or was unsure of.
    Struggle,
    /// Something the student did right on their own.
    Strength,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatPoint {
    pub kind: PointKind,
    /// The topic's path in the library.
    pub topic: String,
    /// The idea or skill, in a few words.
    pub point: String,
    /// What happened and, for a struggle, the right idea.
    #[serde(default)]
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChatReview {
    /// A short name for the session, such as "Problem set 4: projectile motion".
    pub title: String,
    /// The topic the chat is mostly about.
    pub topic: String,
    /// What was worked on, in a few sentences.
    pub summary: String,
    #[serde(default)]
    pub points: Vec<ChatPoint>,
}

fn schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "title": {"type": "string"},
            "topic": {"type": "string"},
            "summary": {"type": "string"},
            "points": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "kind": {"type": "string", "enum": ["struggle", "strength"]},
                        "topic": {"type": "string"},
                        "point": {"type": "string"},
                        "detail": {"type": "string"}
                    },
                    "required": ["kind", "topic", "point", "detail"],
                    "additionalProperties": false
                }
            }
        },
        "required": ["title", "topic", "summary", "points"],
        "additionalProperties": false
    })
}

const SYSTEM: &str = r#"You help a student learn from a study session they had with another AI tutor (for example ChatGPT walking them through homework). You get the chat, and an outline of the student's library of subjects and topics.

Find what the session shows about the student's understanding:
- "struggle": something the student got wrong, needed a hint or the answer for, misunderstood, or asked about again and again. Only the student's own difficulties count, not the tutor's explanations of things the student already knew. Merge repeats of the same difficulty into one point.
- "strength": something the student clearly did right on their own, such as a step they worked out without help or a correct answer to the tutor's question. Only include real evidence, not things the tutor did.

For each point: "point" names the idea or skill in a few words (like "Choosing the sign of work done by friction"), and "detail" says in one or two sentences what happened and, for a struggle, the right idea or method, so the student can review it. Be specific to this chat; no generic study advice. Usually 2 to 8 struggles and 0 to 5 strengths; none if the chat shows none.

"topic" for each point, and for the whole chat, must be a topic path copied exactly from the library outline (without the trailing "/"): pick the most specific topic that fits. If nothing in the library fits, use the topic the student suggested, or "" if there is none.

"title": a short name for the session (under 60 characters), such as the assignment or problem it was about. "summary": two or three sentences on what was worked on and how it went.

Use LaTeX between $...$ for math. Answer with JSON only, in exactly this shape:
{"title": "...", "topic": "...", "summary": "...", "points": [{"kind": "struggle", "topic": "...", "point": "...", "detail": "..."}]}"#;

/// The request for one part of a chat. `library` is the outline of the
/// student's topics, and `topic` the one they picked ("" to let the AI choose).
pub fn request(chat: &str, library: &str, topic: &str, part: usize, of: usize) -> ChatRequest {
    let which = if of > 1 {
        format!("This is part {part} of {of} of a long chat; report only what this part shows.\n")
    } else {
        String::new()
    };
    let topic = topic.trim().trim_matches('/');
    let picked = if topic.is_empty() {
        "The student didn't pick a topic.".to_string()
    } else {
        format!("The student says this chat is about the topic {topic}.")
    };
    ChatRequest {
        system: SYSTEM.into(),
        user: format!(
            "<library>\n{}\n</library>\n\n{picked}\n{which}\n<chat>\n{}\n</chat>",
            library.trim(),
            chat.trim()
        ),
        max_tokens: 4_000,
        json_schema: Some(schema()),
        quick: false,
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

fn one_line(s: &str, max: usize) -> String {
    let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if s.chars().count() <= max {
        return s;
    }
    let cut: String = s.chars().take(max).collect();
    format!("{}…", cut.trim_end())
}

/// Reads the model's answer. Topics not in `topics` (the library's topic
/// paths) become the chat's topic, or the one the student picked.
pub fn parse(text: &str, topics: &[String], picked: &str) -> Result<ChatReview, String> {
    let mut r: ChatReview = serde_json::from_str(strip_fence(text))
        .map_err(|e| format!("the answer wasn't valid JSON ({e})"))?;
    let known: HashSet<&str> = topics.iter().map(|t| t.as_str()).collect();
    let clean = |t: &str| t.trim().trim_matches('/').to_string();
    let picked = clean(picked);
    let chat_topic = clean(&r.topic);
    r.topic = if known.contains(chat_topic.as_str()) {
        chat_topic
    } else {
        picked
    };
    r.title = one_line(&r.title, 80);
    r.summary = r.summary.trim().to_string();
    let mut seen = HashSet::new();
    let (mut struggles, mut strengths) = (0, 0);
    let fallback = r.topic.clone();
    r.points = r
        .points
        .into_iter()
        .map(|mut p| {
            p.point = one_line(&p.point, 140);
            p.detail = p.detail.trim().to_string();
            let t = clean(&p.topic);
            p.topic = if known.contains(t.as_str()) {
                t
            } else {
                fallback.clone()
            };
            p
        })
        .filter(|p| p.point.chars().filter(|c| c.is_alphanumeric()).count() >= 3)
        .filter(|p| seen.insert((p.kind, p.point.to_lowercase())))
        .filter(|p| {
            let n = match p.kind {
                PointKind::Struggle => &mut struggles,
                PointKind::Strength => &mut strengths,
            };
            *n += 1;
            *n <= match p.kind {
                PointKind::Struggle => MAX_STRUGGLES,
                PointKind::Strength => MAX_STRENGTHS,
            }
        })
        .collect();
    Ok(r)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_carries_chat_library_and_topic() {
        let r = request("You: help\nChatGPT: sure", "Physics/\n  Physics/Work/", "Physics/Work/", 1, 1);
        assert!(r.user.contains("<chat>\nYou: help\nChatGPT: sure\n</chat>"));
        assert!(r.user.contains("Physics/Work/"));
        assert!(r.user.contains("about the topic Physics/Work."));
        assert!(!r.user.contains("part 1"));
        assert!(r.json_schema.is_some());
        let r = request("x", "", "", 2, 3);
        assert!(r.user.contains("part 2 of 3"));
        assert!(r.user.contains("didn't pick a topic"));
    }

    #[test]
    fn parse_files_points_under_known_topics() {
        let topics = vec!["Physics".to_string(), "Physics/Work".to_string()];
        let answer = r#"```json
{"title": "  Problem set 4:\n work ", "topic": "Physics/Work/", "summary": " Worked on work. ",
 "points": [
  {"kind": "struggle", "topic": "Physics/Work", "point": "Sign of work by friction", "detail": "Took friction's work as positive."},
  {"kind": "struggle", "topic": "Chemistry", "point": "Units of energy", "detail": "Mixed up J and N."},
  {"kind": "struggle", "topic": "Physics/Work", "point": "sign of work by FRICTION", "detail": "Again."},
  {"kind": "strength", "topic": "Physics", "point": "Free-body diagrams", "detail": ""},
  {"kind": "strength", "topic": "Physics", "point": "??", "detail": ""}
 ]}
```"#;
        let r = parse(answer, &topics, "").unwrap();
        assert_eq!(r.title, "Problem set 4: work");
        assert_eq!(r.topic, "Physics/Work");
        assert_eq!(r.summary, "Worked on work.");
        assert_eq!(r.points.len(), 3);
        assert_eq!(r.points[1].topic, "Physics/Work"); // unknown topic → the chat's
        assert_eq!(r.points[2].kind, PointKind::Strength);
        assert_eq!(r.points[2].topic, "Physics");

        // An unknown chat topic falls back to the one the student picked.
        let r = parse(
            r#"{"title": "t", "topic": "Nope", "summary": "", "points": [{"kind": "struggle", "topic": "Nope", "point": "Something hard", "detail": ""}]}"#,
            &topics,
            "Physics/",
        )
        .unwrap();
        assert_eq!(r.topic, "Physics");
        assert_eq!(r.points[0].topic, "Physics");
        assert!(parse("not json", &topics, "").is_err());
    }

    #[test]
    fn at_most_a_few_points() {
        let pts: Vec<String> = (0..30)
            .map(|i| format!(r#"{{"kind": "struggle", "topic": "", "point": "Point number {i}", "detail": ""}}"#))
            .collect();
        let answer = format!(r#"{{"title": "t", "topic": "", "summary": "", "points": [{}]}}"#, pts.join(","));
        assert_eq!(parse(&answer, &[], "").unwrap().points.len(), MAX_STRUGGLES);
    }
}
