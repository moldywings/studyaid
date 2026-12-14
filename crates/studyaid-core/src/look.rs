//! What the assistant sees when it looks at something in the library: a
//! note's text and where its links go; a topic's own note (its overview),
//! its prerequisites, related topics, what needs it and what's inside it;
//! or a PDF's text.

use std::fs;

use crate::error::IoContext;
use crate::exams::EXAMS_DIR;
use crate::graph::wikilinks;
use crate::links::LinkRef;
use crate::vault::{extension, Vault, ATTACHMENTS_DIR, CARDS_DIR, QUESTIONS_DIR};
use crate::{paths, Error, Result};

/// The most text one look returns.
pub const LOOK_CHARS: usize = 8_000;

fn cut(text: String, max: usize) -> String {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n[The rest is left out.]", &text[..end])
}

/// Something to teach from.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Material {
    pub path: String,
    /// "note", "pdf" or "text".
    pub kind: String,
    /// A PDF's page count, once its text has been read.
    pub pages: Option<usize>,
    /// The topic's own note.
    pub overview: bool,
    /// The pages the topic covers, from a `[[Book.pdf#page=40-48]]` link in
    /// the topic's own note ("40-48", or "40-48, 60").
    pub range: Option<String>,
    /// For a PDF: what kind of material it is, to show it in its folder.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<crate::kinds::FileKind>,
}

/// A link target's file and page range: `Book.pdf#page=40-48|label` gives
/// ("Book.pdf", Some("40-48")).
pub fn split_pages(target: &str) -> (&str, Option<String>) {
    let target = target.split('|').next().unwrap_or("").trim();
    match target.split_once('#') {
        Some((file, frag)) => {
            let frag = frag.trim();
            let spec = frag
                .strip_prefix("pages=")
                .or_else(|| frag.strip_prefix("page="))
                .map(clean_range)
                .filter(|s| !s.is_empty());
            (file.trim(), spec)
        }
        None => (target, None),
    }
}

/// A page range with only digits, dashes, commas and single spaces.
pub fn clean_range(spec: &str) -> String {
    let kept: String = spec
        .chars()
        .map(|c| if c == '–' || c == '—' { '-' } else { c })
        .filter(|c| c.is_ascii_digit() || matches!(c, '-' | ',' | ' '))
        .collect();
    kept.split(',')
        .map(|part| part.split_whitespace().collect::<String>())
        .filter(|part| !part.is_empty() && part.chars().any(|c| c.is_ascii_digit()))
        .collect::<Vec<_>>()
        .join(", ")
}

/// Page numbers (from 1) to indexes, from "3", "40-48" or "3, 7-9".
pub fn page_list(spec: &str, count: usize) -> Vec<usize> {
    let mut out = Vec::new();
    for part in spec.split(',') {
        let part = part
            .trim()
            .trim_start_matches(['p', 'P'])
            .trim_start_matches('.')
            .trim();
        let (a, b) = match part.split_once(['-', '–']) {
            Some((a, b)) => (
                a.trim().parse::<usize>(),
                b.trim().trim_start_matches(['p', 'P']).parse::<usize>(),
            ),
            None => (part.parse::<usize>(), part.parse::<usize>()),
        };
        if let (Ok(a), Ok(b)) = (a, b) {
            for p in a.min(b).max(1)..=a.max(b).min(count) {
                if !out.contains(&(p - 1)) {
                    out.push(p - 1);
                }
            }
        }
    }
    out.truncate(60);
    out
}

fn count_files(dir: &std::path::Path) -> usize {
    fs::read_dir(dir)
        .map(|r| {
            r.filter_map(|e| e.ok())
                .filter(|e| e.path().is_file() && !e.file_name().to_string_lossy().starts_with('.'))
                .count()
        })
        .unwrap_or(0)
}

impl Vault {
    /// The text of a note, topic or PDF, for the assistant.
    pub fn look(&self, path: &str) -> Result<String> {
        self.look_with(path, None, LOOK_CHARS)
    }

    /// Like [`Vault::look`], returning up to `max` characters, and for a
    /// PDF only `pages` ("12", "40-48" or "3, 7-9") when given. A PDF too
    /// long to show whole starts with an outline: each page's first line.
    pub fn look_with(&self, path: &str, pages: Option<&str>, max: usize) -> Result<String> {
        let path = path.trim().trim_matches('/');
        let abs = self.abs(path)?;
        let text = if abs.is_dir() {
            self.look_topic(path)?
        } else if abs.is_file() {
            let topic = paths::parent(path);
            // A topic's own note shows the whole topic.
            if !topic.is_empty() && Vault::topic_note(topic) == path {
                self.look_topic(topic)?
            } else {
                match extension(path).as_str() {
                    "md" => self.look_note(path)?,
                    "pdf" => self.look_pdf(path, pages, max),
                    _ => match fs::read(&abs).ok().and_then(|b| String::from_utf8(b).ok()) {
                        Some(text) if !text.contains('\0') => {
                            format!("The file {path}:\n{}", text.trim())
                        }
                        _ => format!("The file {path}. Its contents can't be read as text."),
                    },
                }
            }
        } else {
            return Err(Error::NotFound(path.to_string()));
        };
        Ok(cut(text, max))
    }

    fn links_in(&self, text: &str, from: &str) -> String {
        let mut found = Vec::new();
        wikilinks(text, &mut found);
        found.dedup();
        found
            .iter()
            .take(40)
            .map(|l| {
                let to = self
                    .resolve_link(l, from)
                    .unwrap_or_else(|| "nothing (no such note or topic)".into());
                format!("- [[{l}]] goes to {to}")
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn look_note(&self, path: &str) -> Result<String> {
        let text = fs::read_to_string(self.abs(path)?).at(path)?;
        let mut out = format!("The note {path}:\n{}", text.trim());
        let links = self.links_in(&text, path);
        if !links.is_empty() {
            out.push_str(&format!("\n\nLinks in it:\n{links}"));
        }
        Ok(out)
    }

    fn look_pdf(&self, path: &str, wanted: Option<&str>, max: usize) -> String {
        match self.pdf_text(path) {
            Some(pages) if pages.iter().any(|p| !p.trim().is_empty()) => {
                let n = pages.len();
                let page = |i: usize| format!("--- Page {} ---\n{}", i + 1, pages[i].trim());
                if let Some(w) = wanted.map(str::trim).filter(|w| !w.is_empty()) {
                    let picked = page_list(w, n);
                    if picked.is_empty() {
                        return format!("The PDF {path} has {n} pages; \"{w}\" names none of them.");
                    }
                    let body: Vec<String> = picked.into_iter().map(page).collect();
                    return format!("The PDF {path} ({n} pages), pages {w}:\n{}", body.join("\n"));
                }
                let all: Vec<String> = (0..n).filter(|&i| !pages[i].trim().is_empty()).map(page).collect();
                let whole = format!("The PDF {path} ({n} pages):\n{}", all.join("\n"));
                if whole.len() <= max {
                    return whole;
                }
                // Too long to show whole: an outline, then the start.
                let mut out = format!(
                    "The PDF {path} has {n} pages, too many to show at once. Ask for pages to read them (like \"40-48\"). Each page's first line:\n"
                );
                for (i, p) in pages.iter().enumerate() {
                    let first: String = p.lines().map(str::trim).find(|l| l.len() > 2).unwrap_or("").chars().take(70).collect();
                    if !first.is_empty() {
                        out.push_str(&format!("p{}: {first}\n", i + 1));
                    }
                }
                if out.len() < max / 2 {
                    out.push_str("\nThe first pages:\n");
                    for i in 0..n {
                        if out.len() > max {
                            break;
                        }
                        out.push_str(&page(i));
                        out.push('\n');
                    }
                }
                out
            }
            _ => format!(
                "The PDF {path}. StudyAid hasn't read its text yet (it does when the PDF is first opened), or it's a scan without text."
            ),
        }
    }

    /// The topic's material for teaching from: notes, PDFs and other
    /// files in it and its subtopics, without cards, questions, exams,
    /// lessons or attachments.
    pub fn material(&self, topic: &str) -> Vec<Material> {
        let mut out = Vec::new();
        let mut stack = vec![topic.trim_matches('/').to_string()];
        while let Some(dir) = stack.pop() {
            let Ok(abs) = self.abs(&dir) else { continue };
            let Ok(entries) = fs::read_dir(&abs) else {
                continue;
            };
            let mut entries: Vec<_> = entries.flatten().collect();
            entries.sort_by_key(|e| e.file_name());
            for e in entries {
                let name = e.file_name().to_string_lossy().into_owned();
                if name.starts_with('.') {
                    continue;
                }
                let rel = paths::join(&dir, &name);
                if e.path().is_dir() {
                    if ![
                        CARDS_DIR,
                        QUESTIONS_DIR,
                        ATTACHMENTS_DIR,
                        EXAMS_DIR,
                        crate::vault::LESSONS_DIR,
                    ]
                    .contains(&name.as_str())
                    {
                        stack.push(rel);
                    }
                    continue;
                }
                let ext = extension(&name);
                let kind = match ext.as_str() {
                    "md" => "note",
                    "pdf" => "pdf",
                    "txt" => "text",
                    _ => continue,
                };
                // A topic's own note is its overview, which the tutor reads anyway.
                let pages = if kind == "pdf" {
                    self.pdf_text(&rel).map(|p| p.len())
                } else {
                    None
                };
                out.push(Material {
                    overview: Vault::topic_note(&dir) == rel,
                    path: rel,
                    kind: kind.into(),
                    pages,
                    range: None,
                    group: None,
                });
            }
        }
        self.linked_ranges(topic, &mut out);
        out
    }

    /// What a lesson can be taught from, for the learner to pick: the
    /// topic's [`Vault::material`], then the PDFs kept with its (and its
    /// subtopics') exams and worksheets, each PDF with its kind.
    pub fn teach_choices(&self, topic: &str) -> Vec<Material> {
        let topic = topic.trim_matches('/');
        let mut out = self.material(topic);
        let mut topics = vec![topic.to_string()];
        let mut i = 0;
        while i < topics.len() {
            let t = topics[i].clone();
            i += 1;
            for pdf in self.exam_pdfs(&t) {
                if !out.iter().any(|m| m.path == pdf) {
                    out.push(Material {
                        pages: self.pdf_text(&pdf).map(|p| p.len()),
                        path: pdf,
                        kind: "pdf".into(),
                        overview: false,
                        range: None,
                        group: None,
                    });
                }
            }
            let Ok(entries) = self.abs(&t).and_then(|a| fs::read_dir(&a).at(&a)) else {
                continue;
            };
            let mut subs: Vec<String> = entries
                .flatten()
                .filter(|e| e.path().is_dir())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| {
                    !n.starts_with('.')
                        && ![CARDS_DIR, QUESTIONS_DIR, ATTACHMENTS_DIR, EXAMS_DIR, crate::vault::LESSONS_DIR]
                            .contains(&n.as_str())
                })
                .collect();
            subs.sort();
            topics.extend(subs.into_iter().map(|n| paths::join(&t, &n)));
        }
        let filed = self.filed_kinds();
        for m in &mut out {
            if m.kind == "pdf" {
                m.group = Some(self.file_kind(&m.path, &filed));
            }
        }
        out
    }

    /// Page ranges of PDFs that the topic's own note links to, such as
    /// `[[Textbook.pdf#page=40-48]]`. A PDF kept elsewhere in the library is
    /// added; one already in the topic gets the range.
    fn linked_ranges(&self, topic: &str, out: &mut Vec<Material>) {
        let note = Vault::topic_note(topic.trim_matches('/'));
        let Ok(text) = self.abs(&note).and_then(|a| fs::read_to_string(&a).at(&a)) else {
            return;
        };
        let mut found = Vec::new();
        wikilinks(&text, &mut found);
        for link in found {
            let (file, Some(range)) = split_pages(&link) else {
                continue;
            };
            if extension(file) != "pdf" {
                continue;
            }
            let Some(path) = self.resolve_link(file, &note) else {
                continue;
            };
            match out.iter_mut().find(|m| m.path == path) {
                Some(m) => {
                    m.range = Some(match m.range.take() {
                        Some(r) if !r.split(", ").any(|x| x == range) => format!("{r}, {range}"),
                        Some(r) => r,
                        None => range,
                    })
                }
                None => {
                    let pages = self.pdf_text(&path).map(|p| p.len());
                    out.insert(
                        0,
                        Material {
                            path,
                            kind: "pdf".into(),
                            pages,
                            overview: false,
                            range: Some(range),
                            group: None,
                        },
                    );
                }
            }
        }
        // Linked pages first: they're where the topic is.
        out.sort_by_key(|m| m.range.is_none());
    }

    fn look_topic(&self, topic: &str) -> Result<String> {
        let mut out = format!("The topic {topic}");
        let note = Vault::topic_note(topic);
        match fs::read_to_string(self.abs(&note)?) {
            Ok(text) if !text.trim().is_empty() => {
                out.push_str(&format!(
                    "\n\nIts own note ({note}), shown as the topic's overview page:\n{}",
                    text.trim()
                ));
                let links = self.links_in(&text, &note);
                if !links.is_empty() {
                    out.push_str(&format!("\n\nLinks in that note:\n{links}"));
                }
            }
            _ => out.push_str("\n\nIts own note is empty."),
        }
        let refs = |l: &[LinkRef]| {
            l.iter()
                .map(|r| {
                    r.topic
                        .clone()
                        .unwrap_or_else(|| format!("{} (no such topic)", r.text))
                })
                .collect::<Vec<_>>()
                .join("; ")
        };
        if let Ok(links) = self.topic_links(topic) {
            let mut lines = Vec::new();
            if !links.prerequisites.is_empty() {
                lines.push(format!("Needs first: {}", refs(&links.prerequisites)));
            }
            for i in &links.inherited {
                lines.push(format!(
                    "Needs first (because {} does): {}",
                    i.from, i.topic
                ));
            }
            if !links.related.is_empty() {
                lines.push(format!("Related: {}", refs(&links.related)));
            }
            if !links.needed_by.is_empty() {
                lines.push(format!("Needed first by: {}", links.needed_by.join("; ")));
            }
            if !lines.is_empty() {
                out.push_str(&format!("\n\n{}", lines.join("\n")));
            }
        }
        let dir = self.abs(topic)?;
        let mut inside = Vec::new();
        let mut entries: Vec<_> = fs::read_dir(&dir)
            .at(&dir)?
            .filter_map(|e| e.ok())
            .collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let rel = paths::join(topic, &name);
            if e.path().is_dir() {
                match name.as_str() {
                    CARDS_DIR => inside.push(format!("- {} flashcards", count_files(&e.path()))),
                    QUESTIONS_DIR => {
                        inside.push(format!("- {} practice questions", count_files(&e.path())))
                    }
                    EXAMS_DIR => {
                        let sets = fs::read_dir(e.path())
                            .map(|r| {
                                r.filter_map(|x| x.ok())
                                    .filter(|x| x.path().is_dir())
                                    .count()
                            })
                            .unwrap_or(0);
                        inside.push(format!("- {sets} exam sets (in {rel})"));
                    }
                    ATTACHMENTS_DIR => {}
                    _ => inside.push(format!("- the topic {rel}")),
                }
            } else if rel != note {
                let kind = match extension(&name).as_str() {
                    "md" => "the note",
                    "pdf" => "the PDF",
                    _ => "the file",
                };
                inside.push(format!("- {kind} {rel}"));
            }
        }
        if inside.is_empty() {
            out.push_str("\n\nNothing else is inside it yet.");
        } else {
            out.push_str(&format!("\n\nInside it:\n{}", inside.join("\n")));
        }
        // Its own cards and questions, so the assistant can see what's there.
        let one_line = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
        let short = |s: String| {
            if s.chars().count() > 160 {
                format!("{}…", s.chars().take(160).collect::<String>())
            } else {
                s
            }
        };
        if let Ok(cards) = self.list_cards(topic, false) {
            if !cards.is_empty() {
                let lines: Vec<String> = cards
                    .iter()
                    .take(80)
                    .map(|c| {
                        format!(
                            "- {} → {}",
                            short(one_line(&c.front)),
                            short(one_line(&c.back))
                        )
                    })
                    .collect();
                out.push_str(&format!(
                    "\n\nIts flashcards (front → back):\n{}",
                    lines.join("\n")
                ));
            }
        }
        if let Ok(qs) = self.list_questions(topic, false) {
            if !qs.is_empty() {
                let lines: Vec<String> = qs
                    .iter()
                    .take(60)
                    .map(|q| format!("- {}", short(one_line(&q.prompt))))
                    .collect();
                out.push_str(&format!(
                    "\n\nIts practice questions:\n{}",
                    lines.join("\n")
                ));
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn looks_at_topics_notes_and_pdfs() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::create(dir.path()).unwrap();
        v.create_topic("", "Math").unwrap();
        v.create_topic("Math", "Calculus 1").unwrap();
        v.create_topic("Math", "Precalculus").unwrap();
        v.create_topic("Math/Calculus 1", "Exam 1").unwrap();
        v.write_note(
            "Math/Calculus 1/Calculus 1.md",
            "---\nprerequisites:\n- '[[Precalculus]]'\n---\nMAC2281, following Stewart.\n\nExam 1 covers [[Limits]].\n",
        )
        .unwrap();
        v.write_note(
            "Math/Calculus 1/Exam 1/Limits.md",
            "# Limits\n\nSee [[Calculus 1]].\n",
        )
        .unwrap();
        fs::write(dir.path().join("Math/Calculus 1/Worksheet.pdf"), b"%PDF").unwrap();
        fs::write(dir.path().join("Math/Calculus 1/List.txt"), "Chain rule\n").unwrap();
        v.save_card(
            &crate::cards::CardInput {
                path: None,
                topic: "Math/Calculus 1".into(),
                front: "$(c)'$".into(),
                back: "0".into(),
                source: None,
            },
            chrono::NaiveDate::from_ymd_opt(2026, 12, 1).unwrap(),
        )
        .unwrap();

        let t = v.look("Math/Calculus 1").unwrap();
        assert!(t.contains("MAC2281, following Stewart."), "{t}");
        assert!(t.contains("Needs first: Math/Precalculus"), "{t}");
        assert!(t.contains("- the topic Math/Calculus 1/Exam 1"), "{t}");
        assert!(t.contains("- the PDF Math/Calculus 1/Worksheet.pdf"), "{t}");
        assert!(
            t.contains("Its flashcards (front → back):\n- $(c)'$ → 0"),
            "{t}"
        );
        assert!(v
            .look("Math/Calculus 1/List.txt")
            .unwrap()
            .contains("Chain rule"));
        assert!(
            t.contains("[[Limits]] goes to Math/Calculus 1/Exam 1/Limits.md"),
            "{t}"
        );
        // The topic's own note shows the whole topic too.
        assert_eq!(v.look("Math/Calculus 1/Calculus 1.md").unwrap(), t);
        assert!(v
            .look("Math/Precalculus")
            .unwrap()
            .contains("Needed first by: Math/Calculus 1"));

        let n = v.look("Math/Calculus 1/Exam 1/Limits.md").unwrap();
        assert!(
            n.starts_with("The note Math/Calculus 1/Exam 1/Limits.md:\n# Limits"),
            "{n}"
        );
        assert!(n.contains("goes to Math/Calculus 1"), "{n}");

        assert!(v
            .look("Math/Calculus 1/Worksheet.pdf")
            .unwrap()
            .contains("hasn't read its text"));
        v.save_pdf_text(
            "Math/Calculus 1/Worksheet.pdf",
            vec!["Find the limit.".into()],
        )
        .unwrap();
        assert!(v
            .look("Math/Calculus 1/Worksheet.pdf")
            .unwrap()
            .contains("--- Page 1 ---\nFind the limit."));
        assert!(v.look("Math/Nope").is_err());

        // A textbook: an outline first, then any pages asked for.
        fs::write(dir.path().join("Math/Calculus 1/Stewart.pdf"), b"%PDF-book").unwrap();
        let book: Vec<String> = (1..=300)
            .map(|i| {
                format!(
                    "Chapter page {i}\n{}",
                    "Words about derivatives. ".repeat(40)
                )
            })
            .collect();
        v.save_pdf_text("Math/Calculus 1/Stewart.pdf", book)
            .unwrap();
        let outline = v.look("Math/Calculus 1/Stewart.pdf").unwrap();
        assert!(outline.contains("has 300 pages"), "{outline}");
        assert!(outline.contains("p120: Chapter page 120"));
        let some = v
            .look_with("Math/Calculus 1/Stewart.pdf", Some("120-122"), 30_000)
            .unwrap();
        assert!(some.contains("--- Page 121 ---"));
        assert!(!some.contains("--- Page 123 ---"));
        assert!(v
            .look_with("Math/Calculus 1/Stewart.pdf", Some("900"), 30_000)
            .unwrap()
            .contains("names none"));

        let m = v.material("Math/Calculus 1");
        let names: Vec<&str> = m.iter().map(|x| x.path.as_str()).collect();
        assert!(names.contains(&"Math/Calculus 1/Stewart.pdf"));
        assert!(names.contains(&"Math/Calculus 1/Exam 1/Limits.md"));
        assert!(m
            .iter()
            .any(|x| x.overview && x.path.ends_with("Calculus 1.md")));
        assert_eq!(
            m.iter()
                .find(|x| x.path.ends_with("Stewart.pdf"))
                .unwrap()
                .pages,
            Some(300)
        );
        assert!(!names.iter().any(|n| n.contains("/Cards/")));
    }

    #[test]
    fn page_lists() {
        assert_eq!(page_list("3", 10), vec![2]);
        assert_eq!(page_list("p4-6, 2", 10), vec![3, 4, 5, 1]);
        assert_eq!(page_list("8-20", 10), vec![7, 8, 9]);
        assert!(page_list("x", 10).is_empty());
    }

    #[test]
    fn page_links_split() {
        assert_eq!(
            split_pages("Book.pdf#page=40-48|Book"),
            ("Book.pdf", Some("40-48".into()))
        );
        assert_eq!(
            split_pages("Book.pdf#pages=40 – 48, 60"),
            ("Book.pdf", Some("40-48, 60".into()))
        );
        assert_eq!(split_pages("Book.pdf#Intro"), ("Book.pdf", None));
        assert_eq!(split_pages("Book.pdf"), ("Book.pdf", None));
    }
}
