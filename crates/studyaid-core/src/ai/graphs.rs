//! How to draw graphs, charts and diagrams in StudyAid's Markdown. Every AI
//! job that writes text the student sees (the assistant, the tutor, cards,
//! questions and exams) gets this same guide, so a model never has to be told
//! the format and never describes a graph or diagram in words instead of
//! drawing it.
//!
//! Plots and charts are read by `src/lib/plot.ts`; diagrams are Mermaid,
//! drawn by `src/lib/richBlocks.ts` (which also repairs the usual mistakes).

/// The guide, for jobs whose text is shown as Markdown.
pub const GUIDE: &str = r#"# Drawing graphs, charts and diagrams
StudyAid draws pictures from short code blocks in Markdown, anywhere Markdown is shown: notes, flashcards, questions, answers, explanations, chat replies and lessons. The student sees the picture, not the code, and can edit it. Whenever a picture would help, or a question or problem refers to one ("the graph below", "use the graph", "which graph shows", "the flowchart"), draw it with one of these blocks. Never describe a picture in words or in [brackets] instead of drawing it, and never use an image link, ASCII art or another format for it.

Which block to use:
- a graph of a function or equation (a curve, a line, where two graphs meet): "plot"
- numbers from a table (bar, line or scatter chart): a Markdown table, then "chart"
- steps, a process, an algorithm, a decision, a cycle, a hierarchy or classification: "mermaid" flowchart
- ideas branching out from one topic: "mermaid" mindmap
- events in order of date: "mermaid" timeline
- messages between people or parts of a system, in order: "mermaid" sequenceDiagram
- states and what changes them (phases of matter, a machine): "mermaid" stateDiagram-v2
- a molecule's structure: "smiles"
Use a picture when it makes the idea clearer than a sentence would, not as decoration, and say in a sentence or two what it shows.

## Graph of functions: "plot"
One item per line:
- a function: "y = x^2 - 3", "f(x) = 2sin(x)", "g(x) = |x - 1|", or a bare expression in x such as "e^(-x)"
- a point, with an optional label: "(2, 1) A"
- the view: "x: -6 to 6" and "y: -4 to 10" (pick one that shows the interesting part: intercepts, turning points, intersections)
- a title: "title: Supply and demand"; hide the grid with "grid: off"
- a slider: "a = 1 from -3 to 3 step 0.5". Any letter other than x that has no value gets a slider automatically, so give every constant a number unless the student should vary it.
Write math plainly, the way a calculator reads it: 2x, x^2, x^(1/3), sqrt(x), sin(x), cos(2x), ln(x), log(x), e^x, |x|, pi, (x+1)/(x-2). Never LaTeX inside a plot block (no \frac, \sqrt, ^{ } or $). x is always the input; write other variables (t, v, P) as functions of x and say what x stands for in the title.

```plot
title: f(x) = x^2 - 4 and g(x) = x + 2
y = x^2 - 4
y = x + 2
(-2, 0) A
(3, 5) B
x: -5 to 5
y: -6 to 8
```

Plots can't shade regions or draw arrows, vectors or geometric figures; describe those in words (or use another drawing tool if you have one).

## Chart of data: table, then "chart"
A Markdown table, then right under it a code block with the language "chart". The first column holds the labels or x values; every column of numbers becomes a series. "type" is bar, line or scatter; "columns: Sales, Cost" picks which number columns to show.

| Year | Sales |
|---|---|
| 2021 | 12 |
| 2022 | 18 |
| 2023 | 15 |

```chart
type: bar
title: Sales by year
```

## Diagrams: "mermaid"
Keep a diagram basic: one idea, at most about 12 boxes, labels of a few words in the student's own terms.

Flowchart, the usual choice. First line "flowchart TD" (top to bottom) or "flowchart LR" (left to right), then one arrow per line. Give each box a short id (A, B, C...) and its label in double quotes the first time it appears; after that, use the id alone. The brackets set the shape: A["..."] a step, A("...") a start or end, A{"..."} a question or decision, A(("...")) a circle. Label an arrow with -->|"..."|. A cycle is a flowchart whose last arrow goes back to the first box.

```mermaid
flowchart TD
  A("Start") --> B["Read the problem"]
  B --> C{"Is the force constant?"}
  C -->|"yes"| D["Use F = ma"]
  C -->|"no"| E["Integrate the force over time"]
  D --> F("Answer")
  E --> F
```

Mind map: the center first, as root((...)), then one idea per line, each indented two spaces more than its parent. Plain words, no quotes.

```mermaid
mindmap
  root((Cell))
    Nucleus
      DNA
    Mitochondria
      Makes ATP
    Membrane
```

Timeline: "title ...", then one line per date: "date : event", with more events on the same date after more " : ".

```mermaid
timeline
  title Road to World War I
  1882 : Triple Alliance
  1907 : Triple Entente
  1914 : Assassination in Sarajevo : War begins
```

Sequence of messages: "participant" lines (optional), then "A->>B: message" for a message and "B-->>A: reply" for an answer.

```mermaid
sequenceDiagram
  Browser->>Server: GET /page
  Server-->>Browser: 200 OK and the HTML
```

States: "[*] --> First" for the start, "From --> To: what causes it" for each change. State names are single words (use Solid, not "solid state").

```mermaid
stateDiagram-v2
  [*] --> Solid
  Solid --> Liquid: melting
  Liquid --> Gas: boiling
  Gas --> Liquid: condensation
```

Rules for every diagram: no double quotes or semicolons inside a label (brackets such as f(x) are fine inside a quoted label); write math plainly (x^2, v = d/t, H2O, ->), never LaTeX or $; never use "end" as an id; no styling, colors, classes, click links, HTML or subgraphs. Don't draw graphs of functions or charts of data with Mermaid; use plot and chart.

## Molecules: "smiles"
The molecule in SMILES on one line, for example ethanol:

```smiles
CCO
```

## In questions
When the student must read something off a picture (a value, a slope, an intercept, a step of a process, which graph matches), the picture goes in the question, drawn. When the student must sketch, find or complete it themselves, don't give it away in the question: draw it in the answer or explanation instead."#;

/// Added to the guide for jobs that answer in JSON.
pub const IN_JSON: &str = "\n\nInside a JSON string, write a block's line breaks as \\n and a diagram label's quotes as \\\", as in \"prompt\": \"Use the graph.\\n\\n```plot\\ny = 2x + 1\\nx: -3 to 3\\n```\\n\\nWhat is the slope?\".";

/// The guide for a job whose answer is JSON.
pub fn guide_for_json() -> String {
    format!("{GUIDE}{IN_JSON}")
}

/// `system` with the guide added: just before its closing "Answer with JSON
/// only" instructions when it has them (with a note on writing blocks in
/// JSON), else at the end.
pub fn with_guide(system: &str) -> String {
    match system.rfind("Answer with JSON only") {
        Some(at) => format!(
            "{}{}\n\n{}",
            &system[..at],
            guide_for_json(),
            &system[at..]
        ),
        None => format!("{}\n\n{GUIDE}", system.trim_end()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_guide_shows_both_blocks() {
        assert!(GUIDE.contains("```plot\n"));
        assert!(GUIDE.contains("```chart\n"));
        assert!(GUIDE.contains("```mermaid\nflowchart TD\n"));
        assert!(guide_for_json().contains("\\n```plot\\n"));
    }

    #[test]
    fn every_example_uses_a_block_the_app_draws() {
        // The app draws these (src/lib/markdown.ts); an example in another
        // language would teach the model a block that shows as plain text.
        let mut langs = vec![];
        for line in GUIDE.lines() {
            if let Some(lang) = line.strip_prefix("```") {
                if !lang.is_empty() {
                    langs.push(lang);
                }
            }
        }
        assert_eq!(
            langs,
            ["plot", "chart", "mermaid", "mermaid", "mermaid", "mermaid", "mermaid", "smiles"]
        );
    }

    #[test]
    fn the_guide_goes_before_the_json_shape() {
        let s = with_guide("Write questions.\n\nAnswer with JSON only, like {}");
        let guide = s.find("# Drawing graphs, charts and diagrams").unwrap();
        assert!(guide < s.find("Answer with JSON only").unwrap());
        assert!(s.contains("Inside a JSON string"));
        let plain = with_guide("Explain things.");
        assert!(plain.starts_with("Explain things.\n\n# Drawing graphs"));
        assert!(!plain.contains("Inside a JSON string"));
    }
}
