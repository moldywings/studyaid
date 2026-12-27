//! How answers are judged. Every place the AI grades (quizzes, exams,
//! worksheets, photos of working, lessons and practice) gets the same
//! standard, so an answer isn't right in one and wrong in another.

use serde::{Deserialize, Serialize};

/// What an answer has to show to count as right.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Grading {
    /// Show that you understand it: wording and slips don't matter, gaps do.
    #[default]
    Understanding,
    /// Precise terms, notation and results, as a strict exam would want.
    Exact,
}

const UNDERSTANDING: &str = r#"Grading standard: grade what the answer shows the student understands, not how closely it matches the model answer.

These never make an answer wrong, or cost marks:
- Different wording, order, notation or an everyday word in place of the technical one, when the meaning is clear.
- Spelling, grammar and typing slips, when it's clear which word was meant (not when the slip makes it a different term, like "meiosis" for "mitosis").
- Equivalent forms and sensible rounding (1/2 and 0.5, 3.1 for 3.14).
- Leaving out something the model answer mentions but the question didn't ask for. The model answer is one good answer, not a checklist.

A small slip (an arithmetic or sign slip, a dropped unit, a minor detail left out) on otherwise sound reasoning costs a little, and the answer still counts as right. If you can see only a wrong final result, with no reasoning behind it, treat it as wrong: there's nothing to show that it was a slip.

These do count, so don't wave them through:
- The key idea, step or condition the question is about is missing, wrong or reversed (cause and effect, which quantity, which direction).
- It's too vague to tell whether they understand: it restates the question, names a term without saying what was asked about it, or would fit several different answers.
- It contradicts itself, or a right result comes from wrong reasoning.
Don't fill in gaps with what they probably meant, and don't give marks for length, effort or confidence.

When the question itself asks for precision (name the term, quote the definition, give exact units or significant figures, spell a vocabulary word, write code that runs), that precision is part of the answer."#;

const EXACT: &str = r#"Grading standard: the student has asked for exact grading, as on a strict exam. Hold the answer to the precise terms, notation, units, conditions and final result that a careful textbook answer would have.
- A vague or everyday word where there's a proper term, a missing condition or unit, an arithmetic slip, or wrong rounding costs real marks. An answer with one of these is partly right, not right.
- Different phrasing that is just as precise is still fully right, and so are other correct answers and equivalent forms. Don't take marks off for style, or for leaving out something the question didn't ask for.
- Don't fill in gaps with what they probably meant."#;

const UNDERSTANDING_SCORES: &str = r#"Scores: 1 when it shows the understanding asked for, even if worded loosely or misspelled; 0.8 to 0.9 when a small slip is all that's wrong; 0.4 to 0.6 when part of it is right but something that matters is missing or wrong; 0.1 to 0.3 when only a fragment is right; 0 when it's wrong, blank or says nothing. Set "correct" to true exactly when the score is 0.7 or more."#;

const EXACT_SCORES: &str = r#"Scores: 1 when it's complete and precise; 0.4 to 0.6 when the idea is right but it's imprecise, incomplete or has a slip; 0.1 to 0.3 when only a fragment is right; 0 when it's wrong, blank or says nothing. Set "correct" to true exactly when the score is 0.7 or more."#;

const FEEDBACK: &str = r#"Feedback should be worth reading. For a right answer, one short sentence is enough: don't list ways to word it better or repeat the model answer back. Mention a small slip once, plainly. For anything less, name the exact gap or mistake and the point that closes it. Praise only what was actually good."#;

const TUTOR_UNDERSTANDING: &str = r#"In a lesson, grade free recall "right" when it shows the idea, small slips included; "partly" when something that matters is missing or wrong; "wrong" otherwise. On practice problems, "solved" includes work with a small slip: point it out in a sentence and conclude, rather than sending them back to polish it.
- Don't chase perfect answers. Once they've shown they understand a point, move on. Never ask them to reword, tidy up or repeat an answer that is already right.
- Don't let them through for free either. When you can't tell whether they understand, ask one short, pointed follow-up about the exact thing that's unclear, instead of marking it wrong or assuming the best. If the follow-up shows a gap, teach it."#;

const TUTOR_EXACT: &str = r#"In a lesson, grade free recall "right" only when it's complete and precise; "partly" when the idea is there but it's imprecise, incomplete or has a slip; "wrong" otherwise. On practice problems, "solved" means complete and precise: say what to tighten and let them fix it once before concluding.
- When only the precision is off, say exactly what is imprecise and what the precise version is. Don't reteach an idea they've shown they understand."#;

const TUTOR_BOTH: &str = r#"- Make every question earn its place: its answer should be able to change what you do next. Don't ask again, in other words, something they've already shown, and don't ask something they can answer by copying what you just wrote or what the question gives away. To check an idea you've just taught, use a new case, a consequence or a "why", not the example you taught it with.
- When you review something they've learned before, have them bring it back from memory before you show it, and go deeper or sideways from there (a new situation, a look-alike, a combination) rather than going over it the same way.
- Give credit for what they did, not for what you supplied: after a hint that gives the key step away, check it on a fresh case before treating it as learned.
- If the learner asks you to be stricter or easier (exact wording for a test, or just the gist), do that for the rest of the session."#;

impl Grading {
    /// For a request that scores answers from 0 to 1.
    pub fn scoring(self) -> String {
        let (standard, scores) = match self {
            Grading::Understanding => (UNDERSTANDING, UNDERSTANDING_SCORES),
            Grading::Exact => (EXACT, EXACT_SCORES),
        };
        format!("{standard}\n\n{scores}\n\n{FEEDBACK}")
    }

    /// For the tutor's instructions, in lessons and practice.
    pub fn tutoring(self) -> String {
        let (standard, tutor) = match self {
            Grading::Understanding => (UNDERSTANDING, TUTOR_UNDERSTANDING),
            Grading::Exact => (EXACT, TUTOR_EXACT),
        };
        format!("# Judging answers\nThis is how strict to be, unless the learner asks for something else.\n\n{standard}\n\n{tutor}\n{TUTOR_BOTH}\n\n{FEEDBACK}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_two_standards_differ_where_it_matters() {
        let (u, e) = (Grading::Understanding, Grading::Exact);
        assert_eq!(Grading::default(), u);
        assert!(u.scoring().contains("0.8 to 0.9 when a small slip"));
        assert!(!e.scoring().contains("0.8 to 0.9"));
        assert!(u.tutoring().contains("Don't chase perfect answers"));
        assert!(!e.tutoring().contains("Don't chase perfect answers"));
        for g in [u, e] {
            assert!(g.tutoring().contains("Make every question earn its place"));
            assert!(g.scoring().contains("Don't fill in gaps"));
        }
    }

    #[test]
    fn saved_as_plain_words() {
        assert_eq!(serde_json::to_string(&Grading::Exact).unwrap(), "\"exact\"");
        assert_eq!(serde_json::from_str::<Grading>("\"understanding\"").unwrap(), Grading::Understanding);
    }
}
