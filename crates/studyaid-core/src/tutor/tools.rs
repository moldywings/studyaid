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
pub const FIGURE: &str = "figure";
pub const DEMO: &str = "demo";
pub const SHOW_IMAGE: &str = "show_image";
pub const IDEAS: &str = "known_ideas";
pub const PROBLEM: &str = "problem";
pub const CONCLUDE: &str = "conclude";
pub const FINISH_PRACTICE: &str = "finish_practice";
pub const WEB_SEARCH: &str = "web_search";
pub const FETCH_PAGE: &str = "fetch_page";

/// Tools the desktop shell carries out (show_image on a PDF is one too).
pub const OUTSIDE: &[&str] = &[WEB_SEARCH, FETCH_PAGE];

fn tool(name: &str, description: &str, schema: Value) -> Tool {
    Tool {
        name: name.into(),
        description: description.into(),
        schema,
    }
}

/// A lesson's tools, always in the same order, so the prompt's start stays
/// the same for the whole lesson (and stays cached). `research` adds web
/// search and page fetching.
pub fn all(research: bool) -> Vec<Tool> {
    pick(
        &[
            LOOK, SEARCH, RECORD, PROFILE, ASK, HAND_OFF, SET_PLAN, MARK_STEP, IDEAS, FIGURE, DEMO,
            SHOW_IMAGE, FINISH,
        ],
        research,
    )
}

/// A practice session's tools.
pub fn practice(research: bool) -> Vec<Tool> {
    pick(
        &[
            LOOK,
            SEARCH,
            RECORD,
            PROFILE,
            IDEAS,
            ASK,
            PROBLEM,
            CONCLUDE,
            FIGURE,
            DEMO,
            SHOW_IMAGE,
            FINISH_PRACTICE,
        ],
        research,
    )
}

fn pick(names: &[&str], research: bool) -> Vec<Tool> {
    let every = every();
    let mut out: Vec<Tool> = names
        .iter()
        .filter_map(|n| every.iter().find(|t| t.name == *n).cloned())
        .collect();
    if research {
        out.extend(
            every
                .iter()
                .filter(|t| t.name == WEB_SEARCH || t.name == FETCH_PAGE)
                .cloned(),
        );
    }
    out
}

fn every() -> Vec<Tool> {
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
            "Ask the learner one question and wait for their answer. Commit to the answer before asking. They answer with their reasoning in the same words, and may attach photos of their work. They can also say they don't know, and give a confidence (only sent when they set one).",
            json!({
                "type": "object",
                "properties": {
                    "kind": {"type": "string", "enum": ["multiple_choice", "free_recall", "choose"], "description": "multiple_choice: one right option, graded automatically. free_recall: they write an answer, which you grade against your committed answer. choose: options with no right answer (for preferences or clarifying the goal), plus Other."},
                    "purpose": {"type": "string", "enum": ["clarify", "probe", "predict", "check"]},
                    "prompt": {"type": "string", "description": "The question, in Markdown. Draw any graph it refers to with a plot or chart block."},
                    "options": {"type": "array", "items": {"type": "string"}, "description": "For multiple_choice and choose. Put a recommended choice first for choose."},
                    "correct": {"type": "integer", "description": "multiple_choice: the index of the right option, from 0"},
                    "answer": {"type": "string", "description": "free_recall: the model answer you will grade against"},
                    "why": {"type": "string", "description": "Why the answer is right, shown after they answer"},
                    "step": {"type": "string", "description": "The plan step this question belongs to, if any"},
                    "last_grade": {"type": "string", "enum": ["right", "partly", "wrong"], "description": "Your grade of the learner's last free recall answer, if you haven't given one yet"}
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
            json!({"type": "object", "properties": {"id": {"type": "string"}, "state": {"type": "string", "enum": ["todo", "current", "done", "shaky", "known"]}, "last_grade": {"type": "string", "enum": ["right", "partly", "wrong"], "description": "Your grade of the learner's last free recall answer, if you haven't given one yet"}}, "required": ["id", "state"], "additionalProperties": false}),
        ),
        tool(
            IDEAS,
            "The ideas already recorded for a topic from earlier lessons and its notes: propositions (with ids and how often they came up) and reasoning chains. Use it while probing to skip strands the learner has been taught, and when planning.",
            json!({"type": "object", "properties": {
                "topic": {"type": "string", "description": "Topic path; empty for this lesson's topic"},
                "query": {"type": "string", "description": "Words to narrow it down; empty for all"}
            }, "required": ["topic", "query"], "additionalProperties": false}),
        ),
        tool(
            FIGURE,
            "Show a precise static figure you draw as SVG: a diagram, a labeled sketch, a geometric construction. Give the svg a viewBox, width and height (about 600 wide), dark strokes on a white or transparent background, and labels of at least 14px in a common font. It's rendered and sent back to you as a picture: check it, and replace it (same id) if anything is off. For plots of functions or data use a plot or chart block in your text instead, and for flowcharts, cycles, mind maps and timelines a mermaid block.",
            json!({"type": "object", "properties": {
                "id": {"type": "string", "description": "To replace a figure you showed; leave empty for a new one"},
                "svg": {"type": "string"},
                "caption": {"type": "string", "description": "One line under the figure"},
                "alt": {"type": "string", "description": "What it shows, in words"}
            }, "required": ["svg", "caption"], "additionalProperties": false}),
        ),
        tool(
            DEMO,
            "Show an interactive demo the learner can play with: one self-contained HTML page (inline <style> and <script>, no network, no outside files or libraries) with sliders, buttons or a canvas that let them explore how something behaves. Keep it small and focused on one idea, with clear labels and readable numbers, sized to about 640 by 400. It runs in a sandbox; if it fails you'll be told, and can replace it (same id).",
            json!({"type": "object", "properties": {
                "id": {"type": "string", "description": "To replace a demo you showed; leave empty for a new one"},
                "title": {"type": "string"},
                "html": {"type": "string"},
                "caption": {"type": "string", "description": "What to try with it"}
            }, "required": ["title", "html", "caption"], "additionalProperties": false}),
        ),
        tool(
            SHOW_IMAGE,
            "Show an image from the learner's library, or part of a PDF page (a figure in their textbook), with arrows, boxes, circles and labels on it. Marks use a 0 to 1000 grid over the shown part (x right, y down). The result comes back to you as a picture; show it once without marks to see it, then add marks (same id) where they belong.",
            json!({"type": "object", "properties": {
                "id": {"type": "string", "description": "To replace an image you showed; leave empty for a new one"},
                "path": {"type": "string", "description": "An image (png, jpg, gif, webp) or a PDF in the library"},
                "page": {"type": "integer", "description": "PDFs: the page, from 1"},
                "region": {"type": "object", "description": "The part to show, as fractions of the width and height (0 to 1); leave out for all of it", "properties": {"x": {"type": "number"}, "y": {"type": "number"}, "w": {"type": "number"}, "h": {"type": "number"}}, "required": ["x", "y", "w", "h"], "additionalProperties": false},
                "marks": {"type": "array", "items": {"type": "object", "properties": {
                    "kind": {"type": "string", "enum": ["arrow", "box", "circle", "label"]},
                    "x": {"type": "number"}, "y": {"type": "number"},
                    "x2": {"type": "number", "description": "arrow: where it points; box: far corner; circle: x of a point on its edge"},
                    "y2": {"type": "number"},
                    "text": {"type": "string", "description": "A label at x, y"}
                }, "required": ["kind", "x", "y"], "additionalProperties": false}},
                "caption": {"type": "string"}
            }, "required": ["path", "caption"], "additionalProperties": false}),
        ),
        tool(
            FINISH,
            "End the lesson once the goal is reached and checked.",
            json!({"type": "object", "properties": {"summary": {"type": "string", "description": "What was learned, and what to practice next"}, "last_grade": {"type": "string", "enum": ["right", "partly", "wrong"], "description": "Your grade of the learner's last free recall answer, if you haven't given one yet"}}, "required": ["summary"], "additionalProperties": false}),
        ),
        tool(
            PROBLEM,
            "Give the learner one practice problem and wait for their work. Commit to the full solution first; they see it only when you conclude. One problem is open at a time. They can hand in text, a drawing or code (as answer_kind says), ask you for a hint, or write to you while they work.",
            json!({
                "type": "object",
                "properties": {
                    "mode": {"type": "string", "enum": ["recall", "discrimination", "composition"], "description": "recall: bring one idea to mind from a fresh cue. discrimination: tell it apart from a look-alike. composition: run a whole chain of ideas on a new problem."},
                    "template": {"type": "string", "enum": ["plain", "reverse", "discriminate", "probe_premises"], "description": "reverse: give the result, ask for what produced it. discriminate: two look-alike cases, say which idea applies and why. probe_premises: a claim with a hidden false assumption to find. plain: anything else."},
                    "ideas": {"type": "array", "items": {"type": "string"}, "description": "The ideas it practices, in a few words each"},
                    "reviews": {"type": "array", "items": {"type": "string"}, "description": "Ids of the ideas or flashcards the answer depends on, from the review list or known_ideas. Their next review is scheduled from how the learner does, so only list what the problem really tests."},
                    "prompt": {"type": "string", "description": "The problem, in Markdown. Draw any graph it refers to with a plot or chart block."},
                    "answer_kind": {"type": "string", "enum": ["text", "drawing", "code"], "description": "drawing: they draw on a pad (over background when given) and you get the picture. code: they write JavaScript that is run against your tests in a sandbox."},
                    "background": {"type": "string", "description": "drawing: the id of a figure or image you showed in this session to draw over; leave empty for a blank pad"},
                    "code": {"type": "object", "description": "code: what they start from and the tests run on their code", "properties": {
                        "starter": {"type": "string", "description": "JavaScript they start from, like a function to fill in"},
                        "tests": {"type": "array", "items": {"type": "object", "properties": {
                            "name": {"type": "string"},
                            "expr": {"type": "string", "description": "A JavaScript expression using their code, like \"slope(0, 0, 2, 4)\""},
                            "expected": {"description": "The value it should give (compared as JSON)"}
                        }, "required": ["name", "expr", "expected"], "additionalProperties": false}}
                    }, "required": ["starter", "tests"], "additionalProperties": false},
                    "solution": {"type": "string", "description": "The full worked solution, in Markdown, committed before they start"}
                },
                "required": ["mode", "template", "ideas", "prompt", "answer_kind", "solution"],
                "additionalProperties": false
            }),
        ),
        tool(
            CONCLUDE,
            "Close the open problem and show the learner your committed solution, with your verdict on their work. Call it when they've solved it, when they're stuck after hints, or when they give up.",
            json!({"type": "object", "properties": {
                "problem": {"type": "string", "description": "The problem's id, like \"p3\""},
                "verdict": {"type": "string", "enum": ["solved", "partly", "missed", "gave_up"]},
                "feedback": {"type": "string", "description": "What was right, what wasn't and why, in a few sentences"},
                "missed": {"type": "array", "items": {"type": "string"}, "description": "When not everything the problem reviews went wrong: the ids that did. Leave out when solved, or when all of it went wrong."}
            }, "required": ["problem", "verdict", "feedback"], "additionalProperties": false}),
        ),
        tool(
            FINISH_PRACTICE,
            "End the practice session (when the learner asks, or after a good run).",
            json!({"type": "object", "properties": {"summary": {"type": "string", "description": "How it went: what's solid now, what's still shaky, what to practice next"}}, "required": ["summary"], "additionalProperties": false}),
        ),
        tool(
            WEB_SEARCH,
            "Search the web when the learner's library doesn't cover something. Returns titles, links and snippets. Say when you use the web, and cite the page.",
            json!({"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"], "additionalProperties": false}),
        ),
        tool(
            FETCH_PAGE,
            "Read a web page's text (from a link found with web_search or given by the learner).",
            json!({"type": "object", "properties": {"url": {"type": "string"}}, "required": ["url"], "additionalProperties": false}),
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
