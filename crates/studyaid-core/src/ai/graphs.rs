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
StudyAid draws graphs and diagrams from short code blocks in Markdown, anywhere Markdown is shown: notes, flashcards, questions, answers, explanations, chat replies and lessons. Whenever a graph or diagram would help, or a question or problem refers to one ("the graph below", "use the graph", "which graph shows", "the flowchart"), draw it with one of these blocks. Never describe a graph or diagram in words or in [brackets] instead of drawing it, and never use an image link, ASCII art or another format for it.

Graph of functions: a fenced code block with the language "plot". One item per line:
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

Chart of data (bar, line or scatter): a Markdown table, then right under it a code block with the language "chart". The first column holds the labels or x values; every column of numbers becomes a series.

| Year | Sales |
|---|---|
| 2021 | 12 |
| 2022 | 18 |
| 2023 | 15 |

```chart
type: bar
title: Sales by year
```

"type" is bar, line or scatter; "columns: Sales, Cost" picks which number columns to show.

In questions: when the student must read something off a graph (a value, a slope, an intercept, which graph matches), the graph goes in the question, drawn. When the student must sketch or find the graph themselves, don't give it away in the question: draw it in the answer or explanation instead. Plots can't shade regions or draw arrows, vectors or geometric figures; describe those in words (or use another drawing tool if you have one).

Diagram (a flowchart, process, cycle, decision tree, hierarchy, mind map, timeline or sequence of messages): a fenced code block with the language "mermaid". Draw one whenever steps, causes, choices or parts are easier to follow as boxes and arrows than as a paragraph: a process or algorithm, a cycle (the water cycle, the cell cycle), a classification or family tree, how ideas connect. Keep it basic: at most about 12 boxes, short labels (a few words each), one idea per diagram, and explain it in a sentence or two of text as well. Use the student's own terms.

Flowchart, the usual choice: "flowchart TD" (top to bottom) or "flowchart LR" (left to right) on the first line, then one link per line. Give each box a short id (A, B, C...) and put every label in double quotes; a box's shape comes from its brackets: ["..."] a step, ("...") a start or end, {"..."} a question or decision. Label an arrow with -->|"..."|. A cycle is a flowchart whose last arrow goes back to the first box.

```mermaid
flowchart TD
  A("Start") --> B["Read the problem"]
  B --> C{"Is the force constant?"}
  C -->|"yes"| D["Use F = ma"]
  C -->|"no"| E["Integrate the force over time"]
  D --> F("Answer")
  E --> F
```

Other kinds, when they fit better: "mindmap" (one idea per line in plain words without quotes, children indented under their parent; the first line under "mindmap" is the center, as root((Topic))), "timeline" (lines "title ...", then "1914 : Event : Another event"), "sequenceDiagram" (lines "Alice->>Bob: message") and "stateDiagram-v2" (lines "Solid --> Liquid: melting"). Don't use Mermaid for graphs of functions or charts of data; those are plot and chart blocks.
Rules that keep a diagram readable: in flowcharts, double quotes around every label; no double quotes or semicolons inside a label (brackets such as f(x) are fine inside the quotes); write math plainly in labels (x^2, v = d/t, H2O, ->), never LaTeX or $; never use the word "end" as a box id; no styling, colors, click links or HTML."#;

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
