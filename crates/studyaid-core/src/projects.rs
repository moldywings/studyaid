//! Projects: assignments the AI writes for a topic ("make a C++ program
//! that…", "model this bracket from the drawing"), which you do in your own
//! tools, upload, and have graded against a rubric.
//!
//! Each project is a folder beside a topic's uploaded exams and worksheets:
//!
//! ```text
//! C++/Exams/Projects/Inventory tracker/
//!   Inventory tracker.md          the brief you read: requirements, rubric, grades
//!   .brief.json                   the same brief as data, used for grading
//!   Inventory tracker drawing.svg a CAD project's drawing, when it has one
//!   Starter/                      starter code, when it has some
//!   Submission/                   the files you upload
//! ```
//!
//! Every grading is kept in the note (`grades`), with the latest results at
//! the end. Each rubric line is logged to `.studyaid/projects.jsonl`, so the
//! weak-areas view and the graph count projects like exam questions.

use std::fs;
use std::io::Write;

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::error::IoContext;
use crate::exams::EXAMS_DIR;
use crate::frontmatter::Document;
use crate::vault::{write_atomic, Vault};
use crate::{paths, Error, Result};

/// The folder beside "My exams", "Past exams" and "Worksheets".
pub const PROJECTS_DIR: &str = "Projects";
/// Inside a project: starter files the AI wrote.
pub const STARTER_DIR: &str = "Starter";
/// Inside a project: the files you hand in.
pub const SUBMISSION_DIR: &str = "Submission";
/// The brief as data, hidden so Obsidian and the sidebar skip it.
const BRIEF_FILE: &str = ".brief.json";
/// The log of graded rubric lines, read by the weak-areas view.
pub const PROJECTS_LOG: &str = "projects.jsonl";

const MAX_LIST: usize = 30;
const MAX_STARTER_FILES: usize = 12;
const MAX_STARTER_BYTES: usize = 200_000;
const MAX_VIEWS: usize = 4;
const MAX_SHAPES: usize = 120;
const MAX_DIMS: usize = 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectKind {
    /// Code: C++, Python, MATLAB…
    Programming,
    /// A part or assembly modeled in Fusion, NX, SolidWorks…
    Cad,
    /// Anything else (a Simulink model, a write-up, a circuit…).
    #[default]
    #[serde(other)]
    Other,
}

impl ProjectKind {
    pub fn id(self) -> &'static str {
        match self {
            ProjectKind::Programming => "programming",
            ProjectKind::Cad => "cad",
            ProjectKind::Other => "other",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RubricItem {
    pub criterion: String,
    pub points: f64,
    /// What earns the points.
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StarterFile {
    pub name: String,
    pub content: String,
}

/// A run of the program to check: what goes in, what should come out.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TestCase {
    pub name: String,
    pub input: String,
    pub expected: String,
}

/// One line of a CAD part's specification.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SpecLine {
    pub feature: String,
    pub value: String,
    pub tolerance: String,
}

/// The size of the box the finished part fits in, in the project's units.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Envelope {
    pub length: f64,
    pub width: f64,
    pub height: f64,
}

/// Holes of one size, so an uploaded STEP file's can be counted.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HoleSpec {
    pub diameter: f64,
    pub count: u32,
}

/// A line, rectangle, circle, arc or polyline in a drawing view. Coordinates
/// are in the project's units with y pointing up, as on a drawing.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Shape {
    /// "rect", "circle", "line", "arc" or "polyline".
    pub kind: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub r: f64,
    pub x2: f64,
    pub y2: f64,
    /// Polyline: x1, y1, x2, y2, …
    pub points: Vec<f64>,
    /// Arc: start and end angles in degrees, counterclockwise from +x.
    pub start: f64,
    pub end: f64,
    /// "visible", "hidden" (dashed) or "center" (chain line).
    pub style: String,
}

/// A dimension: "horizontal", "vertical" or "aligned" between two points,
/// or "diameter" / "radius" of the circle at (x1, y1) with radius x2.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Dim {
    pub kind: String,
    pub x1: f64,
    pub y1: f64,
    pub x2: f64,
    pub y2: f64,
    /// How far the dimension line sits from the points (negative: other side).
    pub offset: f64,
    /// The text shown, such as "40" or "Ø8 THRU ×4". Empty: the measured value.
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DrawingView {
    /// "Front", "Top", "Right"…
    pub name: String,
    pub shapes: Vec<Shape>,
    pub dims: Vec<Dim>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Drawing {
    pub views: Vec<DrawingView>,
}

/// Everything a project asks for, as the AI wrote it (or as edited since).
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectBrief {
    pub title: String,
    pub kind: ProjectKind,
    /// The language or program: "C++", "Python", "SolidWorks"…
    pub tool: String,
    /// "beginner", "intermediate" or "advanced".
    pub difficulty: String,
    pub hours: f64,
    /// What to build and why, in Markdown.
    pub summary: String,
    pub requirements: Vec<String>,
    pub deliverables: Vec<String>,
    pub rubric: Vec<RubricItem>,
    pub starter_files: Vec<StarterFile>,
    pub tests: Vec<TestCase>,
    /// CAD: "mm" or "in".
    pub units: String,
    pub specs: Vec<SpecLine>,
    pub envelope: Option<Envelope>,
    pub holes: Vec<HoleSpec>,
    pub drawing: Option<Drawing>,
    /// Hints you can open if you're stuck.
    pub hints: Vec<String>,
}

fn clean_text(s: &str, max: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= max {
        s.to_string()
    } else {
        s.chars().take(max).collect::<String>().trim_end().to_string() + "…"
    }
}

fn clean_list(xs: &[String], max_items: usize, max_len: usize) -> Vec<String> {
    xs.iter()
        .map(|x| clean_text(x, max_len))
        .filter(|x| !x.is_empty())
        .take(max_items)
        .collect()
}

fn finite(x: f64) -> f64 {
    if x.is_finite() {
        x
    } else {
        0.0
    }
}

impl ProjectBrief {
    /// Trims what the AI wrote to sane sizes and fills in what it left out.
    pub fn cleaned(mut self) -> Self {
        self.title = clean_text(&self.title.replace(['\n', '\r'], " "), 80);
        self.tool = clean_text(&self.tool, 40);
        self.difficulty = match self.difficulty.trim().to_ascii_lowercase().as_str() {
            d @ ("beginner" | "intermediate" | "advanced") => d.to_string(),
            "easy" => "beginner".into(),
            "hard" => "advanced".into(),
            _ => "intermediate".into(),
        };
        self.hours = if self.hours.is_finite() && self.hours > 0.0 { (self.hours * 2.0).round().clamp(1.0, 200.0) / 2.0 } else { 2.0 };
        self.summary = clean_text(&self.summary, 6_000);
        self.requirements = clean_list(&self.requirements, MAX_LIST, 600);
        self.deliverables = clean_list(&self.deliverables, MAX_LIST, 400);
        self.hints = clean_list(&self.hints, 10, 600);
        self.rubric = self
            .rubric
            .into_iter()
            .map(|r| RubricItem {
                criterion: clean_text(&r.criterion.replace('\n', " "), 120),
                points: finite(r.points).max(0.0),
                description: clean_text(&r.description, 600),
            })
            .filter(|r| !r.criterion.is_empty())
            .take(MAX_LIST)
            .collect();
        if self.rubric.is_empty() {
            self.rubric = vec![
                RubricItem { criterion: "Meets the requirements".into(), points: 70.0, description: "Every requirement is met.".into() },
                RubricItem { criterion: "Quality".into(), points: 30.0, description: "Clear, tidy and well organized.".into() },
            ];
        }
        if self.rubric.iter().all(|r| r.points <= 0.0) {
            let each = (100.0 / self.rubric.len() as f64 * 10.0).round() / 10.0;
            for r in &mut self.rubric {
                r.points = each;
            }
        }
        let mut seen = std::collections::HashSet::new();
        let mut total = 0;
        self.starter_files = self
            .starter_files
            .into_iter()
            .filter_map(|f| {
                let name = crate::vault::sanitize_file_name(f.name.trim().rsplit(['/', '\\']).next().unwrap_or(""));
                if name.is_empty() || name.starts_with('.') || name.ends_with(".md") || f.content.trim().is_empty() {
                    return None;
                }
                total += f.content.len();
                (total <= MAX_STARTER_BYTES && seen.insert(name.to_lowercase())).then_some(StarterFile { name, content: f.content })
            })
            .take(MAX_STARTER_FILES)
            .collect();
        self.tests = self
            .tests
            .into_iter()
            .map(|t| TestCase {
                name: clean_text(&t.name.replace('\n', " "), 120),
                input: clean_text(&t.input, 4_000),
                expected: clean_text(&t.expected, 4_000),
            })
            .filter(|t| !t.expected.is_empty() || !t.input.is_empty())
            .take(MAX_LIST)
            .collect();
        self.units = match self.units.trim().to_ascii_lowercase().as_str() {
            "in" | "inch" | "inches" => "in".into(),
            _ => "mm".into(),
        };
        self.specs = self
            .specs
            .into_iter()
            .map(|s| SpecLine {
                feature: clean_text(&s.feature.replace('\n', " "), 160),
                value: clean_text(&s.value.replace('\n', " "), 160),
                tolerance: clean_text(&s.tolerance.replace('\n', " "), 60),
            })
            .filter(|s| !s.feature.is_empty())
            .take(MAX_LIST * 2)
            .collect();
        self.envelope = self
            .envelope
            .map(|e| Envelope { length: finite(e.length).abs(), width: finite(e.width).abs(), height: finite(e.height).abs() })
            .filter(|e| e.length > 0.0 && e.width > 0.0 && e.height > 0.0);
        self.holes = self
            .holes
            .into_iter()
            .filter(|h| h.diameter.is_finite() && h.diameter > 0.0 && h.count > 0)
            .take(MAX_LIST)
            .collect();
        self.drawing = self.drawing.map(clean_drawing).filter(|d| !d.views.is_empty());
        if self.kind != ProjectKind::Cad {
            self.envelope = None;
            self.holes.clear();
        }
        self
    }

    pub fn total_points(&self) -> f64 {
        self.rubric.iter().map(|r| r.points).sum()
    }
}

fn clean_drawing(d: Drawing) -> Drawing {
    let views = d
        .views
        .into_iter()
        .take(MAX_VIEWS)
        .map(|v| DrawingView {
            name: clean_text(&v.name.replace('\n', " "), 40),
            shapes: v
                .shapes
                .into_iter()
                .filter(|s| ["rect", "circle", "line", "arc", "polyline"].contains(&s.kind.as_str()))
                .map(|mut s| {
                    for n in [&mut s.x, &mut s.y, &mut s.w, &mut s.h, &mut s.r, &mut s.x2, &mut s.y2, &mut s.start, &mut s.end] {
                        *n = finite(*n);
                    }
                    s.points.retain(|p| p.is_finite());
                    if s.points.len() % 2 == 1 {
                        s.points.pop();
                    }
                    s.points.truncate(400);
                    if !["visible", "hidden", "center"].contains(&s.style.as_str()) {
                        s.style = "visible".into();
                    }
                    s
                })
                .take(MAX_SHAPES)
                .collect(),
            dims: v
                .dims
                .into_iter()
                .filter(|d| ["horizontal", "vertical", "aligned", "diameter", "radius"].contains(&d.kind.as_str()))
                .map(|mut d| {
                    for n in [&mut d.x1, &mut d.y1, &mut d.x2, &mut d.y2, &mut d.offset] {
                        *n = finite(*n);
                    }
                    d.label = clean_text(&d.label.replace('\n', " "), 40);
                    d
                })
                .take(MAX_DIMS)
                .collect(),
        })
        .filter(|v| !v.shapes.is_empty())
        .collect();
    Drawing { views }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    /// The project's folder.
    pub path: String,
    pub name: String,
    /// The topic it belongs to.
    pub topic: String,
    pub note: String,
    pub created: Option<NaiveDate>,
    pub brief: ProjectBrief,
    /// The drawing file, once made.
    pub drawing: Option<String>,
    pub starter: Vec<String>,
    pub submitted: Vec<String>,
    /// Every grading so far, oldest first ("2026-12-20 62 / 100").
    pub grades: Vec<String>,
    pub graded: Option<NaiveDate>,
    pub score: Option<String>,
    pub best: Option<String>,
}

/// How one rubric line went.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CriterionGrade {
    pub criterion: String,
    pub earned: f64,
    pub possible: f64,
    pub feedback: String,
}

/// One dimension or feature checked against the spec.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SpecCheck {
    pub feature: String,
    pub expected: String,
    pub found: String,
    pub ok: bool,
    /// "measured" when the app measured it from an STL or STEP file, else
    /// what the AI saw ("screenshot", "drawing", "not checked").
    pub source: String,
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectGrade {
    pub criteria: Vec<CriterionGrade>,
    pub spec_checks: Vec<SpecCheck>,
    pub summary: String,
    pub strengths: Vec<String>,
    pub improvements: Vec<String>,
    /// The files that were graded.
    pub files: Vec<String>,
}

impl ProjectGrade {
    pub fn earned(&self) -> f64 {
        self.criteria.iter().map(|c| c.earned).sum()
    }
    pub fn possible(&self) -> f64 {
        self.criteria.iter().map(|c| c.possible).sum()
    }
}

fn round1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

/// When `location` is a project's folder, the topic it belongs to.
pub fn project_owner(location: &str) -> Option<&str> {
    let parts: Vec<&str> = location.split('/').collect();
    let n = parts.len();
    if n < 4 || parts[n - 3] != EXAMS_DIR || parts[n - 2] != PROJECTS_DIR {
        return None;
    }
    let owner_len = parts[..n - 3].iter().map(|p| p.len() + 1).sum::<usize>() - 1;
    Some(&location[..owner_len])
}

fn kind_label(k: ProjectKind) -> &'static str {
    match k {
        ProjectKind::Programming => "Programming",
        ProjectKind::Cad => "CAD",
        ProjectKind::Other => "Project",
    }
}

fn fmt_num(x: f64) -> String {
    let r = round1(x);
    if r.fract() == 0.0 {
        format!("{}", r as i64)
    } else {
        format!("{r}")
    }
}

fn table_cell(s: &str) -> String {
    s.replace('|', "\\|").replace('\n', " ")
}

fn fence(content: &str) -> String {
    let mut ticks = "```".to_string();
    while content.contains(&ticks) {
        ticks.push('`');
    }
    format!("{ticks}\n{}\n{ticks}", content.trim_end_matches('\n'))
}

/// The readable brief: everything above "## Grades".
fn brief_markdown(name: &str, topic: &str, b: &ProjectBrief, drawing: bool) -> String {
    let mut out = format!("# {name}\n\n");
    let mut facts = vec![kind_label(b.kind).to_string()];
    if !b.tool.is_empty() {
        facts.push(b.tool.clone());
    }
    facts.push(format!("about {} hour{}", fmt_num(b.hours), if b.hours == 1.0 { "" } else { "s" }));
    facts.push(b.difficulty.clone());
    out.push_str(&format!(
        "> [!info] {}\n> A project for [[{}]]. Do it in your own tools, put your files in the Submission folder (or upload them in StudyAid), and have it graded against the rubric below.\n\n",
        facts.join(" · "),
        paths::file_name(topic)
    ));
    if !b.summary.is_empty() {
        out.push_str(&format!("{}\n\n", b.summary.trim()));
    }
    let list = |title: &str, items: &[String], tasks: bool| {
        if items.is_empty() {
            return String::new();
        }
        let mark = if tasks { "- [ ] " } else { "- " };
        format!("## {title}\n\n{}\n\n", items.iter().map(|i| format!("{mark}{}", i.replace('\n', " "))).collect::<Vec<_>>().join("\n"))
    };
    out.push_str(&list("Requirements", &b.requirements, true));
    if b.kind == ProjectKind::Cad && (!b.specs.is_empty() || b.envelope.is_some() || !b.holes.is_empty()) {
        out.push_str(&format!("## Specifications\n\nUnits: {}\n\n", if b.units == "in" { "inches" } else { "millimeters" }));
        if !b.specs.is_empty() {
            out.push_str("| Feature | Value | Tolerance |\n|---|---|---|\n");
            for s in &b.specs {
                out.push_str(&format!("| {} | {} | {} |\n", table_cell(&s.feature), table_cell(&s.value), table_cell(&s.tolerance)));
            }
            out.push('\n');
        }
        if let Some(e) = &b.envelope {
            out.push_str(&format!(
                "Overall size: {} × {} × {} {}\n\n",
                fmt_num(e.length),
                fmt_num(e.width),
                fmt_num(e.height),
                b.units
            ));
        }
    }
    if drawing {
        out.push_str(&format!("## Drawing\n\n![[{name} drawing.svg]]\n\n"));
    }
    out.push_str(&list("Deliverables", &b.deliverables, false));
    if !b.tests.is_empty() {
        out.push_str("## Test cases\n\nRun your program with each input and compare what it prints.\n\n");
        for (i, t) in b.tests.iter().enumerate() {
            let title = if t.name.is_empty() { format!("Test {}", i + 1) } else { t.name.clone() };
            out.push_str(&format!("### {}. {title}\n\n", i + 1));
            if !t.input.is_empty() {
                out.push_str(&format!("Input:\n\n{}\n\n", fence(&t.input)));
            }
            out.push_str(&format!("Expected output:\n\n{}\n\n", fence(&t.expected)));
        }
    }
    if !b.starter_files.is_empty() {
        out.push_str("## Starter files\n\nThese are in the Starter folder. Copy them to start from.\n\n");
        for f in &b.starter_files {
            out.push_str(&format!("- [[{STARTER_DIR}/{}]]\n", f.name));
        }
        out.push('\n');
    }
    out.push_str(&format!("## Rubric\n\n| Criterion | Points | What earns them |\n|---|---|---|\n"));
    for r in &b.rubric {
        out.push_str(&format!("| {} | {} | {} |\n", table_cell(&r.criterion), fmt_num(r.points), table_cell(&r.description)));
    }
    out.push_str(&format!("| **Total** | **{}** | |\n\n", fmt_num(b.total_points())));
    if !b.hints.is_empty() {
        out.push_str("> [!tip]- Hints\n");
        for h in &b.hints {
            out.push_str(&format!("> - {}\n", h.replace('\n', " ")));
        }
        out.push('\n');
    }
    out
}

fn results_markdown(g: &ProjectGrade, today: NaiveDate) -> String {
    let mut out = format!(
        "## Results ({})\n\n**{} / {}**",
        today.format("%Y-%m-%d"),
        fmt_num(g.earned()),
        fmt_num(g.possible())
    );
    if !g.summary.trim().is_empty() {
        out.push_str(&format!(". {}", g.summary.trim().replace('\n', " ")));
    }
    out.push_str("\n\n| Criterion | Score | Feedback |\n|---|---|---|\n");
    for c in &g.criteria {
        out.push_str(&format!(
            "| {} | {} / {} | {} |\n",
            table_cell(&c.criterion),
            fmt_num(c.earned),
            fmt_num(c.possible),
            table_cell(&c.feedback)
        ));
    }
    if !g.spec_checks.is_empty() {
        out.push_str("\n### Dimensions and features\n\n| | Feature | Expected | Found | How |\n|---|---|---|---|---|\n");
        for s in &g.spec_checks {
            out.push_str(&format!(
                "| {} | {} | {} | {} | {} |\n",
                if s.ok { "✓" } else { "✗" },
                table_cell(&s.feature),
                table_cell(&s.expected),
                table_cell(&s.found),
                table_cell(&[s.source.as_str(), s.note.as_str()].iter().filter(|x| !x.is_empty()).cloned().collect::<Vec<_>>().join(": "))
            ));
        }
    }
    for (title, items) in [("What went well", &g.strengths), ("To improve", &g.improvements)] {
        if !items.is_empty() {
            out.push_str(&format!("\n### {title}\n\n"));
            for i in items {
                out.push_str(&format!("- {}\n", i.replace('\n', " ")));
            }
        }
    }
    if !g.files.is_empty() {
        out.push_str(&format!(
            "\nGraded: {}\n",
            g.files.iter().map(|f| format!("[[{f}|{}]]", paths::file_name(f))).collect::<Vec<_>>().join(", ")
        ));
    }
    out
}

fn files_in(v: &Vault, dir: &str) -> Vec<String> {
    let Ok(abs) = v.abs(dir) else { return vec![] };
    let mut out: Vec<String> = walkdir::WalkDir::new(&abs)
        .max_depth(4)
        .into_iter()
        .flatten()
        .filter(|e| e.file_type().is_file())
        .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
        .filter_map(|e| v.rel(e.path()))
        .collect();
    out.sort_by_key(|f| f.to_lowercase());
    out
}

impl Vault {
    /// Makes a project's folder, its note, its brief and starter files. A
    /// CAD drawing is added afterwards (the app draws it).
    pub fn create_project(&self, topic: &str, name: &str, brief: &ProjectBrief, today: NaiveDate) -> Result<Project> {
        let topic = topic.trim_matches('/');
        let name = paths::validate_name(name)?;
        if topic.is_empty() || !self.abs(topic)?.is_dir() {
            return Err(Error::NotFound(topic.to_string()));
        }
        let brief = brief.clone().cleaned();
        if brief.requirements.is_empty() && brief.summary.is_empty() {
            return Err(Error::Refused("A project needs a description or some requirements.".into()));
        }
        let rel = [topic, EXAMS_DIR, PROJECTS_DIR, &name].join("/");
        let dir = self.abs(&rel)?;
        if dir.exists() {
            return Err(Error::AlreadyExists(rel));
        }
        fs::create_dir_all(dir.join(SUBMISSION_DIR)).at(&dir)?;
        if !brief.starter_files.is_empty() {
            let starter = dir.join(STARTER_DIR);
            fs::create_dir_all(&starter).at(&starter)?;
            for f in &brief.starter_files {
                write_atomic(&starter.join(&f.name), f.content.as_bytes())?;
            }
        }
        write_atomic(&dir.join(BRIEF_FILE), serde_json::to_string_pretty(&brief).unwrap_or_default().as_bytes())?;
        let mut doc = Document::default();
        doc.set("type", "project");
        doc.set("kind", brief.kind.id());
        if !brief.tool.is_empty() {
            doc.set("tool", brief.tool.clone());
        }
        doc.set("difficulty", brief.difficulty.clone());
        doc.set("hours", brief.hours);
        doc.set("created", today.format("%Y-%m-%d").to_string());
        doc.body = brief_markdown(&name, topic, &brief, brief.drawing.is_some());
        write_atomic(&dir.join(format!("{name}.md")), doc.to_markdown().as_bytes())?;
        self.read_project(&rel)
    }

    pub fn read_project(&self, path: &str) -> Result<Project> {
        let rel = path.trim_matches('/');
        let owner = project_owner(rel).ok_or_else(|| Error::InvalidPath(rel.to_string()))?;
        let dir = self.abs(rel)?;
        if !dir.is_dir() {
            return Err(Error::NotFound(rel.to_string()));
        }
        let name = paths::file_name(rel).to_string();
        let note = paths::join(rel, &format!("{name}.md"));
        let doc = self.read_text(&note).ok().and_then(|t| Document::parse(&t).ok()).unwrap_or_default();
        let date = |key: &str| doc.get_str(key).and_then(|c| NaiveDate::parse_from_str(c.trim(), "%Y-%m-%d").ok());
        let brief: ProjectBrief = fs::read_to_string(dir.join(BRIEF_FILE))
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        let drawing = paths::join(rel, &format!("{name} drawing.svg"));
        let text = |k: &str| doc.get_str(k).filter(|s| !s.trim().is_empty());
        Ok(Project {
            path: rel.to_string(),
            name,
            topic: owner.to_string(),
            created: date("created"),
            drawing: self.abs(&drawing).is_ok_and(|p| p.is_file()).then_some(drawing),
            starter: files_in(self, &paths::join(rel, STARTER_DIR)),
            submitted: files_in(self, &paths::join(rel, SUBMISSION_DIR)),
            grades: doc.get_list("grades"),
            graded: date("graded"),
            score: text("score"),
            best: text("best"),
            note,
            brief,
        })
    }

    /// Projects in a topic and its subtopics, or in the whole library when
    /// `topic` is empty, newest first.
    pub fn list_projects(&self, topic: &str) -> Result<Vec<Project>> {
        let topic = topic.trim_matches('/');
        let root = self.abs(topic)?;
        let mut out = Vec::new();
        for e in walkdir::WalkDir::new(&root)
            .min_depth(2)
            .into_iter()
            .filter_entry(|e| !e.file_name().to_string_lossy().starts_with('.'))
            .flatten()
        {
            if !e.file_type().is_dir() || e.file_name() != PROJECTS_DIR {
                continue;
            }
            let Some(parent) = e.path().parent() else { continue };
            if parent.file_name().is_none_or(|n| n != EXAMS_DIR) {
                continue;
            }
            let Ok(entries) = fs::read_dir(e.path()) else { continue };
            for p in entries.flatten() {
                if !p.path().is_dir() || p.file_name().to_string_lossy().starts_with('.') {
                    continue;
                }
                if let Some(rel) = self.rel(&p.path()) {
                    if let Ok(project) = self.read_project(&rel) {
                        out.push(project);
                    }
                }
            }
        }
        out.sort_by(|a, b| b.created.cmp(&a.created).then_with(|| a.name.cmp(&b.name)));
        Ok(out)
    }

    /// Records a grading: the score and history in the note's properties,
    /// the results at the end of the note, and each rubric line in the log
    /// (replacing what an earlier grading of this project logged, so weak
    /// areas go by your latest submission).
    pub fn save_project_grade(&self, path: &str, grade: &ProjectGrade, today: NaiveDate) -> Result<Project> {
        let p = self.read_project(path)?;
        let mut doc = match self.read_text(&p.note) {
            Ok(t) => Document::parse(&t)?,
            Err(_) => Document::default(),
        };
        let mut grade = grade.clone();
        for c in &mut grade.criteria {
            c.possible = finite(c.possible).max(0.0);
            c.earned = round1(finite(c.earned).clamp(0.0, c.possible));
        }
        let (earned, possible) = (grade.earned(), grade.possible());
        let score = format!("{} / {}", fmt_num(earned), fmt_num(possible));
        let share = |s: &str| -> f64 {
            let mut it = s.split('/').map(|x| x.trim().split_whitespace().last().unwrap_or("").parse::<f64>().unwrap_or(0.0));
            let (a, b) = (it.next().unwrap_or(0.0), it.next().unwrap_or(0.0));
            if b > 0.0 { a / b } else { 0.0 }
        };
        let mut grades = doc.get_list("grades");
        grades.push(format!("{} {score}", today.format("%Y-%m-%d")));
        let best = grades
            .iter()
            .map(|g| g.split_once(' ').map_or(g.as_str(), |(_, s)| s).to_string())
            .max_by(|a, b| share(a).total_cmp(&share(b)))
            .unwrap_or_else(|| score.clone());
        doc.set("type", "project");
        doc.set("graded", today.format("%Y-%m-%d").to_string());
        doc.set("score", score.clone());
        doc.set("best", best);
        doc.set("grades", serde_yaml::Value::Sequence(grades.iter().map(|g| serde_yaml::Value::from(g.clone())).collect()));
        // Everything from "## Grades" on is the app's, and written again.
        if let Some(at) = doc.body.find("\n## Grades") {
            doc.body.truncate(at);
        }
        let history = grades
            .iter()
            .enumerate()
            .map(|(i, g)| {
                let (d, s) = g.split_once(' ').unwrap_or((g, ""));
                format!("{}. {d}: {s}", i + 1)
            })
            .collect::<Vec<_>>()
            .join("\n");
        doc.body = format!("{}\n\n## Grades\n\n{history}\n\n{}\n", doc.body.trim_end(), results_markdown(&grade, today));
        write_atomic(&self.abs(&p.note)?, doc.to_markdown().as_bytes())?;
        self.log_project_grade(&p, &grade, today)?;
        self.read_project(&p.path)
    }

    fn log_project_grade(&self, p: &Project, g: &ProjectGrade, today: NaiveDate) -> Result<()> {
        let log = self.app_dir().join(PROJECTS_LOG);
        if let Some(dir) = log.parent() {
            fs::create_dir_all(dir).at(dir)?;
        }
        let prefix = format!("{}#", p.path);
        let kept: Vec<String> = fs::read_to_string(&log)
            .unwrap_or_default()
            .lines()
            .filter(|l| {
                serde_json::from_str::<serde_json::Value>(l)
                    .ok()
                    .and_then(|v| v["path"].as_str().map(|s| !s.starts_with(&prefix)))
                    .unwrap_or(true)
            })
            .map(String::from)
            .collect();
        let now = chrono::Local::now().to_rfc3339();
        let mut text = kept.join("\n");
        if !text.is_empty() {
            text.push('\n');
        }
        for (i, c) in g.criteria.iter().enumerate() {
            if c.possible <= 0.0 {
                continue;
            }
            let score = (c.earned / c.possible).clamp(0.0, 1.0);
            let line = serde_json::json!({
                "at": now,
                "date": today,
                "path": format!("{}#{}", p.path, i + 1),
                "topic": p.topic,
                "correct": score >= 0.7,
                "score": score,
                "point": format!("{}: {}", p.name, c.criterion),
                "why": c.feedback,
            });
            text.push_str(&line.to_string());
            text.push('\n');
        }
        let mut f = fs::File::create(&log).at(&log)?;
        f.write_all(text.as_bytes()).at(&log)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn brief() -> ProjectBrief {
        ProjectBrief {
            title: "Bracket".into(),
            kind: ProjectKind::Cad,
            tool: "SolidWorks".into(),
            difficulty: "easy".into(),
            hours: 1.7,
            summary: "Model the bracket.".into(),
            requirements: vec!["Base plate 80 × 40 × 6".into(), "  ".into()],
            rubric: vec![
                RubricItem { criterion: "Dimensions".into(), points: 60.0, description: "Within tolerance".into() },
                RubricItem { criterion: "Features".into(), points: 40.0, description: "All holes".into() },
            ],
            starter_files: vec![
                StarterFile { name: "../evil.cpp".into(), content: "int main(){}".into() },
                StarterFile { name: "notes.md".into(), content: "x".into() },
            ],
            units: "inches".into(),
            envelope: Some(Envelope { length: 80.0, width: 40.0, height: 30.0 }),
            holes: vec![HoleSpec { diameter: 8.0, count: 4 }],
            drawing: Some(Drawing {
                views: vec![DrawingView {
                    name: "Front".into(),
                    shapes: vec![
                        Shape { kind: "rect".into(), w: 80.0, h: 6.0, style: "bogus".into(), ..Default::default() },
                        Shape { kind: "spline".into(), ..Default::default() },
                    ],
                    dims: vec![Dim { kind: "horizontal".into(), x2: 80.0, ..Default::default() }],
                }],
            }),
            ..Default::default()
        }
    }

    #[test]
    fn briefs_are_cleaned() {
        let b = brief().cleaned();
        assert_eq!(b.difficulty, "beginner");
        assert_eq!(b.hours, 1.5);
        assert_eq!(b.units, "in");
        assert_eq!(b.requirements.len(), 1);
        assert_eq!(b.starter_files.len(), 1);
        assert_eq!(b.starter_files[0].name, "evil.cpp");
        let d = b.drawing.as_ref().unwrap();
        assert_eq!(d.views[0].shapes.len(), 1);
        assert_eq!(d.views[0].shapes[0].style, "visible");
        assert_eq!(b.total_points(), 100.0);
        // Not CAD: no sizes to check.
        let p = ProjectBrief { kind: ProjectKind::Programming, ..brief() }.cleaned();
        assert!(p.envelope.is_none() && p.holes.is_empty());
        // No points given: shared evenly.
        let z = ProjectBrief {
            rubric: vec![RubricItem { criterion: "A".into(), ..Default::default() }, RubricItem { criterion: "B".into(), ..Default::default() }],
            ..brief()
        }
        .cleaned();
        assert_eq!(z.total_points(), 100.0);
        // Unknown kinds read as "other".
        let k: ProjectBrief = serde_json::from_str(r#"{"kind":"simulink"}"#).unwrap();
        assert_eq!(k.kind, ProjectKind::Other);
    }

    #[test]
    fn projects_are_kept_graded_and_logged() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::create(dir.path()).unwrap();
        v.create_topic("", "Design").unwrap();
        let today = NaiveDate::from_ymd_opt(2026, 12, 20).unwrap();
        let p = v.create_project("Design", "Bracket", &brief(), today).unwrap();
        assert_eq!(p.path, "Design/Exams/Projects/Bracket");
        assert_eq!(p.topic, "Design");
        assert_eq!(p.starter, vec!["Design/Exams/Projects/Bracket/Starter/evil.cpp".to_string()]);
        assert!(p.submitted.is_empty() && p.drawing.is_none() && p.graded.is_none());
        assert_eq!(p.brief.rubric.len(), 2);
        let note = v.read_text(&p.note).unwrap();
        assert!(note.contains("type: project"));
        assert!(note.contains("![[Bracket drawing.svg]]"));
        assert!(note.contains("| **Total** | **100** | |"));
        assert!(v.create_project("Design", "Bracket", &brief(), today).is_err());
        // The Exams folder isn't a topic, and projects aren't exams.
        assert!(v.tree().unwrap()[0].children.iter().all(|n| n.name != EXAMS_DIR));
        assert!(v.list_exams().unwrap().is_empty());

        v.add_file(&p.path, "Bracket drawing.svg", b"<svg/>").unwrap();
        v.add_file(&format!("{}/{SUBMISSION_DIR}", p.path), "bracket.step", b"ISO").unwrap();
        let p = v.read_project(&p.path).unwrap();
        assert!(p.drawing.is_some());
        assert_eq!(p.submitted.len(), 1);

        let g = |a: f64, b: f64| ProjectGrade {
            criteria: vec![
                CriterionGrade { criterion: "Dimensions".into(), earned: a, possible: 60.0, feedback: "Base is 78 long".into() },
                CriterionGrade { criterion: "Features".into(), earned: b, possible: 40.0, feedback: "".into() },
            ],
            summary: "Close.".into(),
            files: p.submitted.clone(),
            ..Default::default()
        };
        v.save_project_grade(&p.path, &g(30.0, 40.0), today).unwrap();
        let p = v.save_project_grade(&p.path, &g(55.0, 99.0), today).unwrap();
        assert_eq!(p.score.as_deref(), Some("95 / 100"));
        assert_eq!(p.best.as_deref(), Some("95 / 100"));
        assert_eq!(p.grades, vec!["2026-12-20 70 / 100".to_string(), "2026-12-20 95 / 100".to_string()]);
        let note = v.read_text(&p.note).unwrap();
        assert_eq!(note.matches("## Results").count(), 1);
        assert_eq!(note.matches("## Grades").count(), 1);
        assert!(note.contains("## Rubric"));

        // Logged once per rubric line, for the latest grading only.
        let log = fs::read_to_string(v.app_dir().join(PROJECTS_LOG)).unwrap();
        assert_eq!(log.lines().count(), 2);
        let w = v.weak_areas(today, 90, None);
        assert_eq!(w.topics[0].topic, "Design");
        assert_eq!(w.topics[0].answers, 2);
        // A worse grade later shows up as a weak spot.
        v.save_project_grade(&p.path, &g(10.0, 40.0), today).unwrap();
        let w = v.weak_areas(today, 90, None);
        let item = w.items.iter().find(|i| i.kind == "project").unwrap();
        assert_eq!(item.label, "Bracket: Dimensions");
        assert_eq!(item.why.as_deref(), Some("Base is 78 long"));

        assert_eq!(v.list_projects("").unwrap().len(), 1);
        assert_eq!(v.list_projects("Design").unwrap().len(), 1);
        assert_eq!(project_owner("A/B/Exams/Projects/P"), Some("A/B"));
        assert_eq!(project_owner("A/Exams/Worksheets/P"), None);
    }
}
