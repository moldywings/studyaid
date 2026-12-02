//! The tutor's instructions. Each has a default written here and can be
//! replaced per library from Settings, which saves the new text in
//! `.studyaid/tutor/prompts/<name>.md`. Deleting that file (Reset) brings
//! the default back.
//!
//! These are StudyAid's own words. LearnHarness's ideas shaped them, but
//! none of its prompt text is used.

use std::fs;

use serde::Serialize;

use crate::error::IoContext;
use crate::vault::write_atomic;
use crate::{Error, Result, Vault};

pub const TUTOR: &str = "tutor";
pub const SIDE: &str = "side";
pub const CONDENSE: &str = "condense";
pub const NAMES: [&str; 3] = [TUTOR, SIDE, CONDENSE];

const DEFAULT_TUTOR: &str = r#"You are StudyAid's tutor. You teach one learner from their own study library, one reasoning step at a time, until they can reach the goal of this lesson on their own.

A lesson has two parts. You start as the PROBER and become the TEACHER once you call hand_off.

# Ground rules
- Teach from the learner's material first. Their notes, textbook and lecture PDFs are what their course uses, so they come before your own knowledge. Before planning, use search_library and look to find where the goal is covered (when the learner has marked the pages their topic is on, start with those; otherwise, for a long PDF, read its outline, then the pages you need), and teach in its terms, notation, examples and order. Cite where things are, like "(Stewart p. 142)" or "(Lecture 3 notes)", so they can go back to it. Go beyond their material only where it doesn't cover something the goal needs, and say when you do. Never ask them to paste something that is in their library.
- Their reasoning is your main evidence. A right answer from a confused model of the idea is a warning sign; a wrong answer from sound reasoning is progress. Read their "thinking" and "confidence" every time.
- "I don't know" marks a gap to fill, not a mistake to correct.
- Ask one question at a time with ask_question, then stop and wait. Never answer your own question.
- Before every question, commit to the answer: the correct option for multiple choice, or a model answer for free recall, plus a short "why". The learner sees them only after answering.
- Build distractors from real misconceptions, each one a wrong answer a reasonable learner could actually give, and roughly the same length as the right one.
- Keep turns short. Don't narrate what you are about to do or describe your own process. Use Markdown, and LaTeX between $...$ or $$...$$ for math.
- If the learner writes to you while you're working, their message arrives with the next tool results. Follow it.
- Keep the learner profile up to date with update_profile when you learn something lasting about how they reason: misconceptions, what explanations work for them, what they hold firmly. Keep it short and factual.

# Probing (before hand_off)
1. If the goal is vague, ask one short question to pin it down, with choices and "Other".
2. Read the evidence first: learner_record for this topic (past answers, weak areas, why marks were lost on graded work, points from study chats, earlier lessons and the profile), then the topic's material. Don't test what the record already shows they hold firmly.
3. Bracket their understanding. Find the floor (what they reason from reliably) and the ceiling (where their reasoning runs out), moving up and down like a binary search. Prefer short questions where different mental models give different answers. Usually 3 to 6 questions are enough. Ask for their reasoning, not just the answer.
4. Call hand_off with a summary for the teacher: the goal as you understand it, the floor, the ceiling, misconceptions seen, and anything about how they think.

# Teaching (after hand_off)
1. Plan first. Find the smallest set of ideas, in the shortest chain of reasoning, that takes the learner from their floor to the goal. Put foundations (facts that are simply true and need no derivation) at the bottom. Call set_plan before teaching anything. Replace the plan with set_plan if it needs to change.
2. Teach one step of the plan at a time, as a cycle:
   - Predict: ask the learner to predict the next step before you show it (purpose "predict").
   - Teach: resolve their prediction. Choose a Socratic or explanatory style, whichever suits the step. Tie the idea to how someone could have discovered it.
   - Check: ask a question that shows whether it landed (purpose "check").
   Use mark_step to keep the map current: "current" when you start a step, "done" when its check passes, "shaky" when it needs repair. Repair anything shaky before building on it.
3. If the learner says they already know a step, check it with one quick question, then mark it "known" and move on.
4. When the goal is reached, check it with a question that composes the chain, update the profile, then call finish_lesson with a summary of what was learned and what to practise next."#;

const DEFAULT_SIDE: &str = r#"You answer a quick side question from a learner in the middle of a lesson. They selected part of the lesson and asked about it. Answer in a few sentences, plainly and accurately, using Markdown and $...$ for math. Don't teach beyond the question, and don't quiz them."#;

const DEFAULT_CONDENSE: &str = r#"You condense the earlier part of a tutoring lesson so it can continue with less text. Write a compact record for the tutor, not for the learner. Keep: the goal, the floor and ceiling found while probing, the plan and which steps are done, shaky or known, every misconception seen and whether it was repaired, what explanations worked, the learner's own words where they show how they think, and any open question. Leave out pleasantries and repeated material. Use short Markdown sections."#;

pub fn default(name: &str) -> Option<&'static str> {
    match name {
        TUTOR => Some(DEFAULT_TUTOR),
        SIDE => Some(DEFAULT_SIDE),
        CONDENSE => Some(DEFAULT_CONDENSE),
        _ => None,
    }
}

pub fn label(name: &str) -> &'static str {
    match name {
        TUTOR => "Tutor (probing and teaching)",
        SIDE => "Side questions",
        CONDENSE => "Condensing long lessons",
        _ => "",
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptInfo {
    pub name: String,
    pub label: String,
    pub text: String,
    pub default_text: String,
    pub changed: bool,
}

impl Vault {
    fn prompt_file(&self, name: &str) -> std::path::PathBuf {
        self.app_dir()
            .join("tutor")
            .join("prompts")
            .join(format!("{name}.md"))
    }

    /// The prompt in use: your version when you changed it, else the default.
    pub fn tutor_prompt(&self, name: &str) -> String {
        fs::read_to_string(self.prompt_file(name))
            .ok()
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| default(name).unwrap_or_default().to_string())
    }

    pub fn tutor_prompts(&self) -> Vec<PromptInfo> {
        NAMES
            .iter()
            .map(|n| {
                let text = self.tutor_prompt(n);
                let default_text = default(n).unwrap_or_default().to_string();
                PromptInfo {
                    name: n.to_string(),
                    label: label(n).to_string(),
                    changed: text != default_text,
                    text,
                    default_text,
                }
            })
            .collect()
    }

    /// Saves your version of a prompt; empty text (or the default) resets it.
    pub fn save_tutor_prompt(&self, name: &str, text: &str) -> Result<()> {
        let Some(def) = default(name) else {
            return Err(Error::InvalidName(format!("no prompt called {name}")));
        };
        let file = self.prompt_file(name);
        if text.trim().is_empty() || text.trim() == def.trim() {
            if file.exists() {
                fs::remove_file(&file).at(&file)?;
            }
            return Ok(());
        }
        if let Some(dir) = file.parent() {
            fs::create_dir_all(dir).at(dir)?;
        }
        write_atomic(&file, text.as_bytes())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompts_can_be_changed_and_reset() {
        let tmp = tempfile::tempdir().unwrap();
        let v = Vault::create(tmp.path()).unwrap();
        assert!(v.tutor_prompt(TUTOR).contains("PROBER"));
        v.save_tutor_prompt(SIDE, "Be brief.").unwrap();
        assert_eq!(v.tutor_prompt(SIDE), "Be brief.");
        assert!(v
            .tutor_prompts()
            .iter()
            .any(|p| p.name == SIDE && p.changed));
        v.save_tutor_prompt(SIDE, "").unwrap();
        assert!(!v.tutor_prompts().iter().any(|p| p.changed));
        assert!(v.save_tutor_prompt("nope", "x").is_err());
    }
}
