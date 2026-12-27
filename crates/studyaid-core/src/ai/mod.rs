//! Bring-your-own AI: provider request shapes, prices, the spending record
//! and the guard that keeps spending under the user's limits.
//!
//! Nothing here sends anything over the network; the desktop shell does that
//! and runs every request through [`guard::Guard`] first.

pub mod annotate;
pub mod assistant;
pub mod chat_review;
pub mod concepts;
pub mod convo;
pub mod sort_notes;
pub mod speech;
pub mod grading;
pub mod graphs;
pub mod guard;
pub mod ledger;
pub mod pricing;
pub mod projects;
pub mod provider;
pub mod tasks;

/// The line added to every system prompt so the AI writes in the app's
/// language. `None` for English (the prompts are already in English) and for
/// languages StudyAid doesn't know.
pub fn language_note(code: &str) -> Option<String> {
    let name = match code {
        "ja" => "Japanese (日本語)",
        _ => return None,
    };
    Some(format!(
        "\n\nLanguage: the student uses StudyAid in {name}. Write everything the student will read in {name}: \
         answers, explanations, hints, feedback, flashcards, questions, exam problems, lesson text and plan step names. \
         Keep anything a program reads exactly as asked: JSON keys, enum values, tool names and their arguments' fixed values, \
         file paths, note names the student already has, code, math notation, and the plot, chart and diagram block formats. \
         If the student writes to you in another language or asks for one, follow them."
    ))
}

/// `system` with the language note added when one applies.
pub fn with_language(system: &str, code: &str) -> String {
    match language_note(code) {
        Some(note) => format!("{system}{note}"),
        None => system.to_string(),
    }
}

#[cfg(test)]
mod language_tests {
    use super::*;

    #[test]
    fn english_adds_nothing() {
        assert_eq!(with_language("Teach.", "en"), "Teach.");
        assert_eq!(with_language("Teach.", "xx"), "Teach.");
    }

    #[test]
    fn japanese_asks_for_japanese() {
        let s = with_language("Teach.", "ja");
        assert!(s.starts_with("Teach."));
        assert!(s.contains("Japanese"));
        assert!(s.contains("JSON keys"));
    }
}
