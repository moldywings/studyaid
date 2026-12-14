//! Sorting a pile of uploaded notes: the AI reads the start of each file
//! and says which topic it belongs in, from the topics the student picked,
//! or a new topic it names when nothing fits (if the student allows that).
//! It also says what kind of material each file is (textbook, slides,
//! worksheet, ...), so PDFs land in the right folder. The app shows the plan
//! for the student to change before anything is copied.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::provider::{ChatRequest, Image};
use crate::kinds::FileKind;

/// Most characters of one file's text sent.
pub const EXCERPT_CHARS: usize = 2_500;
/// Most new levels of topics below an existing one.
const MAX_NEW_DEPTH: usize = 2;

/// One uploaded file, as the AI sees it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SortFile {
    pub id: usize,
    pub name: String,
    /// The start of its text ("" for a picture or a scan without text).
    #[serde(default)]
    pub text: String,
    /// A small picture of it (a photo, or a scan's first page), if any.
    #[serde(default)]
    pub image: Option<Image>,
}

/// Where one file goes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Placement {
    pub id: usize,
    /// The topic's path: one of the library's, or a new one ("" when the AI
    /// gave none that can be used).
    pub topic: String,
    pub kind: FileKind,
    /// Why, in a few words.
    #[serde(default)]
    pub why: String,
}

fn schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "files": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "integer"},
                        "topic": {"type": "string"},
                        "kind": {"type": "string", "enum": FileKind::ALL.map(|k| k.as_str())},
                        "why": {"type": "string"}
                    },
                    "required": ["id", "topic", "kind", "why"],
                    "additionalProperties": false
                }
            }
        },
        "required": ["files"],
        "additionalProperties": false
    })
}

const SYSTEM: &str = r#"You help a student file a pile of study material (notes, lecture slides, worksheets, textbooks, exams) into their library of subjects and topics. You get an outline of the part of the library to file into, and the name and the start of each file (or a small picture of it).

For each file, pick the topic it belongs in: the most specific topic in the outline that the file is mainly about. Copy its path exactly from the outline, without the trailing "/". A file about a broad subject that has no better subtopic goes in that subject.

NEW TOPICS
When nothing in the outline fits a file well, and new topics are allowed, name a new topic instead: its path is an existing topic's path from the outline (or, where the student allows new subjects, nothing) followed by "/" and a short name, like "Biology/Cell Biology/Mitosis". Use clear names a student would use for a chapter or unit (2 to 5 words, title case, no numbers unless they're part of the name, no slashes or punctuation like : * ? " < > |). Put several files on the same new idea in the same new topic, reusing its name exactly; don't make a new topic for each file. A new topic may be at most two levels below an existing one. When new topics aren't allowed, always pick from the outline.

KIND
Also say what kind of material each file is:
- "textbook": a book or a chapter of one.
- "slides": lecture slides, handouts, class notes or a summary.
- "worksheet": a worksheet, homework, problem set or practice problems (blank or done, but not marked).
- "exam": an exam, quiz, test or past paper (blank, or its answer key).
- "graded": the student's own work that has been marked (scores, ticks, a grader's comments).
- "other": anything else.

"why": a few words on what the file is about, like "Notes on the light reactions".

Answer with JSON only, in exactly this shape, with one entry for every file id:
{"files": [{"id": 0, "topic": "...", "kind": "slides", "why": "..."}]}"#;

/// Cuts a file's text to [`EXCERPT_CHARS`], on a character boundary.
fn excerpt(text: &str) -> String {
    let t: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if t.chars().count() <= EXCERPT_CHARS {
        return t;
    }
    let cut: String = t.chars().take(EXCERPT_CHARS).collect();
    format!("{cut} […]")
}

/// The request for some files. `library` is an outline of the topics to
/// file into; `scopes` the topics the student picked (none = the whole
/// library); `allow_new` whether new topics may be made.
pub fn request(
    files: &[SortFile],
    library: &str,
    scopes: &[String],
    allow_new: bool,
) -> ChatRequest {
    let scopes: Vec<&str> = scopes
        .iter()
        .map(|s| s.trim().trim_matches('/'))
        .filter(|s| !s.is_empty())
        .collect();
    let rule = match (allow_new, scopes.is_empty()) {
        (false, _) => "New topics are NOT allowed: pick every topic from the outline.".to_string(),
        (true, true) => {
            "New topics are allowed anywhere, including new subjects at the top level.".to_string()
        }
        (true, false) => format!(
            "New topics are allowed, but only inside these topics: {}.",
            scopes.join(", ")
        ),
    };
    let mut images = Vec::new();
    let mut listed = String::new();
    for f in files {
        let name = f.name.replace(['<', '>'], "");
        let mut body = excerpt(&f.text);
        if let Some(img) = &f.image {
            images.push(img.clone());
            let note = format!("[Picture {} shows this file.]", images.len());
            body = if body.is_empty() {
                note
            } else {
                format!("{note}\n{body}")
            };
        }
        if body.is_empty() {
            body = "[No text could be read; go by the name.]".into();
        }
        listed.push_str(&format!(
            "<file id=\"{}\" name=\"{name}\">\n{body}\n</file>\n",
            f.id
        ));
    }
    let outline = if library.trim().is_empty() {
        "(The library is empty.)"
    } else {
        library.trim()
    };
    ChatRequest {
        system: SYSTEM.into(),
        user: format!(
            "<library>\n{outline}\n</library>\n\n{rule}\n\n<files>\n{}</files>",
            listed
        ),
        max_tokens: (300 + files.len() as u32 * 90).min(8_000),
        json_schema: Some(schema()),
        quick: true,
        images,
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

/// A topic name the library can hold as a folder.
fn good_name(name: &str) -> bool {
    let n = name.trim();
    !n.is_empty()
        && n == name
        && n.chars().count() <= 60
        && !n.starts_with('.')
        && !n.chars().any(|c| {
            matches!(
                c,
                '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '#' | '^' | '[' | ']'
            ) || c.is_control()
        })
        && !["Cards", "Questions", "Attachments", "Lessons", "Exams"]
            .iter()
            .any(|r| r.eq_ignore_ascii_case(n))
}

/// Whether `topic` (not in the library) can be made as a new topic: inside
/// one of `scopes` (anywhere when there are none), at most
/// [`MAX_NEW_DEPTH`] levels below an existing topic, with good names.
fn can_make(topic: &str, known: &HashSet<&str>, scopes: &[&str]) -> bool {
    if topic.is_empty() || topic.split('/').any(|p| !good_name(p)) {
        return false;
    }
    let inside = scopes.is_empty() || scopes.iter().any(|s| topic.starts_with(&format!("{s}/")));
    if !inside {
        return false;
    }
    // The deepest part of the path that already exists.
    let parts: Vec<&str> = topic.split('/').collect();
    let existing = (0..parts.len())
        .rev()
        .find(|&i| known.contains(parts[..i].join("/").as_str()) || i == 0)
        .unwrap_or(0);
    parts.len() - existing <= MAX_NEW_DEPTH
}

/// Reads the model's answer. `topics` are the topics that can be used as
/// they are (the outline's, plus new ones made for earlier files); a topic
/// that is neither one of them nor allowed as a new one becomes "". Files
/// the answer left out get "" too.
pub fn parse(
    text: &str,
    files: &[SortFile],
    topics: &[String],
    scopes: &[String],
    allow_new: bool,
) -> Result<Vec<Placement>, String> {
    #[derive(Deserialize)]
    struct Raw {
        id: usize,
        #[serde(default)]
        topic: String,
        #[serde(default)]
        kind: String,
        #[serde(default)]
        why: String,
    }
    #[derive(Deserialize)]
    struct Answer {
        files: Vec<Raw>,
    }
    let a: Answer = serde_json::from_str(strip_fence(text))
        .map_err(|e| format!("the answer wasn't valid JSON ({e})"))?;
    let known: HashSet<&str> = topics.iter().map(|t| t.trim_matches('/')).collect();
    let scopes: Vec<&str> = scopes
        .iter()
        .map(|s| s.trim().trim_matches('/'))
        .filter(|s| !s.is_empty())
        .collect();
    let mut by_id: HashMap<usize, Raw> = HashMap::new();
    for r in a.files {
        by_id.entry(r.id).or_insert(r);
    }
    // The same new topic written with other letter case is one topic.
    let mut made: HashMap<String, String> = HashMap::new();
    Ok(files
        .iter()
        .map(|f| {
            let Some(r) = by_id.remove(&f.id) else {
                return Placement {
                    id: f.id,
                    topic: String::new(),
                    kind: FileKind::Other,
                    why: String::new(),
                };
            };
            let t = r
                .topic
                .split('/')
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .collect::<Vec<_>>()
                .join("/");
            let topic = if known.contains(t.as_str()) {
                t
            } else if let Some(k) = known.iter().find(|k| k.eq_ignore_ascii_case(&t)) {
                k.to_string()
            } else if let Some(m) = made.get(&t.to_lowercase()).filter(|_| allow_new) {
                m.clone()
            } else if allow_new && can_make(&t, &known, &scopes) {
                made.entry(t.to_lowercase()).or_insert(t).clone()
            } else {
                String::new()
            };
            Placement {
                id: f.id,
                topic,
                kind: FileKind::parse(&r.kind).unwrap_or(FileKind::Other),
                why: r.why.split_whitespace().collect::<Vec<_>>().join(" "),
            }
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(id: usize, name: &str, text: &str) -> SortFile {
        SortFile {
            id,
            name: name.into(),
            text: text.into(),
            image: None,
        }
    }

    #[test]
    fn request_lists_files_and_rules() {
        let files = [
            file(
                0,
                "Lecture 3.pdf",
                "Photosynthesis   happens\nin chloroplasts",
            ),
            file(1, "IMG_1.jpg", ""),
            SortFile {
                id: 2,
                name: "scan.jpg".into(),
                text: String::new(),
                image: Some(Image {
                    media_type: "image/jpeg".into(),
                    data: "AAAA".into(),
                }),
            },
        ];
        let r = request(
            &files,
            "Biology/\n  Biology/Cells/",
            &["Biology".into()],
            true,
        );
        assert!(r.user.contains("<file id=\"0\" name=\"Lecture 3.pdf\">\nPhotosynthesis happens in chloroplasts\n</file>"));
        assert!(r.user.contains("go by the name"));
        assert!(r.user.contains("[Picture 1 shows this file.]"));
        assert_eq!(r.images.len(), 1);
        assert!(r.user.contains("only inside these topics: Biology."));
        assert!(request(&files, "", &[], false).user.contains("NOT allowed"));
        assert!(request(&files, "", &[], true).user.contains("new subjects"));
        let long = "word ".repeat(2_000);
        let r = request(&[file(0, "a", &long)], "", &[], false);
        assert!(r.user.contains("[…]"));
    }

    #[test]
    fn parse_keeps_known_and_allowed_new_topics() {
        let files: Vec<SortFile> = (0..7).map(|i| file(i, &format!("f{i}"), "")).collect();
        let topics = vec![
            "Biology".to_string(),
            "Biology/Cells".to_string(),
            "Math".to_string(),
        ];
        let answer = r#"```json
{"files": [
 {"id": 0, "topic": "Biology/Cells/", "kind": "slides", "why": " Notes on\n cells "},
 {"id": 1, "topic": "biology/cells", "kind": "textbook", "why": ""},
 {"id": 2, "topic": "Biology/Genetics", "kind": "worksheet", "why": ""},
 {"id": 3, "topic": "biology/genetics", "kind": "nonsense", "why": ""},
 {"id": 4, "topic": "Math/Algebra", "kind": "exam", "why": "outside the picked topic"},
 {"id": 5, "topic": "Biology/A/B/C", "kind": "other", "why": "too deep"}
]}
```"#;
        let p = parse(answer, &files, &topics, &["Biology".into()], true).unwrap();
        assert_eq!(p.len(), 7);
        assert_eq!(p[0].topic, "Biology/Cells");
        assert_eq!(p[0].kind, FileKind::Slides);
        assert_eq!(p[0].why, "Notes on cells");
        assert_eq!(p[1].topic, "Biology/Cells");
        assert_eq!(p[2].topic, "Biology/Genetics");
        assert_eq!(p[3].topic, "Biology/Genetics"); // same new topic
        assert_eq!(p[3].kind, FileKind::Other);
        assert_eq!(p[4].topic, ""); // not inside Biology
        assert_eq!(p[5].topic, ""); // three new levels
        assert_eq!(p[6].topic, ""); // left out of the answer

        // New topics not allowed: only known ones are kept.
        let p = parse(answer, &files, &topics, &["Biology".into()], false).unwrap();
        assert_eq!(p[0].topic, "Biology/Cells");
        assert_eq!(p[2].topic, "");

        // The whole library: a new subject is fine, bad names aren't.
        let a = r#"{"files": [{"id": 0, "topic": "Chemistry", "kind": "slides", "why": ""},
                               {"id": 1, "topic": "Chem: Part 1?", "kind": "slides", "why": ""},
                               {"id": 2, "topic": "Biology/Exams", "kind": "slides", "why": ""}]}"#;
        let p = parse(a, &files[..3], &topics, &[], true).unwrap();
        assert_eq!(p[0].topic, "Chemistry");
        assert_eq!(p[1].topic, "");
        assert_eq!(p[2].topic, "");
        assert!(parse("nope", &files, &topics, &[], true).is_err());
    }
}
