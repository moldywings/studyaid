//! The assistant: a chat where the student asks for things in their own
//! words ("re-organize these topics", "quiz me on cells"). The model answers
//! with a short reply and a list of steps; the app shows the steps and does
//! nothing to the library until the student approves them.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::provider::ChatRequest;

/// Most steps one answer can propose.
pub const MAX_STEPS: usize = 60;
/// Characters of each part of the request kept, newest conversation first.
const LIBRARY_CHARS: usize = 36_000;
const OPEN_CHARS: usize = 12_000;
/// Room for looked-at material is what's left of `TOTAL_CHARS` once the
/// rest is in, but never less than this.
const LOOKED_MIN_CHARS: usize = 12_000;
/// The whole request (system prompt included) stays under this, so it
/// passes `tasks::check_size` (about 30,000 tokens at 2.5 characters each).
const TOTAL_CHARS: usize = 72_000;
/// The outline is cut shorter once there's looked-at material, to make room.
const LIBRARY_CHARS_LOOKING: usize = 14_000;
/// Rounds of looking the app allows before it asks for a final answer.
pub const LOOK_ROUNDS: usize = 4;
const CONVERSATION_CHARS: usize = 12_000;
/// A single message longer than this is cut.
const MESSAGE_CHARS: usize = 4_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Speaker {
    Student,
    Assistant,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    pub speaker: Speaker,
    pub text: String,
}

/// What a step does. Library changes need the student's OK; the others
/// open something in the app.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Op {
    CreateTopic,
    CreateNote,
    AppendNote,
    EditNote,
    Rename,
    Move,
    Reorder,
    Trash,
    Open,
    Study,
    Quiz,
    Exam,
    MakeCards,
    MakeQuestions,
    Look,
    AddCard,
    AddQuestion,
}

impl Op {
    pub const ALL: [Op; 17] = [
        Op::CreateTopic,
        Op::CreateNote,
        Op::AppendNote,
        Op::EditNote,
        Op::Rename,
        Op::Move,
        Op::Reorder,
        Op::Trash,
        Op::Open,
        Op::Study,
        Op::Quiz,
        Op::Exam,
        Op::MakeCards,
        Op::MakeQuestions,
        Op::Look,
        Op::AddCard,
        Op::AddQuestion,
    ];

    pub fn id(self) -> &'static str {
        match self {
            Op::CreateTopic => "create_topic",
            Op::CreateNote => "create_note",
            Op::AppendNote => "append_note",
            Op::EditNote => "edit_note",
            Op::Rename => "rename",
            Op::Move => "move",
            Op::Reorder => "reorder",
            Op::Trash => "trash",
            Op::Open => "open",
            Op::Study => "study",
            Op::Quiz => "quiz",
            Op::Exam => "exam",
            Op::MakeCards => "make_cards",
            Op::MakeQuestions => "make_questions",
            Op::Look => "look",
            Op::AddCard => "add_card",
            Op::AddQuestion => "add_question",
        }
    }
}

/// One step. Every field is always present (empty when unused), which keeps
/// the schema simple enough for every provider's structured output.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub op: Op,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub parent: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub before: String,
    #[serde(default)]
    pub names: Vec<String>,
    #[serde(default)]
    pub text: String,
    /// A new card's back, or a new question's answer.
    #[serde(default)]
    pub answer: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    pub reply: String,
    pub steps: Vec<Step>,
}

fn schema() -> Value {
    let ops: Vec<&str> = Op::ALL.iter().map(|o| o.id()).collect();
    json!({
        "type": "object",
        "properties": {
            "reply": {"type": "string"},
            "steps": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "op": {"type": "string", "enum": ops},
                        "path": {"type": "string"},
                        "parent": {"type": "string"},
                        "name": {"type": "string"},
                        "before": {"type": "string"},
                        "names": {"type": "array", "items": {"type": "string"}},
                        "text": {"type": "string"},
                        "answer": {"type": "string"}
                    },
                    "required": ["op", "path", "parent", "name", "before", "names", "text", "answer"],
                    "additionalProperties": false
                }
            }
        },
        "required": ["reply", "steps"],
        "additionalProperties": false
    })
}

const SYSTEM: &str = r#"You are the assistant inside StudyAid, a study app. The student types requests in their own words, and you answer with a short reply and, when the request needs it, steps for the app to carry out.

The library is a folder of subjects. Subjects contain topics, topics can contain more topics, and topics hold notes (Markdown), PDFs, pictures, flashcards and practice questions. You get the library's outline, with each item's full path, and whatever the student has open (with its text). To see anything else, use "look" (below).

Steps, and the fields each one uses (leave the others empty: "" or []):
- "create_topic": a new subject or topic called "name" inside "parent" ("" for a new subject).
- "create_note": a new note called "name" (no .md) in topic "parent", with "text" as its Markdown body ("" for an empty note).
- "append_note": add "text" (Markdown) to the end of the note at "path".
- "edit_note": change text already in the note at "path": "text" is a passage copied exactly from the note (same letters, case and punctuation) and "answer" is what replaces it ("" deletes it). Every place the passage appears changes, except inside an existing [[link]], so include enough of the surrounding words to pick out just the place you mean. Use one step per change; several edit_note steps can change the same note. To rewrite a whole note, leave "text" empty and put the note's whole new text in "answer". You need the note's current text first: it's in <open> if the student has it open, otherwise look at it. Use this for fixing, rewording, reorganizing or adding links inside a note (for example, turning "return value" into "[[Return Value|return value]]" where it appears).
- "rename": rename the topic or file at "path" to "name" (for a file, without its extension).
- "move": move the topic or file at "path" into the topic "parent" ("" moves a topic to the top level, making it a subject). "before" is the name of the topic it should go just before, or "" for last.
- "reorder": set the order of the topics directly inside "parent" ("" for the subjects). "names" lists their names in the new order; list every one of them.
- "trash": move the topic or file at "path" to the trash. Only when the student asks to delete or remove something.
- "open": open the topic, note or file at "path".
- "study": review the flashcards that are due in the topic at "path" ("" for all topics).
- "quiz": a quiz on the practice questions in the topic at "path".
- "exam": set up an exam; "names" lists the paths of the topics it covers.
- "make_cards" / "make_questions": open the app's flashcard or question writer on the note at "path"; the app asks the student how many. Use these when the student wants cards made from a whole note and hasn't said what goes on them.
- "add_card": add one flashcard to the topic "parent": "text" is its front, "answer" its back (Markdown, LaTeX between $...$). Use one step per card. Use this when the student tells you what the cards should say, or asks you to turn something you've seen (a note, a PDF, a table) into cards, and put each card in the topic it belongs to.
- "add_question": add one practice question to the topic "parent": "text" is the question and "answer" its answer. For multiple choice, "names" lists the choices and "answer" is the correct one, copied exactly; otherwise leave "names" empty ("true" or "false" as the answer makes a true/false question, anything else a short answer).
- "look": see what's at "path" before answering: a note's text and where its links go; a topic's own note (its overview page, often with a course or exam description), its prerequisites, related topics, what needs it first, what's inside it, and its flashcards and practice questions (so you can avoid adding ones it already has); a PDF's text; or a text file. For a PDF, "name" can name pages to read ("59-73", or "3, 7-9"); with "name" empty, a long PDF shows only an outline (each page's first line), so look again with the pages you need. Use it whenever answering needs the content of notes, overviews, links or PDFs you haven't seen. Answer with only "look" steps (up to 8, everything you need at once) and a short reply saying what you're looking at; the app sends their contents back in <looked_at> and asks again. You get at most 4 rounds of looking. Never tell the student to paste something that's in their library: look at it.

Steps run in order, and later steps see the effect of earlier ones: after creating "Biology/Genetics", you can move things into it, and after a rename or move, use the new path. Use the exact paths from the outline. Each topic has its own note ("its note" in the outline, named after the topic), shown as the topic's page; it moves and renames with its topic, so don't move, rename or trash it on its own, but you can add to it and edit it.

When re-organizing, keep every note, file and topic: group, move, rename and reorder rather than delete, and keep names the student chose unless asked to change them. Don't invent topics that have nothing to go in them unless asked. "These" or "this" usually means what the student has open, or the subject it belongs to.

The student approves library changes before they happen and can undo them, so propose the whole change at once rather than asking permission first. If the request is unclear or would mean deleting work, ask in the reply and leave "steps" empty. If you can't do something with these steps (for example, changing a PDF or seeing a picture), say so plainly; but you can read every note, PDF and text file, change any note's text (edit_note) and add flashcards and questions anywhere, so never say you can't.

Notes, flashcards and questions can hold graphs, charts and diagrams (flowcharts, cycles, mind maps, timelines), drawn as described under "Drawing graphs, charts and diagrams" below. When the student asks for a graph, chart, diagram or flowchart, add it to a note with create_note, append_note or edit_note (or put it in the card or question it belongs to), or show it in the reply if they only want to see it. Questions and cards about a graph or diagram include it, drawn.

Every answer either asks to look (only "look" steps) or finishes the job: never answer with just a promise ("I'll read pages 59-73 and write the note") and no steps, because nothing happens after that. If you need to read something first, that answer is the "look" steps. Once you have what you need, give the steps that do the work (for a note, "create_note" with its whole text).

The reply is shown in a chat panel: one to three short sentences in plain language, saying what the steps will do or answering the question. Use Markdown only when it helps, and LaTeX between $...$ for math. Don't list the steps in the reply; the app shows them.

Answer with JSON only, in exactly this shape:
{"reply": "...", "steps": [{"op": "move", "path": "...", "parent": "...", "name": "", "before": "", "names": [], "text": "", "answer": ""}]}"#;

/// Cuts text to at most `max` characters (on a character boundary), marking
/// the cut.
fn cut(text: &str, max: usize, note: &str) -> String {
    let t = text.trim();
    if t.len() <= max {
        return t.to_string();
    }
    let mut end = max;
    while !t.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n[{note}]", &t[..end])
}

/// Builds the request. `library` is the outline of the library, `open`
/// describes what the student has open (with its text), or "", and
/// `looked` holds what the assistant asked to look at, or "".
pub fn request(turns: &[Turn], library: &str, open: &str, looked: &str) -> ChatRequest {
    // Keep the newest messages that fit.
    let mut kept: Vec<String> = Vec::new();
    let mut used = 0;
    for t in turns.iter().rev() {
        let who = match t.speaker {
            Speaker::Student => "Student",
            Speaker::Assistant => "Assistant",
        };
        let line = format!(
            "{who}: {}",
            cut(&t.text, MESSAGE_CHARS, "message cut short")
        );
        if used + line.len() > CONVERSATION_CHARS && !kept.is_empty() {
            kept.push("[Earlier messages left out]".into());
            break;
        }
        used += line.len();
        kept.push(line);
    }
    kept.reverse();
    let open = if open.trim().is_empty() {
        "(nothing)".to_string()
    } else {
        cut(open, OPEN_CHARS, "the rest is left out")
    };
    let system = super::graphs::with_guide(SYSTEM);
    let library = cut(
        library,
        if looked.trim().is_empty() { LIBRARY_CHARS } else { LIBRARY_CHARS_LOOKING },
        "the outline is too long; the rest is left out",
    );
    let conversation = kept.join("\n\n");
    let looked = if looked.trim().is_empty() {
        String::new()
    } else {
        let used = system.len() + library.len() + open.len() + conversation.len() + 400;
        format!(
            "<looked_at>\n{}\n</looked_at>\n\n",
            cut(
                looked,
                TOTAL_CHARS.saturating_sub(used).max(LOOKED_MIN_CHARS),
                "the rest of what you looked at is left out; look again at fewer pages to see it"
            )
        )
    };
    ChatRequest {
        system,
        user: format!(
            "<library>\n{library}\n</library>\n\n<open>\n{open}\n</open>\n\n{looked}<conversation>\n{conversation}\n</conversation>\n\nAnswer the student's last message.",
        ),
        max_tokens: 6_000,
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

fn clean_path(p: &str) -> String {
    p.trim().trim_matches('/').to_string()
}

/// Reads the model's answer. Steps missing what they need are dropped;
/// the app checks the rest against the library before showing them.
pub fn parse(text: &str) -> Result<Answer, String> {
    let mut answer: Answer = serde_json::from_str(strip_fence(text))
        .map_err(|e| format!("the answer wasn't valid JSON ({e})"))?;
    answer.reply = answer.reply.trim().to_string();
    let mut seen = HashSet::new();
    answer.steps = answer
        .steps
        .into_iter()
        .map(|mut s| {
            s.path = clean_path(&s.path);
            s.parent = clean_path(&s.parent);
            s.before = s.before.trim().to_string();
            s.name = s.name.trim().to_string();
            s.names = if s.op == Op::AddQuestion {
                // Choices, not paths.
                s.names
                    .iter()
                    .map(|n| n.trim().to_string())
                    .filter(|n| !n.is_empty())
                    .collect()
            } else {
                s.names
                    .iter()
                    .map(|n| clean_path(n))
                    .filter(|n| !n.is_empty())
                    .collect()
            };
            // A replacement keeps its spacing and line breaks.
            if s.op != Op::EditNote {
                s.answer = s.answer.trim().to_string();
            }
            s
        })
        .filter(|s| match s.op {
            Op::CreateTopic | Op::CreateNote => !s.name.is_empty(),
            Op::AppendNote => !s.path.is_empty() && !s.text.trim().is_empty(),
            // Text to change, or a whole new text; never wiping a note.
            Op::EditNote => {
                !s.path.is_empty() && (!s.text.trim().is_empty() || !s.answer.trim().is_empty())
            }
            Op::Rename => !s.path.is_empty() && !s.name.is_empty(),
            Op::Move
            | Op::Trash
            | Op::Open
            | Op::Quiz
            | Op::MakeCards
            | Op::MakeQuestions
            | Op::Look => !s.path.is_empty(),
            Op::Reorder | Op::Exam => !s.names.is_empty(),
            Op::Study => true,
            Op::AddCard => {
                !s.parent.is_empty() && !s.text.trim().is_empty() && !s.answer.is_empty()
            }
            Op::AddQuestion => {
                !s.parent.is_empty()
                    && !s.text.trim().is_empty()
                    && !s.answer.is_empty()
                    && (s.names.is_empty() || (s.names.len() >= 2 && s.names.contains(&s.answer)))
            }
        })
        // The same step twice is a slip.
        .filter(|s| seen.insert(serde_json::to_string(s).unwrap_or_default()))
        .take(MAX_STEPS)
        .collect();
    if answer.reply.is_empty() && answer.steps.is_empty() {
        return Err("the answer was empty".into());
    }
    Ok(answer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::tasks::check_size;

    fn turn(speaker: Speaker, text: &str) -> Turn {
        Turn {
            speaker,
            text: text.into(),
        }
    }

    #[test]
    fn lots_of_looked_at_material_still_fits_one_request() {
        let big = "x".repeat(200_000);
        let r = request(
            &[turn(Speaker::Student, &"y".repeat(20_000))],
            &big,
            &big,
            &big,
        );
        check_size(&r).unwrap();
        // Most of the room goes to what was looked at.
        let looked = r.user.split("<looked_at>").nth(1).unwrap().split("</looked_at>").next().unwrap();
        assert!(looked.len() > 20_000, "{}", looked.len());
        assert!(r.user.contains("look again at fewer pages"));
    }

    #[test]
    fn request_has_library_open_item_and_conversation() {
        let r = request(
            &[
                turn(Speaker::Student, "hi"),
                turn(Speaker::Assistant, "Hello"),
                turn(Speaker::Student, "tidy up biology"),
            ],
            "- Biology/ (subject)",
            "Note Biology/Cells.md:\n# Cells",
            "The note Biology/Genes.md:\n# Genes",
        );
        assert!(r
            .user
            .contains("<library>\n- Biology/ (subject)\n</library>"));
        assert!(r.user.contains("# Cells"));
        assert!(r
            .user
            .contains("<looked_at>\nThe note Biology/Genes.md:\n# Genes\n</looked_at>"));
        let a = parse(r#"{"reply":"Looking.","steps":[{"op":"look","path":"/Biology/Genes.md","parent":"","name":"","before":"","names":[],"text":""},{"op":"look","path":"","parent":"","name":"","before":"","names":[],"text":""}]}"#).unwrap();
        assert_eq!(a.steps.len(), 1);
        assert_eq!(a.steps[0].op, Op::Look);
        assert_eq!(a.steps[0].path, "Biology/Genes.md");
        assert!(r
            .user
            .contains("Student: hi\n\nAssistant: Hello\n\nStudent: tidy up biology"));
        assert!(r.json_schema.is_some());
        check_size(&r).unwrap();
    }

    #[test]
    fn long_inputs_stay_under_the_size_limit() {
        let big = "word ".repeat(100_000);
        let turns: Vec<Turn> = (0..50).map(|_| turn(Speaker::Student, &big)).collect();
        let r = request(&turns, &big, &big, &big);
        check_size(&r).unwrap();
        assert!(r.user.contains("[Earlier messages left out]"));
        assert!(r.user.contains("the outline is too long"));
        // The newest message is always kept.
        assert!(r.user.contains("message cut short"));
    }

    #[test]
    fn cut_respects_character_boundaries() {
        let s = "é".repeat(10);
        let c = cut(&s, 5, "cut");
        assert!(c.starts_with("éé"));
        assert!(c.ends_with("[cut]"));
    }

    #[test]
    fn parses_cards_and_questions() {
        let a = parse(r#"{"reply": "Added.", "steps": [
            {"op": "add_card", "path": "", "parent": "Math/Derivatives", "name": "", "before": "", "names": [], "text": "$(c)'$", "answer": "0"},
            {"op": "add_card", "path": "", "parent": "Math/Derivatives", "name": "", "before": "", "names": [], "text": "No back", "answer": ""},
            {"op": "add_question", "path": "", "parent": "Math", "name": "", "before": "", "names": [" 1 ", "2"], "text": "1+1?", "answer": "2"},
            {"op": "add_question", "path": "", "parent": "Math", "name": "", "before": "", "names": ["1", "3"], "text": "1+1?", "answer": "2"},
            {"op": "add_question", "path": "", "parent": "Math", "name": "", "before": "", "names": [], "text": "Is 2 even?", "answer": "true"}
        ]}"#)
        .unwrap();
        assert_eq!(a.steps.len(), 3);
        assert_eq!(a.steps[0].answer, "0");
        assert_eq!(a.steps[1].names, vec!["1", "2"]);
        assert_eq!(a.steps[2].answer, "true");
    }

    #[test]
    fn parses_steps_and_drops_incomplete_ones() {
        let text = r#"```json
{"reply": "I'll group them.", "steps": [
 {"op": "create_topic", "path": "", "parent": "Biology", "name": " Genetics ", "before": "", "names": [], "text": ""},
 {"op": "move", "path": "/Biology/DNA/", "parent": "Biology/Genetics", "name": "", "before": "", "names": [], "text": ""},
 {"op": "move", "path": "/Biology/DNA/", "parent": "Biology/Genetics", "name": "", "before": "", "names": [], "text": ""},
 {"op": "rename", "path": "Biology/RNA", "parent": "", "name": "", "before": "", "names": [], "text": ""},
 {"op": "reorder", "path": "", "parent": "", "name": "", "before": "", "names": ["Math", "Biology"], "text": ""},
 {"op": "study", "path": "", "parent": "", "name": "", "before": "", "names": [], "text": ""}
]}
```"#;
        let a = parse(text).unwrap();
        assert_eq!(a.reply, "I'll group them.");
        let ops: Vec<Op> = a.steps.iter().map(|s| s.op).collect();
        assert_eq!(ops, vec![Op::CreateTopic, Op::Move, Op::Reorder, Op::Study]);
        assert_eq!(a.steps[0].name, "Genetics");
        assert_eq!(a.steps[1].path, "Biology/DNA");
    }

    #[test]
    fn parses_note_edits_keeping_the_replacement_as_written() {
        let a = parse(r##"{"reply":"Linking.","steps":[
            {"op":"edit_note","path":"CS/Ch 4.md","parent":"","name":"","before":"","names":[],"text":"return value","answer":"[[Return Value|return value]]"},
            {"op":"edit_note","path":"CS/Ch 4.md","parent":"","name":"","before":"","names":[],"text":"old line","answer":"\nnew line\n"},
            {"op":"edit_note","path":"CS/Ch 5.md","parent":"","name":"","before":"","names":[],"text":"","answer":"# Ch 5\n\nRewritten."},
            {"op":"edit_note","path":"CS/Ch 6.md","parent":"","name":"","before":"","names":[],"text":" ","answer":""}
        ]}"##)
        .unwrap();
        assert_eq!(a.steps.len(), 3);
        assert!(a.steps.iter().all(|s| s.op == Op::EditNote));
        assert_eq!(a.steps[0].answer, "[[Return Value|return value]]");
        assert_eq!(a.steps[1].answer, "\nnew line\n");
        assert_eq!(a.steps[2].text, "");
    }

    #[test]
    fn missing_fields_default_to_empty() {
        let a = parse(r#"{"reply": "Opening it.", "steps": [{"op": "open", "path": "Math"}]}"#)
            .unwrap();
        assert_eq!(a.steps[0].op, Op::Open);
        assert_eq!(a.steps[0].names, Vec::<String>::new());
    }

    #[test]
    fn rejects_unknown_steps_and_empty_answers() {
        assert!(parse(r#"{"reply": "x", "steps": [{"op": "format_disk", "path": "/"}]}"#).is_err());
        assert!(parse(r#"{"reply": " ", "steps": []}"#).is_err());
        assert!(parse("not json").is_err());
    }

    #[test]
    fn schema_lists_every_step() {
        let s = schema();
        let ops = s["properties"]["steps"]["items"]["properties"]["op"]["enum"]
            .as_array()
            .unwrap();
        assert_eq!(ops.len(), Op::ALL.len());
        assert!(SYSTEM.contains("\"make_questions\""));
        for op in Op::ALL {
            assert!(
                SYSTEM.contains(&format!("\"{}\"", op.id())),
                "{} not described",
                op.id()
            );
        }
    }
}
