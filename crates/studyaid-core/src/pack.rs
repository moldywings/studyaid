//! Shared topics ("study packs"): a topic with everything inside it, in one
//! `.studypack` file (a zip) that someone else can add to their library.
//!
//! A pack holds the raw material only: notes, PDFs and other files, links,
//! flashcards (as new cards), practice questions, uploaded exams and their
//! answer keys, prerequisites and key ideas. Nothing about how the person
//! who shared it did goes in: graded papers, imported study chats, review
//! schedules, answers, scores and weak areas stay behind.
//!
//! Inside the zip, `pack.json` describes the pack and `files/` holds the
//! topic's folder, with the topic itself as the top folder.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{Read, Write};
use std::path::Path;

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::error::IoContext;
use crate::exams::EXAMS_DIR;
use crate::frontmatter::Document;
use crate::vault::{
    extension, write_atomic, Vault, ATTACHMENTS_DIR, CARDS_DIR, LESSONS_DIR, QUESTIONS_DIR,
};
use crate::{paths, Error, Result};

/// The file extension of a shared topic.
pub const PACK_EXT: &str = "studypack";
const MANIFEST: &str = "pack.json";
const FILES: &str = "files/";
const FORMAT: u32 = 1;
/// The most a pack may unpack to, so a broken or hostile file can't fill the disk.
const MAX_UNPACKED: u64 = 4 * 1024 * 1024 * 1024;

/// A card's review history, which stays with the person who shared it.
const SCHEDULE_KEYS: [&str; 6] = ["due", "interval", "ease", "reps", "lapses", "last_reviewed"];

/// What a pack holds, shown before it's added.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackCounts {
    pub topics: usize,
    pub notes: usize,
    pub files: usize,
    pub cards: usize,
    pub questions: usize,
    pub exams: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackInfo {
    pub format: u32,
    /// The shared topic's name.
    pub name: String,
    pub exported: NaiveDate,
    pub counts: PackCounts,
    /// Topic order inside the pack, keyed by folder relative to the topic
    /// ("" is the topic itself).
    #[serde(default)]
    pub order: BTreeMap<String, Vec<String>>,
}

/// What exporting left out, so the app can say so.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub info: PackInfo,
    pub graded_left_out: usize,
    pub chats_left_out: usize,
    /// Pictures and files embedded from outside the topic, added to its Attachments.
    pub embeds_added: usize,
    pub bytes: u64,
}

impl Default for PackInfo {
    fn default() -> Self {
        PackInfo {
            format: FORMAT,
            name: String::new(),
            exported: NaiveDate::default(),
            counts: PackCounts::default(),
            order: BTreeMap::new(),
        }
    }
}

fn is_hidden(name: &str) -> bool {
    name.starts_with('.')
}

/// Whether `rel` (relative to the vault) is an exam folder holding graded work.
fn graded_exam(v: &Vault, rel: &str) -> bool {
    if !rel.split('/').any(|s| s == EXAMS_DIR) {
        return false;
    }
    let note = paths::join(rel, &format!("{}.md", paths::file_name(rel)));
    v.read_text(&note)
        .ok()
        .and_then(|t| Document::parse(&t).ok())
        .and_then(|d| d.get_str("graded"))
        .is_some_and(|g| g.trim() == "true")
}

/// Whether a note is a study chat imported from another AI.
fn imported_chat(text: &str) -> bool {
    Document::parse(text)
        .is_ok_and(|d| d.props.contains_key("chat") && d.props.contains_key("imported"))
}

/// A card or question file as shared: its own id and review history removed.
fn fresh_item(text: &str) -> String {
    match Document::parse(text) {
        Ok(mut d) => {
            d.remove("id");
            for k in SCHEDULE_KEYS {
                d.remove(k);
            }
            d.to_markdown()
        }
        Err(_) => text.to_string(),
    }
}

/// The targets of `![[embeds]]` in some text.
fn embeds(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(i) = rest.find("![[") {
        let after = &rest[i + 3..];
        let Some(j) = after.find("]]") else { break };
        let inner = after[..j].trim();
        if !inner.is_empty() && !inner.contains('\n') {
            out.push(inner.to_string());
        }
        rest = &after[j + 2..];
    }
    out
}

fn in_items_dir(rel: &str, dir: &str) -> bool {
    paths::file_name(paths::parent(rel)) == dir
}

impl Vault {
    /// Writes the topic at `topic`, with everything in it, to a `.studypack`
    /// file at `dest`.
    pub fn export_pack(&self, topic: &str, dest: &Path, today: NaiveDate) -> Result<ExportResult> {
        let topic = topic.trim().trim_matches('/');
        let root = self.abs(topic)?;
        if topic.is_empty() || !root.is_dir() {
            return Err(Error::NotFound(topic.to_string()));
        }
        let name = paths::file_name(topic).to_string();
        let mut out = ExportResult::default();
        let mut info = PackInfo {
            name: name.clone(),
            exported: today,
            ..PackInfo::default()
        };
        // Relative to the vault → bytes to write.
        let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
        let mut embedded: BTreeSet<String> = BTreeSet::new();

        let mut stack = vec![topic.to_string()];
        while let Some(dir) = stack.pop() {
            if dir != topic && graded_exam(self, &dir) {
                out.graded_left_out += 1;
                continue;
            }
            let abs = self.abs(&dir)?;
            let mut children: Vec<_> = fs::read_dir(&abs)
                .at(&abs)?
                .filter_map(|e| e.ok())
                .collect();
            children.sort_by_key(|e| e.file_name());
            let parent_is_exams = paths::file_name(paths::parent(&dir)) == EXAMS_DIR;
            for e in children {
                let fname = e.file_name().to_string_lossy().to_string();
                if is_hidden(&fname) {
                    continue;
                }
                let rel = paths::join(&dir, &fname);
                let path = e.path();
                if path.is_dir() {
                    if fname == LESSONS_DIR {
                        // Lessons and the learner profile are personal.
                        continue;
                    }
                    if parent_is_exams
                        && (fname == crate::worksheets::WORKSHEETS_DIR
                            || fname == crate::projects::PROJECTS_DIR)
                    {
                        // So are worksheets and projects, and the work done on them.
                        continue;
                    }
                    let special = [CARDS_DIR, QUESTIONS_DIR, ATTACHMENTS_DIR, EXAMS_DIR]
                        .contains(&fname.as_str());
                    if !special && !dir.split('/').any(|s| s == EXAMS_DIR) {
                        info.counts.topics += 1;
                    }
                    if parent_is_exams && !graded_exam(self, &rel) {
                        info.counts.exams += 1;
                    }
                    stack.push(rel);
                    continue;
                }
                let bytes = fs::read(&path).at(&path)?;
                let data = if extension(&fname) == "md" {
                    let text = String::from_utf8_lossy(&bytes).to_string();
                    if in_items_dir(&rel, CARDS_DIR) {
                        info.counts.cards += 1;
                        fresh_item(&text).into_bytes()
                    } else if in_items_dir(&rel, QUESTIONS_DIR) {
                        info.counts.questions += 1;
                        fresh_item(&text).into_bytes()
                    } else if imported_chat(&text) {
                        out.chats_left_out += 1;
                        continue;
                    } else {
                        info.counts.notes += 1;
                        for target in embeds(&text) {
                            if let Some(found) = self.resolve_link(&target, &rel) {
                                let inside = found.starts_with(&format!("{topic}/"));
                                if !inside && extension(&found) != "md" {
                                    embedded.insert(found);
                                }
                            }
                        }
                        bytes
                    }
                } else {
                    info.counts.files += 1;
                    bytes
                };
                entries.push((rel, data));
            }
        }

        // Pictures and files embedded from outside go in the topic's
        // attachments, where links by name still find them.
        let taken: BTreeSet<String> = entries.iter().map(|(r, _)| r.to_lowercase()).collect();
        for found in embedded {
            let rel = paths::join(
                &paths::join(topic, ATTACHMENTS_DIR),
                paths::file_name(&found),
            );
            if taken.contains(&rel.to_lowercase()) {
                continue;
            }
            let abs = self.abs(&found)?;
            if let Ok(bytes) = fs::read(&abs) {
                entries.push((rel, bytes));
                info.counts.files += 1;
                out.embeds_added += 1;
            }
        }

        // The sidebar order of the topics inside.
        for (folder, names) in self.load_order() {
            if folder == topic || folder.starts_with(&format!("{topic}/")) {
                let key = folder[topic.len()..].trim_start_matches('/').to_string();
                info.order.insert(key, names);
            }
        }

        // Write it.
        let tmp = dest.with_extension(format!("{PACK_EXT}.part"));
        {
            let file = fs::File::create(&tmp).at(&tmp)?;
            let mut zip = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated)
                .large_file(true);
            let zerr = |e: zip::result::ZipError| Error::Io {
                path: tmp.clone(),
                source: std::io::Error::other(e),
            };
            zip.start_file(MANIFEST, opts).map_err(zerr)?;
            let manifest = serde_json::to_vec_pretty(&info).unwrap_or_default();
            zip.write_all(&manifest).at(&tmp)?;
            for (rel, data) in &entries {
                let inner = format!("{FILES}{name}{}", &rel[topic.len()..]);
                zip.start_file(inner, opts).map_err(zerr)?;
                zip.write_all(data).at(&tmp)?;
            }
            zip.finish().map_err(zerr)?;
        }
        fs::rename(&tmp, dest).at(dest)?;
        out.bytes = fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
        out.info = info;
        Ok(out)
    }

    /// What a pack holds, without adding it.
    pub fn read_pack(file: &Path) -> Result<PackInfo> {
        let mut zip = open_zip(file)?;
        read_manifest(&mut zip, file)
    }

    /// Adds the topic in a pack to the library inside `parent` ("" makes it a
    /// subject). A topic of the same name there already gets a number. Returns
    /// the new topic's path.
    pub fn install_pack(&self, file: &Path, parent: &str) -> Result<String> {
        let parent = parent.trim().trim_matches('/');
        if !parent.is_empty() && !self.abs(parent)?.is_dir() {
            return Err(Error::NotFound(parent.to_string()));
        }
        let mut zip = open_zip(file)?;
        let info = read_manifest(&mut zip, file)?;
        let name = paths::validate_name(&info.name)?;
        // A free name: "Name", then "Name 2", "Name 3"…
        let mut target = paths::join(parent, &name);
        let mut n = 2;
        while self.abs(&target)?.exists() {
            target = paths::join(parent, &format!("{name} {n}"));
            n += 1;
        }
        let new_name = paths::file_name(&target).to_string();
        let own_note = format!("{name}.md");

        // Check every entry before writing anything.
        let prefix = format!("{FILES}{name}/");
        let mut total = 0u64;
        let mut plan: Vec<(usize, String)> = Vec::new();
        for i in 0..zip.len() {
            let entry = zip.by_index(i).map_err(|e| bad_pack(file, e))?;
            let raw = entry.name().map_err(|e| bad_pack(file, e))?.to_string();
            if entry.is_dir() || raw == MANIFEST {
                continue;
            }
            let inner = raw.replace('\\', "/");
            let Some(rest) = inner.strip_prefix(&prefix) else {
                return Err(Error::Refused(format!(
                    "The shared topic has a file outside its folder ({inner})."
                )));
            };
            let safe = entry.enclosed_name().is_some()
                && !rest.is_empty()
                && rest
                    .split('/')
                    .all(|s| !s.is_empty() && s != "." && s != ".." && !is_hidden(s));
            if !safe {
                return Err(Error::Refused(format!(
                    "The shared topic has a file with an unsafe name ({inner})."
                )));
            }
            total = total.saturating_add(entry.size());
            if total > MAX_UNPACKED {
                return Err(Error::Refused(
                    "The shared topic is too big to add (over 4 GB unpacked).".into(),
                ));
            }
            // The topic's own note follows the topic's new name.
            let rest = if rest == own_note && new_name != name {
                format!("{new_name}.md")
            } else {
                rest.to_string()
            };
            plan.push((i, paths::join(&target, &rest)));
        }

        let dest_root = self.abs(&target)?;
        fs::create_dir_all(&dest_root).at(&dest_root)?;
        let result = (|| -> Result<()> {
            for (i, rel) in &plan {
                let mut entry = zip.by_index(*i).map_err(|e| bad_pack(file, e))?;
                let mut data = Vec::with_capacity(entry.size().min(64 << 20) as usize);
                entry.read_to_end(&mut data).at(file)?;
                // Cards and questions get ids of their own here.
                if (in_items_dir(rel, CARDS_DIR) || in_items_dir(rel, QUESTIONS_DIR))
                    && extension(rel) == "md"
                {
                    let text = String::from_utf8_lossy(&data).to_string();
                    if let Ok(mut d) = Document::parse(&text) {
                        d.set("id", uuid::Uuid::new_v4().to_string());
                        data = d.to_markdown().into_bytes();
                    }
                }
                let abs = self.abs(rel)?;
                if let Some(dir) = abs.parent() {
                    fs::create_dir_all(dir).at(dir)?;
                }
                write_atomic(&abs, &data)?;
            }
            Ok(())
        })();
        if let Err(e) = result {
            let _ = fs::remove_dir_all(&dest_root);
            return Err(e);
        }
        for (key, names) in &info.order {
            let _ = self.set_order(&paths::join(&target, key), names);
        }
        Ok(target)
    }
}

fn bad_pack(file: &Path, e: impl std::fmt::Display) -> Error {
    Error::Refused(format!(
        "{} isn't a StudyAid shared topic, or it's damaged ({e}).",
        file.file_name()
            .map(|n| n.to_string_lossy())
            .unwrap_or_default()
    ))
}

fn open_zip(file: &Path) -> Result<zip::ZipArchive<fs::File>> {
    let f = fs::File::open(file).at(file)?;
    zip::ZipArchive::new(f).map_err(|e| bad_pack(file, e))
}

fn read_manifest(zip: &mut zip::ZipArchive<fs::File>, file: &Path) -> Result<PackInfo> {
    let mut text = String::new();
    zip.by_name(MANIFEST)
        .map_err(|e| bad_pack(file, e))?
        .take(1 << 20)
        .read_to_string(&mut text)
        .at(file)?;
    let info: PackInfo = serde_json::from_str(&text).map_err(|e| bad_pack(file, e))?;
    if info.format > FORMAT {
        return Err(Error::Refused(
            "This shared topic was made by a newer version of StudyAid. Update StudyAid to add it."
                .into(),
        ));
    }
    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cards::CardInput;

    fn day() -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, 12, 1).unwrap()
    }

    #[test]
    fn shares_a_topic_without_personal_data() {
        let a = tempfile::tempdir().unwrap();
        let v = Vault::create(a.path()).unwrap();
        v.create_topic("", "Math").unwrap();
        v.create_topic("Math", "Calculus").unwrap();
        v.create_topic("Math/Calculus", "Limits").unwrap();
        v.create_topic("Math/Calculus", "Derivatives").unwrap();
        v.set_order(
            "Math/Calculus",
            &["Limits".to_string(), "Derivatives".to_string()],
        )
        .unwrap();
        v.write_note(
            "Math/Calculus/Calculus.md",
            "# Calculus\n\nSee [[Limits]] and ![[graph.png]].\n",
        )
        .unwrap();
        fs::write(a.path().join("Math/graph.png"), b"PNG").unwrap();
        fs::write(a.path().join("Math/Calculus/Limits/Sheet.pdf"), b"%PDF").unwrap();
        let card = v
            .save_card(
                &CardInput {
                    path: None,
                    topic: "Math/Calculus/Derivatives".into(),
                    front: "$(c)'$".into(),
                    back: "0".into(),
                    source: None,
                },
                day(),
            )
            .unwrap();
        // Reviewed: it has a schedule now.
        let text = v.read_text(&card.path).unwrap();
        let reviewed = text.replace("reps: 0", "reps: 4");
        v.write_note(&card.path, &reviewed).unwrap();
        v.write_note(
            "Math/Calculus/Limits/Chat.md",
            "---\nchat: ChatGPT\nimported: 2026-12-01\n---\n# Chat\n",
        )
        .unwrap();
        let exam = v
            .create_exam(
                "Math/Calculus",
                "Exam 1",
                crate::exams::ExamGroup::Mine,
                day(),
            )
            .unwrap();
        let graded = v
            .create_exam(
                "Math/Calculus",
                "HW graded",
                crate::exams::ExamGroup::Mine,
                day(),
            )
            .unwrap();
        v.set_exam_graded(&graded.path, true).unwrap();
        fs::write(a.path().join(&graded.path).join("paper.pdf"), b"%PDF").unwrap();
        fs::write(a.path().join(&exam.path).join("paper.pdf"), b"%PDF").unwrap();

        let file = a.path().join("Calculus.studypack");
        let r = v.export_pack("Math/Calculus", &file, day()).unwrap();
        assert_eq!(r.graded_left_out, 1);
        assert_eq!(r.chats_left_out, 1);
        assert_eq!(r.embeds_added, 1);
        assert_eq!(r.info.counts.cards, 1);
        assert_eq!(r.info.counts.exams, 1);
        assert_eq!(r.info.counts.topics, 2);
        assert_eq!(Vault::read_pack(&file).unwrap().name, "Calculus");

        // Someone else adds it.
        let b = tempfile::tempdir().unwrap();
        let w = Vault::create(b.path()).unwrap();
        w.create_topic("", "School").unwrap();
        let at = w.install_pack(&file, "School").unwrap();
        assert_eq!(at, "School/Calculus");
        assert!(w
            .read_text("School/Calculus/Calculus.md")
            .unwrap()
            .contains("See [[Limits]]"));
        assert!(b
            .path()
            .join("School/Calculus/Attachments/graph.png")
            .is_file());
        assert!(b.path().join("School/Calculus/Limits/Sheet.pdf").is_file());
        assert!(!b.path().join("School/Calculus/Limits/Chat.md").exists());
        let exams_dir = b.path().join("School/Calculus/Exams/My exams");
        assert!(exams_dir.join("Exam 1/paper.pdf").is_file());
        assert!(!exams_dir.join("HW graded").exists());
        let cards = w.list_cards("School/Calculus/Derivatives", false).unwrap();
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].schedule.reps, 0);
        assert_ne!(cards[0].id, card.id);
        let tree = w.tree().unwrap();
        let calc = &tree[0]
            .children
            .iter()
            .find(|n| n.name == "Calculus")
            .unwrap()
            .children;
        let topics: Vec<_> = calc
            .iter()
            .filter(|n| n.kind == crate::vault::NodeKind::Topic)
            .map(|n| n.name.as_str())
            .collect();
        assert_eq!(&topics[..2], &["Limits", "Derivatives"]);

        // Again: it gets a number, and its own note follows.
        let again = w.install_pack(&file, "School").unwrap();
        assert_eq!(again, "School/Calculus 2");
        assert!(b.path().join("School/Calculus 2/Calculus 2.md").is_file());

        // Not a pack.
        let junk = a.path().join("junk.studypack");
        fs::write(&junk, b"nope").unwrap();
        assert!(Vault::read_pack(&junk).is_err());
    }
}
