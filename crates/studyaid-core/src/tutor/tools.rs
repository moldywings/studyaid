//! The tools the tutor can call. Library tools only read; the only things
//! the tutor writes are its own lesson and the learner profile.

use std::fmt::Write as _;

use chrono::NaiveDate;
use serde_json::{json, Value};

use crate::ai::convo::Tool;
use crate::{paths, Vault};

pub const LOOK: &str = "look";
pub const SEARCH: &str = "search_library";
pub const RECORD: &str = "learner_record";
pub const PROFILE: &str = "update_profile";
pub const ASK: &str = "ask_question";
pub const HAND_OFF: &str = "hand_off";
pub const SET_PLAN: &str = "set_plan";
pub const MARK_STEP: &str = "mark_step";
pub const FINISH: &str = "finish_lesson";

fn tool(name: &str, description: &str, schema: Value) -> Tool {
    Tool {
        name: name.into(),
        description: description.into(),
        schema,
    }
}

/// Every tool, always in the same order, so the prompt's start stays the
/// same for the whole lesson (and stays cached).
pub fn all() -> Vec<Tool> {
    vec![
        tool(
            LOOK,
            "Read something in the learner's library: a topic (its overview note, what's inside, prerequisites and links), a note, a PDF's text or another file. Use paths exactly as given. A long PDF first shows an outline (each page's first line); then read the pages you need with pages.",
            json!({"type": "object", "properties": {
                "path": {"type": "string", "description": "Library path, like \"Physics/Motion\" or \"Physics/Motion/Lecture 3.pdf\""},
                "pages": {"type": "string", "description": "PDFs only: the pages to read, like \"42\", \"40-48\" or \"3, 7-9\" (at most 60). Leave empty for the whole PDF or its outline."}
            }, "required": ["path"], "additionalProperties": false}),
        ),
        tool(
            SEARCH,
            "Search the learner's notes, cards, file names and PDF text. Returns paths with a snippet.",
            json!({"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"], "additionalProperties": false}),
        ),
        tool(
            RECORD,
            "The learner's record for a topic: accuracy and misses on cards and questions, why marks were lost on graded papers, points from imported study chats, earlier lessons and the learner profile.",
            json!({"type": "object", "properties": {"topic": {"type": "string", "description": "Topic path; empty for this lesson's topic"}}, "required": ["topic"], "additionalProperties": false}),
        ),
        tool(
            PROFILE,
            "Replace the learner profile for this lesson's topic with an updated version. Keep what still holds and add what you learned. Sections: How they reason, Misconceptions, What works for them, Solid ground.",
            json!({"type": "object", "properties": {"profile": {"type": "string", "description": "The whole profile, in Markdown"}}, "required": ["profile"], "additionalProperties": false}),
        ),
        tool(
            ASK,
            "Ask the learner one question and wait for their answer. Commit to the answer before asking. They can also say they don't know, give a confidence and think out loud.",
            json!({
                "type": "object",
                "properties": {
                    "kind": {"type": "string", "enum": ["multiple_choice", "free_recall", "choose"], "description": "multiple_choice: one right option, graded automatically. free_recall: they write an answer, which you grade against your committed answer. choose: options with no right answer (for preferences or clarifying the goal), plus Other."},
                    "purpose": {"type": "string", "enum": ["clarify", "probe", "predict", "check"]},
                    "prompt": {"type": "string", "description": "The question, in Markdown"},
                    "options": {"type": "array", "items": {"type": "string"}, "description": "For multiple_choice and choose. Put a recommended choice first for choose."},
                    "correct": {"type": "integer", "description": "multiple_choice: the index of the right option, from 0"},
                    "answer": {"type": "string", "description": "free_recall: the model answer you will grade against"},
                    "why": {"type": "string", "description": "Why the answer is right, shown after they answer"},
                    "step": {"type": "string", "description": "The plan step this question belongs to, if any"}
                },
                "required": ["kind", "purpose", "prompt"],
                "additionalProperties": false
            }),
        ),
        tool(
            HAND_OFF,
            "End probing and start teaching. Only the prober calls this, once.",
            json!({
                "type": "object",
                "properties": {
                    "goal": {"type": "string"},
                    "floor": {"type": "string", "description": "What they reason from reliably"},
                    "ceiling": {"type": "string", "description": "Where their reasoning runs out"},
                    "summary": {"type": "string", "description": "Misconceptions seen, how they think, anything else the teacher needs"}
                },
                "required": ["goal", "floor", "ceiling", "summary"],
                "additionalProperties": false
            }),
        ),
        tool(
            SET_PLAN,
            "Set or replace the lesson plan shown to the learner as a map. Steps are ideas; needs lists the steps each one builds on. Foundations need nothing.",
            json!({
                "type": "object",
                "properties": {
                    "steps": {"type": "array", "items": {
                        "type": "object",
                        "properties": {
                            "id": {"type": "string", "description": "Short and stable, like \"speed\""},
                            "label": {"type": "string", "description": "The idea, in a few words"},
                            "needs": {"type": "array", "items": {"type": "string"}},
                            "foundation": {"type": "boolean"}
                        },
                        "required": ["id", "label", "needs"],
                        "additionalProperties": false
                    }}
                },
                "required": ["steps"],
                "additionalProperties": false
            }),
        ),
        tool(
            MARK_STEP,
            "Update a plan step's state on the map.",
            json!({"type": "object", "properties": {"id": {"type": "string"}, "state": {"type": "string", "enum": ["todo", "current", "done", "shaky", "known"]}}, "required": ["id", "state"], "additionalProperties": false}),
        ),
        tool(
            FINISH,
            "End the lesson once the goal is reached and checked.",
            json!({"type": "object", "properties": {"summary": {"type": "string", "description": "What was learned, and what to practise next"}}, "required": ["summary"], "additionalProperties": false}),
        ),
    ]
}

pub fn profile_path(topic: &str) -> String {
    paths::join(&paths::join(topic, super::LESSONS_DIR), super::PROFILE_NOTE)
}

/// What the learner's record says about a topic, as text for the tutor.
pub fn learner_record(v: &Vault, topic: &str, today: NaiveDate) -> String {
    let mut out = String::new();
    let w = v.weak_areas(today, 365, Some(topic).filter(|t| !t.is_empty()));
    if w.topics.is_empty() && w.items.is_empty() {
        out.push_str("No answers recorded for this topic in the last year.\n");
    } else {
        out.push_str("## Accuracy by topic (last year)\n");
        for t in w.topics.iter().take(15) {
            let _ = writeln!(
                out,
                "- {}: {} answers, {} missed, {:.0}% right",
                t.topic,
                t.answers,
                t.misses,
                t.accuracy * 100.0
            );
        }
        out.push_str("\n## Most-missed items\n");
        for i in w.items.iter().take(25) {
            let _ = write!(
                out,
                "- [{}] {} ({} of {} missed, last {})",
                i.kind,
                i.label,
                i.misses,
                i.answers,
                if i.last_correct { "right" } else { "wrong" }
            );
            if let Some(why) = &i.why {
                let _ = write!(out, ". Marks lost because: {why}");
            }
            out.push('\n');
        }
        if !w.papers.is_empty() {
            out.push_str("\n## Graded papers\n");
            for p in w.papers.iter().take(10) {
                let _ = writeln!(
                    out,
                    "- {} ({}): {:.0}%, {} of {} problems missed",
                    p.exam,
                    p.date,
                    p.score * 100.0,
                    p.missed,
                    p.problems
                );
            }
        }
    }
    if !topic.is_empty() {
        if let Ok(d) = v.deck_summary(topic, today) {
            let _ = writeln!(
                out,
                "\n## Flashcards\n{} cards, {} new, {} due today.",
                d.total, d.new, d.due
            );
        }
        let lessons = super::list_lessons(v, topic);
        let done: Vec<_> = lessons.iter().filter(|l| !l.summary.is_empty()).collect();
        if !done.is_empty() {
            out.push_str("\n## Earlier lessons\n");
            for l in done.iter().take(8) {
                let _ = writeln!(
                    out,
                    "- {} ({}): {}",
                    l.goal,
                    l.created.date_naive(),
                    l.summary
                );
            }
        }
        match v.read_text(&profile_path(topic)) {
            Ok(p) if !p.trim().is_empty() => {
                let _ = write!(out, "\n## Learner profile\n{}\n", p.trim());
            }
            _ => out.push_str("\nNo learner profile for this topic yet.\n"),
        }
    }
    out
}

/// Search results as text.
pub fn search(v: &Vault, query: &str) -> String {
    let hits = v.search(query, 12);
    if hits.is_empty() {
        return format!("Nothing in the library matches \"{query}\".");
    }
    hits.iter()
        .map(|h| {
            let page = h.page.map(|p| format!(" (page {p})")).unwrap_or_default();
            format!("- {}{page}: {}", h.path, h.snippet.replace('\n', " "))
        })
        .collect::<Vec<_>>()
        .join("\n")
}
