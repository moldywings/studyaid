//! A small sample subject for new vaults, so every part of the app has
//! something in it to try: notes with links, a graph and a chart,
//! flashcards, practice questions of each kind, and a prerequisite.

use chrono::NaiveDate;

use crate::cards::CardInput;
use crate::questions::{Choice, QuestionInput, QuestionKind};
use crate::{paths, Result, Vault};

pub const SAMPLE_NAME: &str = "Sample Physics";

const SUBJECT_NOTE: &str = "# Sample Physics

This subject is here to show you around. Change anything, or delete the whole
subject from the sidebar when you're done with it.

- [[Motion]] covers speed, velocity and falling objects, with a graph you can drag.
- [[Forces]] builds on it with Newton's laws.

Each topic has its own flashcards and practice questions. Open a topic and
press **Study** to review its cards, or **Quiz** to answer its questions.
";

const MOTION_NOTE: &str = "# Motion

**Speed** is distance over time. **Velocity** is speed with a direction, so a
car going round a bend at a steady 50 km/h has a changing velocity.

$$v = \\frac{d}{t}$$

## Falling and thrown objects

Near the ground, anything thrown upward slows by about 9.8 m/s every second.
Its height after *t* seconds is

$$h = v_0 t - \\tfrac{1}{2} g t^2$$

Drag the slider to change the launch speed, and hover over the curve to read
off heights. The marked point where the curve meets the axis is when the ball
lands.

```plot
title: Height of a ball thrown upward
y = v*x - 4.9x^2
v = 15 from 5 to 30
x: 0 to 6
y: -5 to 50
```

## A measured run

| Time (s) | Distance (m) |
| --- | --- |
| 0 | 0 |
| 1 | 4 |
| 2 | 15 |
| 3 | 33 |
| 4 | 58 |

```chart
type: line
title: Distance over time
```

The curve bends upward, so the runner was speeding up: that's acceleration,
which [[Forces]] explains.
";

const FORCES_NOTE: &str = "# Forces

A **force** is a push or a pull, measured in newtons (N).

## Newton's three laws

1. An object keeps its velocity unless a net force acts on it.
2. Net force equals mass times acceleration: $F = ma$.
3. Every force has an equal and opposite partner force.

The second law ties forces back to [[Motion]]: a bigger force on the same
mass gives a bigger acceleration.

```plot
title: Acceleration of a 2 kg cart
y = x/m
m = 2 from 1 to 10
x: 0 to 20
```

Here the horizontal axis is the force in newtons.
";

fn question(topic: &str, kind: QuestionKind, prompt: &str) -> QuestionInput {
    QuestionInput {
        path: None,
        topic: topic.into(),
        kind,
        prompt: prompt.into(),
        choices: vec![],
        answer: String::new(),
        explanation: String::new(),
        variables: vec![],
        conditions: vec![],
        decimals: None,
        unit: None,
        source: None,
        covers: None,
        number: None,
        language: None,
    }
}

impl Vault {
    /// Adds the sample subject at the top level and returns its path. If a
    /// subject of that name is there already, the new one gets a number.
    pub fn add_sample_subject(&self, today: NaiveDate) -> Result<String> {
        let mut name = SAMPLE_NAME.to_string();
        let mut n = 2;
        while self.exists(&name) {
            name = format!("{SAMPLE_NAME} {n}");
            n += 1;
        }
        let subject = self.create_topic("", &name)?;
        self.write_note(
            &paths::join(&subject, &format!("{name}.md")),
            &SUBJECT_NOTE.replacen("# Sample Physics", &format!("# {name}"), 1),
        )?;
        let motion = self.create_topic(&subject, "Motion")?;
        self.write_note(&paths::join(&motion, "Motion.md"), MOTION_NOTE)?;
        let forces = self.create_topic(&subject, "Forces")?;
        self.write_note(&paths::join(&forces, "Forces.md"), FORCES_NOTE)?;
        self.set_prerequisites(&forces, std::slice::from_ref(&motion))?;

        let card = |topic: &str, front: &str, back: &str| {
            self.save_card(
                &CardInput {
                    path: None,
                    topic: topic.into(),
                    front: front.into(),
                    back: back.into(),
                    source: None,
                },
                today,
            )
        };
        card(
            &motion,
            "What is speed?",
            "Distance travelled divided by the time taken.",
        )?;
        card(
            &motion,
            "How is velocity different from speed?",
            "Velocity has a direction as well as a size.",
        )?;
        card(
            &motion,
            "By how much does a thrown ball's upward speed drop each second?",
            "About 9.8 m/s (the acceleration due to gravity, g).",
        )?;
        card(
            &motion,
            "What does a distance–time graph that bends upward mean?",
            "The object is speeding up (accelerating).",
        )?;
        card(&forces, "What is the unit of force?", "The newton (N).")?;
        card(
            &forces,
            "State Newton's second law.",
            "Net force equals mass times acceleration: F = ma.",
        )?;
        card(
            &forces,
            "What does Newton's third law say?",
            "Every force has an equal and opposite partner force.",
        )?;

        let mut q = question(
            &motion,
            QuestionKind::MultipleChoice,
            "A car drives round a roundabout at a steady 30 km/h. What changes?",
        );
        q.choices = vec![
            Choice {
                text: "Its speed".into(),
                correct: false,
            },
            Choice {
                text: "Its velocity".into(),
                correct: true,
            },
            Choice {
                text: "Both".into(),
                correct: false,
            },
            Choice {
                text: "Neither".into(),
                correct: false,
            },
        ];
        q.explanation = "The speed stays at 30 km/h, but the direction keeps changing, so the velocity changes.".into();
        self.save_question(&q, today)?;

        let mut q = question(
            &motion,
            QuestionKind::TrueFalse,
            "A ball thrown straight up has zero velocity at the top of its flight.",
        );
        q.answer = "True".into();
        q.explanation = "For an instant it stops rising and hasn't started falling yet.".into();
        self.save_question(&q, today)?;

        let mut q = question(
            &motion,
            QuestionKind::Template,
            "A cyclist covers {{d}} m in {{t}} s. What is their average speed?",
        );
        q.variables = vec![
            "d: 100 to 600 step 20".into(),
            "t: 20 to 90 step 5".into(),
            "v = d / t".into(),
        ];
        q.conditions = vec!["v < 15".into()];
        q.answer = "v".into();
        q.unit = Some("m/s".into());
        q.decimals = Some(1);
        q.explanation = "Speed = distance ÷ time = {{d}} ÷ {{t}} = {{v}} m/s.".into();
        self.save_question(&q, today)?;

        let mut q = question(
            &forces,
            QuestionKind::FillBlank,
            "Force is measured in {{newtons|newton|N}}, and F = m × {{acceleration|a}}.",
        );
        q.explanation = "Newton's second law: F = ma, with F in newtons.".into();
        self.save_question(&q, today)?;

        let mut q = question(
            &forces,
            QuestionKind::ShortAnswer,
            "Why do you lurch forward when a bus brakes suddenly?",
        );
        q.answer = "Your body keeps moving forward at the bus's old speed (Newton's first law) until a force, such as the seat or your feet, slows it down.".into();
        self.save_question(&q, today)?;

        Ok(subject)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds_a_working_sample() {
        let tmp = tempfile::tempdir().unwrap();
        let v = Vault::create(tmp.path()).unwrap();
        let today = NaiveDate::from_ymd_opt(2026, 12, 2).unwrap();
        let s = v.add_sample_subject(today).unwrap();
        assert_eq!(s, SAMPLE_NAME);
        assert_eq!(v.list_cards("Sample Physics", true).unwrap().len(), 7);
        let qs = v.list_questions("Sample Physics", true).unwrap();
        assert_eq!(qs.len(), 5);
        for q in &qs {
            q.instance(1).unwrap();
        }
        // A second one gets a number.
        assert_eq!(v.add_sample_subject(today).unwrap(), "Sample Physics 2");
        assert!(v
            .read_text("Sample Physics 2/Sample Physics 2.md")
            .unwrap()
            .starts_with("# Sample Physics 2"));
    }
}
