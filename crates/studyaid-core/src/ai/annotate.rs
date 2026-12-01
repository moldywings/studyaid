//! AI annotation of a PDF: the model picks the key passages on each page to
//! highlight (quoting them word for word, so the app can find them on the
//! page) and writes a short summary of each section. The app turns these
//! into ordinary PDF highlights and notes that the student can change.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::provider::ChatRequest;

/// Characters of page text sent in one request. The app sends a long PDF in
/// several requests of about this size.
pub const BATCH_CHARS: usize = 20_000;
/// A single page longer than this is cut.
const PAGE_CHARS: usize = 8_000;
/// Most highlights kept for one page.
const MAX_PER_PAGE: usize = 8;
/// Quotes longer than this (in words) are dropped: a highlight should be a
/// passage, not the page.
const MAX_QUOTE_WORDS: usize = 60;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageText {
    /// 1-based page number.
    pub page: u32,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    /// A main idea or important claim.
    Key,
    /// A term being defined.
    Definition,
    /// A worked example, formula or important figure.
    Example,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiHighlight {
    pub page: u32,
    pub quote: String,
    pub kind: Kind,
    #[serde(default)]
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSummary {
    pub page: u32,
    /// The section's heading as printed on the page, or "" for the top of the page.
    #[serde(default)]
    pub heading: String,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Annotations {
    #[serde(default)]
    pub highlights: Vec<AiHighlight>,
    #[serde(default)]
    pub summaries: Vec<AiSummary>,
}

fn schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "highlights": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "page": {"type": "integer"},
                        "quote": {"type": "string"},
                        "kind": {"type": "string", "enum": ["key", "definition", "example"]},
                        "note": {"type": "string"}
                    },
                    "required": ["page", "quote", "kind", "note"],
                    "additionalProperties": false
                }
            },
            "summaries": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "page": {"type": "integer"},
                        "heading": {"type": "string"},
                        "summary": {"type": "string"}
                    },
                    "required": ["page", "heading", "summary"],
                    "additionalProperties": false
                }
            }
        },
        "required": ["highlights", "summaries"],
        "additionalProperties": false
    })
}

const SYSTEM: &str = r#"You annotate study material (lecture slides, textbook chapters, articles, handouts) for a student, the way a strong student would mark up their copy. You get the text of some pages of a PDF, page by page.

Highlights: pick the passages worth remembering: main ideas, definitions of terms, and key examples, formulas or results. Be selective: usually 1 to 4 per page, none on pages with nothing important (title pages, references, contents). Each "quote" must be copied exactly from the page text, word for word with the same spelling and punctuation, and must not run across pages. Keep quotes short: the phrase or sentence that carries the idea, not whole paragraphs. "kind" is "key" for a main idea, "definition" for a term being defined, "example" for an example, formula or result. "note" is an optional short remark (under 20 words) that adds something, such as why it matters or how it links to other ideas; leave it "" rather than repeat the quote.

Summaries: write a summary of each section: 1 to 3 plain sentences saying what the section covers and its main point, so the student can review quickly. Put it on the page where the section starts, with "heading" copied exactly from that page's text (the section's title as printed), or "" if the section has no heading or starts at the top of the page. Slides: treat each slide with real content as a section. Skip title pages and pages with little content.

Write for a student: clear and accurate, no filler. Use LaTeX between $...$ for math in notes and summaries.

Answer with JSON only, in exactly this shape:
{"highlights": [{"page": 1, "quote": "...", "kind": "key", "note": ""}], "summaries": [{"page": 1, "heading": "...", "summary": "..."}]}"#;

fn cut(text: &str, max: usize) -> String {
    let t = text.trim();
    if t.len() <= max {
        return t.to_string();
    }
    let mut end = max;
    while !t.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n[the rest of this page is left out]", &t[..end])
}

/// The request for some pages of a PDF. `highlights` and `summaries` say
/// which the student asked for.
pub fn request(title: &str, pages: &[PageText], highlights: bool, summaries: bool) -> ChatRequest {
    let body: Vec<String> = pages
        .iter()
        .map(|p| format!("<page number=\"{}\">\n{}\n</page>", p.page, cut(&p.text, PAGE_CHARS)))
        .collect();
    let ask = match (highlights, summaries) {
        (true, false) => "Add highlights only; leave \"summaries\" empty.",
        (false, true) => "Write section summaries only; leave \"highlights\" empty.",
        _ => "Add highlights and section summaries.",
    };
    let words: usize = pages.iter().map(|p| p.text.split_whitespace().count()).sum();
    // Room for the quotes and summaries, which grow with the text.
    let max_tokens = (1_500 + words * 2 / 3).clamp(2_000, 12_000) as u32;
    ChatRequest {
        system: SYSTEM.into(),
        user: format!(
            "PDF: {}\n{ask}\n\n{}",
            title.trim(),
            body.join("\n\n")
        ),
        max_tokens,
        json_schema: Some(schema()),
        quick: true,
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

/// Reads the model's answer, keeping only what's on the pages that were sent.
pub fn parse(text: &str, pages: &[PageText]) -> Result<Annotations, String> {
    let mut a: Annotations = serde_json::from_str(strip_fence(text))
        .map_err(|e| format!("the answer wasn't valid JSON ({e})"))?;
    let sent: HashSet<u32> = pages.iter().map(|p| p.page).collect();
    let mut seen = HashSet::new();
    let mut per_page = std::collections::HashMap::<u32, usize>::new();
    a.highlights = a
        .highlights
        .into_iter()
        .map(|mut h| {
            h.quote = h.quote.split_whitespace().collect::<Vec<_>>().join(" ");
            h.note = h.note.trim().to_string();
            h
        })
        .filter(|h| sent.contains(&h.page))
        .filter(|h| {
            let words = h.quote.split_whitespace().count();
            h.quote.chars().filter(|c| c.is_alphanumeric()).count() >= 3 && words <= MAX_QUOTE_WORDS
        })
        .filter(|h| seen.insert((h.page, h.quote.to_lowercase())))
        .filter(|h| {
            let n = per_page.entry(h.page).or_default();
            *n += 1;
            *n <= MAX_PER_PAGE
        })
        .collect();
    let mut seen = HashSet::new();
    a.summaries = a
        .summaries
        .into_iter()
        .map(|mut s| {
            s.heading = s.heading.split_whitespace().collect::<Vec<_>>().join(" ");
            s.summary = s.summary.trim().to_string();
            s
        })
        .filter(|s| sent.contains(&s.page) && !s.summary.is_empty())
        .filter(|s| seen.insert((s.page, s.heading.to_lowercase())))
        .collect();
    Ok(a)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::tasks::check_size;

    fn pages() -> Vec<PageText> {
        vec![
            PageText {
                page: 3,
                text: "Osmosis\nOsmosis is the diffusion of water across a membrane.".into(),
            },
            PageText {
                page: 4,
                text: "Active transport uses ATP.".into(),
            },
        ]
    }

    #[test]
    fn request_carries_pages_and_choice() {
        let r = request("Lecture 4.pdf", &pages(), true, false);
        assert!(r.user.contains("<page number=\"3\">"));
        assert!(r.user.contains("highlights only"));
        assert!(r.json_schema.is_some());
        assert!(r.max_tokens >= 2_000);
        check_size(&r).unwrap();
        let r = request("x", &pages(), false, true);
        assert!(r.user.contains("summaries only"));
    }

    #[test]
    fn long_pages_are_cut() {
        let p = vec![PageText {
            page: 1,
            text: "word ".repeat(5_000),
        }];
        let r = request("x", &p, true, true);
        assert!(r.user.contains("left out"));
        assert!(r.user.len() < PAGE_CHARS + 500);
    }

    #[test]
    fn parse_keeps_what_fits() {
        let answer = r#"```json
{"highlights": [
  {"page": 3, "quote": "Osmosis is the  diffusion\nof water", "kind": "definition", "note": " Key term "},
  {"page": 3, "quote": "osmosis is the diffusion of water", "kind": "key", "note": ""},
  {"page": 9, "quote": "Not a page we sent", "kind": "key", "note": ""},
  {"page": 4, "quote": "a", "kind": "key", "note": ""},
  {"page": 4, "quote": "Active transport uses ATP.", "kind": "key", "note": ""}
 ],
 "summaries": [
  {"page": 3, "heading": "Osmosis", "summary": "What osmosis is."},
  {"page": 3, "heading": "osmosis", "summary": "Again."},
  {"page": 4, "heading": "", "summary": "  "}
 ]}
```"#;
        let a = parse(answer, &pages()).unwrap();
        assert_eq!(a.highlights.len(), 2);
        assert_eq!(a.highlights[0].quote, "Osmosis is the diffusion of water");
        assert_eq!(a.highlights[0].kind, Kind::Definition);
        assert_eq!(a.highlights[0].note, "Key term");
        assert_eq!(a.highlights[1].page, 4);
        assert_eq!(a.summaries.len(), 1);
        assert!(parse("not json", &pages()).is_err());
    }

    #[test]
    fn at_most_a_few_per_page() {
        let many: Vec<String> = (0..20)
            .map(|i| format!(r#"{{"page": 3, "quote": "idea number {i}", "kind": "key", "note": ""}}"#))
            .collect();
        let answer = format!(r#"{{"highlights": [{}], "summaries": []}}"#, many.join(","));
        assert_eq!(parse(&answer, &pages()).unwrap().highlights.len(), MAX_PER_PAGE);
    }
}
