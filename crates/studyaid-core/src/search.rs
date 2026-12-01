//! Offline search across notes, cards and file names.
//!
//! This first version reads the files on each search, which is fast enough
//! for libraries of a few thousand notes. A saved index (rebuilt from the
//! files whenever needed) comes later. PDFs are searched through the text
//! the app saved for them (see `pdftext`).

use serde::Serialize;

use crate::frontmatter::Document;
use crate::vault::{extension, NodeKind, Vault, CARDS_DIR};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HitKind {
    Note,
    Card,
    File,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub path: String,
    pub title: String,
    pub kind: HitKind,
    /// A short piece of text around the first match.
    pub snippet: String,
    pub score: u32,
    /// For a PDF, the page with the first match.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
}

impl Vault {
    /// Finds items containing every word of `query` (any case).
    pub fn search(&self, query: &str, limit: usize) -> Vec<Hit> {
        let terms: Vec<String> = query
            .split_whitespace()
            .map(|t| t.to_lowercase())
            .filter(|t| !t.is_empty())
            .collect();
        if terms.is_empty() {
            return Vec::new();
        }
        let mut hits = Vec::new();
        for path in self.all_files() {
            let name = path.rsplit('/').next().unwrap_or(&path).to_string();
            let is_md = extension(&name) == "md";
            let is_card = is_md && path.split('/').rev().nth(1) == Some(CARDS_DIR);
            let title = if is_md {
                name.trim_end_matches(".md").to_string()
            } else {
                name.clone()
            };
            let mut pdf_pages = None;
            let body = if is_md {
                match self.read_text(&path) {
                    Ok(t) => Document::parse(&t).map(|d| d.body).unwrap_or(t),
                    Err(_) => continue,
                }
            } else if extension(&name) == "pdf" {
                let pages = self.pdf_text(&path).unwrap_or_default();
                let body = pages.join("\n\n");
                pdf_pages = Some(pages);
                body
            } else if NodeKind::of_file(&name) == NodeKind::Other && !name.contains('.') {
                continue;
            } else {
                String::new()
            };
            let title_l = title.to_lowercase();
            let body_l = body.to_lowercase();
            let path_l = path.to_lowercase();
            let mut score = 0u32;
            let mut all = true;
            for t in &terms {
                let in_title = title_l.contains(t.as_str());
                let in_body = body_l.matches(t.as_str()).count() as u32;
                let in_path = path_l.contains(t.as_str());
                if !in_title && in_body == 0 && !in_path {
                    all = false;
                    break;
                }
                score += in_body.min(20) + if in_title { 25 } else { 0 } + if in_path { 3 } else { 0 };
            }
            if !all {
                continue;
            }
            let (title, kind) = if is_card {
                let front = body.split("\n---").next().unwrap_or("").trim();
                (first_line(front), HitKind::Card)
            } else if is_md {
                (title, HitKind::Note)
            } else {
                (title, HitKind::File)
            };
            // A card's two sides read better side by side than with the
            // separator line between them.
            let (body, body_l) = if is_card {
                let joined = body.replacen("\n---\n", "  ·  ", 1);
                let lower = joined.to_lowercase();
                (joined, lower)
            } else {
                (body, body_l)
            };
            // The page to open: the first with every word on it, or else the
            // first with the first word.
            let page = pdf_pages.as_ref().and_then(|pages| {
                let lower: Vec<String> = pages.iter().map(|p| p.to_lowercase()).collect();
                lower
                    .iter()
                    .position(|p| terms.iter().all(|t| p.contains(t.as_str())))
                    .or_else(|| {
                        lower
                            .iter()
                            .position(|p| terms.iter().any(|t| p.contains(t.as_str())))
                    })
            });
            let (text, text_l) = match (page, &pdf_pages) {
                (Some(i), Some(pages)) => (pages[i].clone(), pages[i].to_lowercase()),
                _ => (body, body_l),
            };
            let first = terms
                .iter()
                .find(|t| text_l.contains(t.as_str()))
                .unwrap_or(&terms[0]);
            let page = page.map(|i| i as u32 + 1);
            hits.push(Hit {
                snippet: snippet(&text, &text_l, first),
                path,
                title,
                kind,
                score,
                page,
            });
        }
        hits.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.path.cmp(&b.path)));
        hits.truncate(limit);
        hits
    }
}

fn first_line(s: &str) -> String {
    let line = s.lines().next().unwrap_or("").trim();
    let mut out: String = line.chars().take(80).collect();
    if line.chars().count() > 80 {
        out.push('…');
    }
    out
}

fn snippet(body: &str, body_lower: &str, term: &str) -> String {
    const RADIUS: usize = 60;
    let Some(at) = body_lower.find(term) else {
        return first_line(body);
    };
    // Lowercasing can change byte lengths, so map positions by characters.
    let char_at = body_lower[..at].chars().count();
    let chars: Vec<char> = body.chars().collect();
    let start = char_at.saturating_sub(RADIUS);
    let end = (char_at + term.chars().count() + RADIUS).min(chars.len());
    let mut s: String = chars[start.min(chars.len())..end]
        .iter()
        .map(|c| if c.is_whitespace() { ' ' } else { *c })
        .collect();
    s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if start > 0 {
        s.insert(0, '…');
    }
    if end < chars.len() {
        s.push('…');
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cards::CardInput;

    #[test]
    fn finds_text_inside_pdfs() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::open(dir.path()).unwrap();
        v.create_topic("", "Bio").unwrap();
        std::fs::write(dir.path().join("Bio/scan.pdf"), b"%PDF").unwrap();
        assert!(v.search("osmosis", 10).is_empty());
        v.save_pdf_text(
            "Bio/scan.pdf",
            vec![
                "Diffusion moves particles.".into(),
                "Osmosis is the diffusion of water across a membrane.".into(),
            ],
        )
        .unwrap();
        let hits = v.search("osmosis water", 10);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path, "Bio/scan.pdf");
        assert_eq!(hits[0].page, Some(2));
        assert!(hits[0].snippet.starts_with("Osmosis is"), "{}", hits[0].snippet);
        assert_eq!(v.search("diffusion", 10)[0].page, Some(1));
    }

    #[test]
    fn finds_notes_cards_and_files() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::open(dir.path()).unwrap();
        v.create_topic("", "Bio").unwrap();
        let n = v.create_note("Bio", "Cells").unwrap();
        v.write_note(&n, "---\ntags: [x]\n---\nThe Mitochondria makes ATP for the cell.").unwrap();
        v.save_card(
            &CardInput {
                path: None,
                topic: "Bio".into(),
                front: "What makes ATP?".into(),
                back: "Mitochondria".into(),
                source: None,
            },
            chrono::NaiveDate::from_ymd_opt(2026, 1, 1).unwrap(),
        )
        .unwrap();
        std::fs::write(dir.path().join("Bio/atp lecture.pdf"), b"%PDF").unwrap();
        std::fs::create_dir_all(dir.path().join(".obsidian")).unwrap();
        std::fs::write(dir.path().join(".obsidian/atp.md"), "atp").unwrap();

        let hits = v.search("atp", 10);
        let kinds: Vec<_> = hits.iter().map(|h| h.kind.clone()).collect();
        assert_eq!(hits.len(), 3, "{hits:?}");
        assert!(kinds.contains(&HitKind::Note));
        assert!(kinds.contains(&HitKind::Card));
        assert!(kinds.contains(&HitKind::File));
        let card = hits.iter().find(|h| h.kind == HitKind::Card).unwrap();
        assert_eq!(card.title, "What makes ATP?");
        assert!(!card.snippet.contains("---"), "{}", card.snippet);

        let both = v.search("mitochondria CELL", 10);
        assert_eq!(both.len(), 1);
        assert_eq!(both[0].path, "Bio/Cells.md");
        assert!(both[0].snippet.contains("Mitochondria"));
        // Properties are not searched.
        assert!(v.search("tags", 10).is_empty());
        assert!(v.search("   ", 10).is_empty());
    }

    #[test]
    fn snippet_handles_unicode() {
        let body = "Ünïcödé ".repeat(30) + "target word" + &" ß".repeat(50);
        let s = snippet(&body, &body.to_lowercase(), "target");
        assert!(s.contains("target word"));
        assert!(s.starts_with('…') && s.ends_with('…'));
    }
}
