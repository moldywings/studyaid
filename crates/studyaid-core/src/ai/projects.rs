//! Projects: the AI writes an assignment for a topic (a program to write, a
//! part to model) with a rubric, and later grades the files handed in
//! against that rubric.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::provider::ChatRequest;
use super::tasks::ExamPart;
use crate::projects::{CriterionGrade, ProjectBrief, ProjectGrade, ProjectKind, SpecCheck};

/// Most text from the topic's notes sent along when writing a project.
const MAX_MATERIAL_CHARS: usize = 24_000;
/// Most text from the handed-in files sent for grading.
pub const MAX_WORK_CHARS: usize = 90_000;

/// What the student asked for.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectAsk {
    /// The topic's name and its path ("Programming/C++").
    pub topic: String,
    /// What the student typed, in their own words. May be empty.
    pub request: String,
    /// "auto", "programming", "cad" or "other".
    pub kind: String,
    /// The language or program, if picked ("C++", "SolidWorks"). May be empty.
    pub tool: String,
    /// "beginner", "intermediate" or "advanced".
    pub difficulty: String,
    /// "small" (about an hour), "medium" (an afternoon) or "large" (a week of evenings).
    pub size: String,
    /// What to include: "starter", "tests", "drawing", "specs". Empty: the AI decides.
    pub extras: Vec<String>,
    /// CAD units: "mm" or "in".
    pub units: String,
    /// Text from the topic's notes, so the project fits what's being learned.
    pub material: String,
    /// Projects already made for this topic, so a new one is different.
    pub earlier: Vec<String>,
}

const WRITE_SYSTEM: &str = r#"You write projects for a student who is teaching themselves with a study app. A project is a hands-on assignment they do in their own tools and hand in to be graded, like a course project: "write a C++ program that…", "model this part in SolidWorks from the drawing", "build a Simulink model that…".

Write one project that fits the student's request, the topic and its notes (in <material>), at the difficulty and size asked. Make it concrete and self-contained: someone should be able to do it from your brief alone, with no questions. Prefer realistic tasks an engineer or programmer would actually meet, and exercise what the topic teaches.

Fields:
- "title": a short name, at most 6 words, no quotes.
- "kind": "programming" for code (C++, Python, MATLAB scripts…), "cad" for a part or assembly to model (Fusion, NX, SolidWorks…), "other" for anything else (a Simulink model, a circuit, a write-up).
- "tool": the language or program, as asked, or the best fit ("C++", "Python", "MATLAB", "SolidWorks", "Fusion", "NX", "Simulink").
- "difficulty": "beginner", "intermediate" or "advanced".
- "hours": about how long it takes at that level.
- "summary": two to five sentences of Markdown: the scenario, what to build and what it's for.
- "requirements": the things the work must do or have, one per item, each specific and checkable ("Reads the inventory from inventory.csv", "Base plate is 80 × 40 × 6 mm with four Ø6.5 mm through holes"). 4 to 12 items.
- "deliverables": exactly which files to hand in ("main.cpp and any headers", "bracket.SLDPRT, plus bracket.step and a screenshot of the part").
- "rubric": 3 to 7 criteria that add up to 100 points. Each has "criterion" (a short name), "points" and "description" (what earns full marks and what loses them). Programming: correctness against the requirements and tests, then structure, readability, handling bad input. CAD: dimensional accuracy, every feature present, design intent (sensible sketches and constraints, features in a sensible order), and anything specific to the part.
- "starterFiles": files to start from, each with "name" (a plain file name like "main.cpp") and "content". Give them when they help the project's focus (a skeleton with function signatures to fill in, a header, a data file to read). [] otherwise.
- "tests": test cases for a program: "name", "input" (what's typed or passed in; "" if none) and "expected" (the exact output, or a clear description of it). Give 3 to 8 when the program has inputs and outputs that can be checked, covering normal cases and edge cases. [] otherwise.
- "units": "mm" or "in" for CAD (as asked); "mm" otherwise.
- "specs": for CAD, the part's specification, one feature per item: "feature" ("Base plate thickness", "Mounting holes", "Fillet on outer edges"), "value" ("6 mm", "Ø6.5 mm through, 4×, on a 64 × 24 mm pattern") and "tolerance" ("±0.1 mm", or "" for none). [] for other kinds.
- "envelope": for CAD, the overall size of the finished part along its length, width and height, in the units above. {"length": 0, "width": 0, "height": 0} for other kinds.
- "holes": for CAD, each size of round hole with its diameter and how many ({"diameter": 6.5, "count": 4}). [] if none or not CAD.
- "drawing": for CAD when a drawing is asked for (or you decide one helps), a dimensioned engineering drawing; otherwise {"views": []}. See below.
- "hints": 2 to 4 short hints the student can open if stuck, without giving the whole answer.

The drawing. Give two or three orthographic views ("Front", "Top", "Right", in third-angle projection), each with its own coordinates: in the part's units, x to the right and y up, with the view's lower-left corner at (0, 0). Keep every view consistent with the others and with "specs" and "envelope": the front view's width is the top view's width, and so on. Each view has:
- "shapes": the outlines. Every shape has all of these fields; set the ones it doesn't use to 0, [] or "":
  - "rect": lower-left corner (x, y), width w, height h.
  - "circle": center (x, y), radius r. Draw holes seen end-on as circles.
  - "line": from (x, y) to (x2, y2).
  - "arc": center (x, y), radius r, from angle "start" to "end" in degrees, counterclockwise from +x. Use arcs for fillets and rounded ends.
  - "polyline": "points" as [x1, y1, x2, y2, …], for a closed profile repeat the first point at the end.
  - "style": "visible" for edges you see, "hidden" for edges behind (holes seen from the side), "center" for center lines through holes and symmetric parts.
- "dims": the dimensions a machinist needs to make the part, each one once, on the view where the feature shows best:
  - "horizontal" or "vertical": between points (x1, y1) and (x2, y2); "offset" is how far from those points the dimension line sits, positive is up for horizontal and right for vertical, negative is down or left. Put it outside the part, about 8 to 15 mm (or 0.4 in) away, further for a second row.
  - "diameter" or "radius": of the circle or arc centered at (x1, y1) with radius x2; y2 and offset are 0.
  - "label": the text to show when it isn't just the length, such as "Ø6.5 THRU ×4" or "R5 TYP"; "" to show the measured value.
Dimension the overall length, width and height, every hole's size and position, and every other feature. Don't dimension the same thing twice.

Write in plain, friendly language, American spelling, and units throughout. Answer with JSON only, in exactly the shape described."#;

fn shape_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "kind": {"type": "string", "enum": ["rect", "circle", "line", "arc", "polyline"]},
            "x": {"type": "number"}, "y": {"type": "number"},
            "w": {"type": "number"}, "h": {"type": "number"}, "r": {"type": "number"},
            "x2": {"type": "number"}, "y2": {"type": "number"},
            "points": {"type": "array", "items": {"type": "number"}},
            "start": {"type": "number"}, "end": {"type": "number"},
            "style": {"type": "string", "enum": ["visible", "hidden", "center"]}
        },
        "required": ["kind", "x", "y", "w", "h", "r", "x2", "y2", "points", "start", "end", "style"],
        "additionalProperties": false
    })
}

fn dim_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "kind": {"type": "string", "enum": ["horizontal", "vertical", "aligned", "diameter", "radius"]},
            "x1": {"type": "number"}, "y1": {"type": "number"},
            "x2": {"type": "number"}, "y2": {"type": "number"},
            "offset": {"type": "number"},
            "label": {"type": "string"}
        },
        "required": ["kind", "x1", "y1", "x2", "y2", "offset", "label"],
        "additionalProperties": false
    })
}

fn obj(props: Value) -> Value {
    let required: Vec<String> = props.as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default();
    json!({"type": "object", "properties": props, "required": required, "additionalProperties": false})
}

fn strings() -> Value {
    json!({"type": "array", "items": {"type": "string"}})
}

fn brief_schema() -> Value {
    obj(json!({
        "title": {"type": "string"},
        "kind": {"type": "string", "enum": ["programming", "cad", "other"]},
        "tool": {"type": "string"},
        "difficulty": {"type": "string", "enum": ["beginner", "intermediate", "advanced"]},
        "hours": {"type": "number"},
        "summary": {"type": "string"},
        "requirements": strings(),
        "deliverables": strings(),
        "rubric": {"type": "array", "items": obj(json!({
            "criterion": {"type": "string"}, "points": {"type": "number"}, "description": {"type": "string"}
        }))},
        "starterFiles": {"type": "array", "items": obj(json!({"name": {"type": "string"}, "content": {"type": "string"}}))},
        "tests": {"type": "array", "items": obj(json!({
            "name": {"type": "string"}, "input": {"type": "string"}, "expected": {"type": "string"}
        }))},
        "units": {"type": "string", "enum": ["mm", "in"]},
        "specs": {"type": "array", "items": obj(json!({
            "feature": {"type": "string"}, "value": {"type": "string"}, "tolerance": {"type": "string"}
        }))},
        "envelope": obj(json!({"length": {"type": "number"}, "width": {"type": "number"}, "height": {"type": "number"}})),
        "holes": {"type": "array", "items": obj(json!({"diameter": {"type": "number"}, "count": {"type": "integer"}}))},
        "drawing": obj(json!({
            "views": {"type": "array", "items": obj(json!({
                "name": {"type": "string"},
                "shapes": {"type": "array", "items": shape_schema()},
                "dims": {"type": "array", "items": dim_schema()}
            }))}
        })),
        "hints": strings()
    }))
}

fn cut(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Asks for a project. Uses the stronger model: the brief, the rubric and a
/// drawing that agrees with itself all need care.
pub fn project_request(ask: &ProjectAsk) -> ChatRequest {
    let kind = match ask.kind.as_str() {
        "programming" => "a programming project",
        "cad" => "a CAD modeling project",
        "other" => "a project (not programming or CAD)",
        _ => "whatever kind of project fits best",
    };
    let size = match ask.size.as_str() {
        "small" => "small: about 1 to 2 hours",
        "large" => "large: about 8 to 15 hours, over several sittings",
        _ => "medium: about 3 to 5 hours",
    };
    let extras = if ask.extras.is_empty() {
        "Decide which extras help this project (starter files, test cases, a drawing, a spec list).".to_string()
    } else {
        let has = |x: &str| ask.extras.iter().any(|e| e == x);
        let mut lines = Vec::new();
        lines.push(if has("starter") { "Include starter files." } else { "No starter files (\"starterFiles\": [])." });
        lines.push(if has("tests") { "Include test cases." } else { "No test cases (\"tests\": [])." });
        lines.push(if has("drawing") { "Include a dimensioned drawing." } else { "No drawing (\"drawing\": {\"views\": []})." });
        lines.push(if has("specs") { "Include a spec list." } else { "No spec list (\"specs\": []); put the sizes in the drawing and requirements instead." });
        lines.join(" ")
    };
    let mut user = format!(
        "<topic>{}</topic>\n<wanted>\nKind: {kind}.\nTool: {}.\nDifficulty: {}.\nSize: {size}.\nUnits for a CAD part: {}.\n{extras}\n</wanted>\n",
        ask.topic.trim(),
        if ask.tool.trim().is_empty() { "the best fit for the topic" } else { ask.tool.trim() },
        if ask.difficulty.trim().is_empty() { "intermediate" } else { ask.difficulty.trim() },
        if ask.units == "in" { "inches" } else { "millimeters" },
    );
    if !ask.request.trim().is_empty() {
        user.push_str(&format!("\n<request>\n{}\n</request>\n", cut(ask.request.trim(), 4_000)));
    }
    if !ask.earlier.is_empty() {
        user.push_str(&format!(
            "\nProjects already made for this topic (make this one different): {}\n",
            ask.earlier.iter().take(20).map(|s| s.trim()).collect::<Vec<_>>().join("; ")
        ));
    }
    if !ask.material.trim().is_empty() {
        user.push_str(&format!("\n<material>\n{}\n</material>\n", cut(ask.material.trim(), MAX_MATERIAL_CHARS)));
    }
    ChatRequest {
        system: WRITE_SYSTEM.into(),
        user,
        max_tokens: 16_000,
        json_schema: Some(brief_schema()),
        quick: false,
        images: vec![],
    }
}

fn strip_fence(text: &str) -> &str {
    let t = text.trim();
    let Some(rest) = t.strip_prefix("```") else { return t };
    let rest = rest.split_once('\n').map_or("", |(_, r)| r);
    rest.trim_end().strip_suffix("```").unwrap_or(rest).trim()
}

pub fn parse_project(text: &str) -> Result<ProjectBrief, String> {
    let b: ProjectBrief = serde_json::from_str(strip_fence(text)).map_err(|e| format!("the answer wasn't a valid project ({e})"))?;
    let b = b.cleaned();
    if b.title.is_empty() || (b.requirements.is_empty() && b.summary.is_empty()) {
        return Err("the project came back empty".into());
    }
    Ok(b)
}

const GRADE_SYSTEM: &str = r#"You grade a student's project against its rubric, like a fair, encouraging instructor. The project brief (requirements, specs, tests and rubric) is in <project>. What they handed in follows: the text of their files in <files> (source code, scripts, notes), pictures (screenshots, renders, drawings, pages of a PDF) attached in order, and, for CAD, measurements the app took itself from their exported STL or STEP files in <measured>. Files that couldn't be opened (native CAD files such as .f3d, .prt or .sldprt) are only listed by name.

Read everything, then grade each rubric criterion:
- "criterion": its name, exactly as in the rubric. Grade every criterion once, in order.
- "earned": the points earned, from 0 to its points. Use the whole range: full marks when it's fully met, partial credit for partly met, 0 when it's missing.
- "possible": its points.
- "feedback": one to three sentences: what was good, what's missing or wrong (quote the line of code, the requirement, the dimension) and how to fix it.

Programming: you can't run the code, so trace it by hand. Check each requirement and test case in the brief against what the code would do; say which test would fail and why. Note compile errors.
CAD: trust <measured> for sizes; it was measured exactly by the app. For anything it doesn't cover, judge from the screenshots and drawings, and say when you can't tell (for example, a hole's depth from one screenshot). If the student only handed in native files and no pictures or exports, you can't see the part: give 0 for what can't be checked, and say to export a STEP or STL and add screenshots.

Also give:
- "specChecks": for CAD, each item in the brief's specs and holes, checked: "feature", "expected", "found" (what you saw, or "can't tell"), "ok", "source" ("screenshot", "drawing", "code" or "not checked") and "note". Leave out what <measured> already checked. [] for other kinds.
- "summary": one or two sentences on the work overall.
- "strengths": up to 3 short things done well.
- "improvements": up to 4 short, specific things to do next time, most important first.

Answer with JSON only, in exactly the shape described."#;

fn grade_schema() -> Value {
    obj(json!({
        "criteria": {"type": "array", "items": obj(json!({
            "criterion": {"type": "string"}, "earned": {"type": "number"}, "possible": {"type": "number"}, "feedback": {"type": "string"}
        }))},
        "specChecks": {"type": "array", "items": obj(json!({
            "feature": {"type": "string"}, "expected": {"type": "string"}, "found": {"type": "string"},
            "ok": {"type": "boolean"}, "source": {"type": "string"}, "note": {"type": "string"}
        }))},
        "summary": {"type": "string"},
        "strengths": strings(),
        "improvements": strings()
    }))
}

/// The brief as the grader sees it.
fn brief_text(b: &ProjectBrief) -> String {
    let mut out = format!("Title: {}\nKind: {}\nTool: {}\n\n{}\n", b.title, b.kind.id(), b.tool, b.summary);
    let list = |t: &str, xs: &[String]| {
        if xs.is_empty() {
            String::new()
        } else {
            format!("\n{t}:\n{}\n", xs.iter().map(|x| format!("- {x}")).collect::<Vec<_>>().join("\n"))
        }
    };
    out.push_str(&list("Requirements", &b.requirements));
    out.push_str(&list("Deliverables", &b.deliverables));
    if b.kind == ProjectKind::Cad {
        out.push_str(&format!("\nUnits: {}\n", b.units));
        out.push_str(&list("Specs", &b.specs.iter().map(|s| format!("{}: {} {}", s.feature, s.value, s.tolerance).trim().to_string()).collect::<Vec<_>>()));
        if let Some(e) = &b.envelope {
            out.push_str(&format!("Overall size: {} × {} × {}\n", e.length, e.width, e.height));
        }
        out.push_str(&list("Holes", &b.holes.iter().map(|h| format!("Ø{} ×{}", h.diameter, h.count)).collect::<Vec<_>>()));
        if b.drawing.is_some() {
            out.push_str("(The student was given a dimensioned drawing matching these specs.)\n");
        }
    }
    if !b.tests.is_empty() {
        out.push_str("\nTest cases:\n");
        for (i, t) in b.tests.iter().enumerate() {
            out.push_str(&format!("{}. {}\nInput:\n{}\nExpected:\n{}\n", i + 1, t.name, if t.input.is_empty() { "(none)" } else { &t.input }, t.expected));
        }
    }
    if !b.starter_files.is_empty() {
        out.push_str(&format!(
            "\nStarter files given: {}\n",
            b.starter_files.iter().map(|f| f.name.as_str()).collect::<Vec<_>>().join(", ")
        ));
    }
    out.push_str("\nRubric:\n");
    for r in &b.rubric {
        out.push_str(&format!("- {} ({} points): {}\n", r.criterion, r.points, r.description));
    }
    out
}

/// Grades a project. `work.text` holds the handed-in files' text, each
/// marked with its name; `work.images` the pictures; `measured` what the
/// app measured from exported CAD files; `unread` the files that couldn't
/// be opened.
pub fn project_grade_request(brief: &ProjectBrief, work: ExamPart, measured: &[SpecCheck], measured_text: &str, unread: &[String]) -> ChatRequest {
    let mut user = format!("<project>\n{}</project>\n", brief_text(brief));
    let text = work.text.trim();
    user.push_str(&format!(
        "\n<files>\n{}\n</files>\n",
        if text.is_empty() { "(no text files)" } else { cut(text, MAX_WORK_CHARS) }
    ));
    if !unread.is_empty() {
        user.push_str(&format!("\nAlso handed in, but they can't be opened here: {}\n", unread.join(", ")));
    }
    if !measured.is_empty() || !measured_text.trim().is_empty() {
        user.push_str("\n<measured>\n");
        if !measured_text.trim().is_empty() {
            user.push_str(measured_text.trim());
            user.push('\n');
        }
        for c in measured {
            user.push_str(&format!("{}: expected {}, found {} ({}){}\n", c.feature, c.expected, c.found, if c.ok { "within tolerance" } else { "OUT of tolerance" }, if c.note.is_empty() { String::new() } else { format!("; {}", c.note) }));
        }
        user.push_str("</measured>\n");
    }
    let pictures = work.images.len();
    user.push_str(&format!(
        "\n{} picture{} attached.",
        if pictures == 0 { "No".to_string() } else { pictures.to_string() },
        if pictures == 1 { " is" } else { "s are" }
    ));
    ChatRequest {
        system: GRADE_SYSTEM.into(),
        user,
        max_tokens: (3_000 + 500 * brief.rubric.len() as u32 + 200 * (brief.specs.len() + brief.holes.len()) as u32).min(16_000),
        json_schema: Some(grade_schema()),
        quick: false,
        images: work.images,
    }
}

/// Reads the grade: one line per rubric criterion (matched by name, then by
/// order), points kept within each criterion's, and the app's own
/// measurements first among the spec checks.
pub fn parse_project_grade(text: &str, brief: &ProjectBrief, measured: &[SpecCheck]) -> Result<ProjectGrade, String> {
    let g: ProjectGrade = serde_json::from_str(strip_fence(text)).map_err(|e| format!("the answer wasn't valid grading JSON ({e})"))?;
    if g.criteria.is_empty() {
        return Err("no rubric criteria were graded".into());
    }
    let norm = |s: &str| s.trim().to_lowercase();
    // Lines whose names don't match the rubric go, in order, to the
    // criteria nothing matched.
    let mut leftovers = g.criteria.iter().filter(|c| !brief.rubric.iter().any(|r| norm(&r.criterion) == norm(&c.criterion)));
    let mut criteria = Vec::new();
    for r in &brief.rubric {
        let found = g
            .criteria
            .iter()
            .find(|c| norm(&c.criterion) == norm(&r.criterion))
            .or_else(|| leftovers.next());
        criteria.push(match found {
            Some(c) => CriterionGrade {
                criterion: r.criterion.clone(),
                possible: r.points,
                earned: if c.earned.is_finite() { c.earned.clamp(0.0, r.points) } else { 0.0 },
                feedback: c.feedback.trim().to_string(),
            },
            None => CriterionGrade {
                criterion: r.criterion.clone(),
                possible: r.points,
                earned: 0.0,
                feedback: "This wasn't graded. Try grading again.".into(),
            },
        });
    }
    let mut checks: Vec<SpecCheck> = measured.to_vec();
    for c in g.spec_checks {
        if c.feature.trim().is_empty() || checks.iter().any(|m| norm(&m.feature) == norm(&c.feature)) {
            continue;
        }
        checks.push(c);
    }
    let short = |xs: Vec<String>, n: usize| xs.into_iter().map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).take(n).collect();
    Ok(ProjectGrade {
        criteria,
        spec_checks: checks,
        summary: g.summary.trim().to_string(),
        strengths: short(g.strengths, 3),
        improvements: short(g.improvements, 4),
        files: vec![],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projects::RubricItem;

    fn brief() -> ProjectBrief {
        ProjectBrief {
            title: "Grades".into(),
            kind: ProjectKind::Programming,
            tool: "C++".into(),
            summary: "Average some grades.".into(),
            requirements: vec!["Reads numbers".into()],
            rubric: vec![
                RubricItem { criterion: "Correctness".into(), points: 60.0, description: "".into() },
                RubricItem { criterion: "Style".into(), points: 40.0, description: "".into() },
            ],
            ..Default::default()
        }
    }

    #[test]
    fn asks_carry_the_choices() {
        let r = project_request(&ProjectAsk {
            topic: "C++".into(),
            request: "file I/O and classes".into(),
            kind: "programming".into(),
            size: "small".into(),
            extras: vec!["tests".into()],
            ..Default::default()
        });
        assert!(r.user.contains("file I/O and classes"));
        assert!(r.user.contains("Include test cases."));
        assert!(r.user.contains("No starter files"));
        assert!(r.user.contains("about 1 to 2 hours"));
        assert!(r.json_schema.is_some());
    }

    #[test]
    fn projects_parse_and_clean() {
        let text = r#"{"title":"Grade book","kind":"programming","tool":"C++","difficulty":"beginner","hours":2,"summary":"S","requirements":["A"],"deliverables":["main.cpp"],"rubric":[{"criterion":"Works","points":100,"description":""}],"starterFiles":[],"tests":[{"name":"t","input":"1 2","expected":"1.5"}],"units":"mm","specs":[],"envelope":{"length":0,"width":0,"height":0},"holes":[],"drawing":{"views":[]},"hints":[]}"#;
        let b = parse_project(text).unwrap();
        assert_eq!(b.title, "Grade book");
        assert!(b.envelope.is_none() && b.drawing.is_none());
        assert_eq!(b.tests.len(), 1);
        assert!(parse_project("{}").is_err());
    }

    #[test]
    fn grades_follow_the_rubric() {
        let measured = vec![SpecCheck { feature: "Overall size".into(), ok: true, source: "measured".into(), ..Default::default() }];
        let text = r#"{"criteria":[{"criterion":"style","earned":55,"possible":40,"feedback":"Tidy"},{"criterion":"Correct-ish","earned":30,"possible":60,"feedback":"Off by one"}],"specChecks":[{"feature":"overall size","expected":"","found":"","ok":false,"source":"screenshot","note":""},{"feature":"Fillets","expected":"R2","found":"R2","ok":true,"source":"screenshot","note":""}],"summary":"Good","strengths":["a"],"improvements":[]}"#;
        let g = parse_project_grade(text, &brief(), &measured).unwrap();
        assert_eq!(g.criteria[0].criterion, "Correctness");
        assert_eq!(g.criteria[0].earned, 30.0);
        assert_eq!(g.criteria[1].earned, 40.0);
        assert_eq!(g.earned(), 70.0);
        assert_eq!(g.spec_checks.len(), 2);
        assert!(g.spec_checks[0].ok);
        let r = project_grade_request(&brief(), ExamPart { text: "--- main.cpp ---\nint main(){}".into(), images: vec![] }, &measured, "", &["part.sldprt".into()]);
        assert!(r.user.contains("Correctness (60 points)"));
        assert!(r.user.contains("part.sldprt"));
        assert!(r.user.contains("No pictures are attached."));
    }
}
