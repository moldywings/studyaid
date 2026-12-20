//! The vault: a folder of plain files that holds the whole library.
//!
//! ```text
//! My Vault/
//!   .studyaid/              app data (trash, review log); safe to ignore
//!   Biology/                a subject (top-level folder)
//!     Biology.md            the subject's own note (optional "folder note")
//!     Cell Biology/         a topic; topics nest without limit
//!       Cell Biology.md
//!       Lecture 3.pdf       imported documents sit next to the notes
//!       Cards/              flashcards, one readable file per card
//! ```

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::error::IoContext;
use crate::paths::{self, resolve};
use crate::{Error, Result};

/// The folder StudyAid keeps its own data in, inside the vault.
pub const APP_DIR: &str = ".studyaid";
/// Folder names inside a topic that hold items rather than subtopics.
pub const CARDS_DIR: &str = "Cards";
pub const QUESTIONS_DIR: &str = "Questions";
/// Pictures taken out of imported slides and documents.
pub const ATTACHMENTS_DIR: &str = "Attachments";
/// The tutor's lessons and learner profile (personal, never shared).
pub const LESSONS_DIR: &str = "Lessons";
const RESERVED_DIRS: &[&str] = &[CARDS_DIR, QUESTIONS_DIR, ATTACHMENTS_DIR, LESSONS_DIR];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeKind {
    Topic,
    Note,
    Pdf,
    Image,
    Other,
}

impl NodeKind {
    pub fn of_file(name: &str) -> NodeKind {
        match extension(name).as_str() {
            "md" => NodeKind::Note,
            "pdf" => NodeKind::Pdf,
            "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "svg" => NodeKind::Image,
            _ => NodeKind::Other,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeNode {
    pub name: String,
    /// Vault-relative path with forward slashes.
    pub path: String,
    pub kind: NodeKind,
    /// For topics: the topic's own note (`Topic/Topic.md`) when it exists.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// For topics: flashcards directly inside this topic.
    pub card_count: usize,
    pub children: Vec<TreeNode>,
    /// For PDFs: what kind of material it is (see [`crate::kinds`]), so the
    /// sidebar can show them in folders.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<crate::kinds::FileKind>,
    /// For topics: marked to show as a circle around what's inside it in
    /// the graph (see [`crate::circles`]).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub circle: bool,
}

#[derive(Debug, Clone)]
pub struct Vault {
    root: PathBuf,
}

impl Vault {
    /// Opens an existing folder as a vault, creating the app folder inside it.
    pub fn open(root: impl AsRef<Path>) -> Result<Vault> {
        let root = root.as_ref();
        let meta = fs::metadata(root).at(root)?;
        if !meta.is_dir() {
            return Err(Error::InvalidPath(root.display().to_string()));
        }
        let root = root.canonicalize().at(root)?;
        fs::create_dir_all(root.join(APP_DIR)).at(root.join(APP_DIR))?;
        Ok(Vault { root })
    }

    /// Creates the folder if needed, then opens it.
    pub fn create(root: impl AsRef<Path>) -> Result<Vault> {
        fs::create_dir_all(root.as_ref()).at(root.as_ref())?;
        Vault::open(root)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn name(&self) -> String {
        self.root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "Vault".into())
    }

    pub fn abs(&self, rel: &str) -> Result<PathBuf> {
        resolve(&self.root, rel)
    }

    pub fn rel(&self, abs: &Path) -> Option<String> {
        paths::relative(&self.root, abs)
    }

    pub fn app_dir(&self) -> PathBuf {
        self.root.join(APP_DIR)
    }

    // ---- Tree -----------------------------------------------------------

    /// The library tree: subjects, topics and the files in each.
    pub fn tree(&self) -> Result<Vec<TreeNode>> {
        let filed = self.filed_kinds();
        let circles = self.circle_topics();
        self.children_of(&self.root, &filed, &circles)
    }

    fn children_of(
        &self,
        dir: &Path,
        filed: &std::collections::BTreeMap<String, crate::kinds::FileKind>,
        circles: &std::collections::BTreeSet<String>,
    ) -> Result<Vec<TreeNode>> {
        let mut topics = Vec::new();
        let mut files = Vec::new();
        let dir_name = dir
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        for entry in fs::read_dir(dir).at(dir)? {
            let entry = entry.at(dir)?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            let path = entry.path();
            let Some(rel) = self.rel(&path) else { continue };
            let ft = entry.file_type().at(&path)?;
            if ft.is_dir() {
                if RESERVED_DIRS.contains(&name.as_str()) || crate::exams::is_exams_dir(&path) {
                    continue;
                }
                let note_name = format!("{name}.md");
                let note = path
                    .join(&note_name)
                    .is_file()
                    .then(|| paths::join(&rel, &note_name));
                topics.push(TreeNode {
                    circle: circles.contains(&rel),
                    name,
                    path: rel,
                    kind: NodeKind::Topic,
                    note,
                    card_count: count_cards(&path.join(CARDS_DIR)),
                    children: self.children_of(&path, filed, circles)?,
                    group: None,
                });
            } else if ft.is_file() {
                // The folder note is shown as the topic itself.
                if dir != self.root && name == format!("{dir_name}.md") {
                    continue;
                }
                let kind = NodeKind::of_file(&name);
                files.push(TreeNode {
                    circle: false,
                    group: (kind == NodeKind::Pdf).then(|| self.file_kind(&rel, filed)),
                    kind,
                    name,
                    path: rel,
                    note: None,
                    card_count: 0,
                    children: Vec::new(),
                });
            }
        }
        // The PDFs kept with the topic's exams and worksheets, which the
        // sidebar shows in the topic's Exams and Graded work folders.
        if dir != self.root {
            if let Some(rel) = self.rel(dir) {
                for pdf in self.exam_pdfs(&rel) {
                    files.push(TreeNode {
                        circle: false,
                        group: Some(self.file_kind(&pdf, filed)),
                        kind: NodeKind::Pdf,
                        name: paths::file_name(&pdf).to_string(),
                        path: pdf,
                        note: None,
                        card_count: 0,
                        children: Vec::new(),
                    });
                }
            }
        }
        topics.sort_by_key(|n| n.name.to_lowercase());
        files.sort_by_key(|n| n.name.to_lowercase());
        self.apply_order(&self.rel(dir).unwrap_or_default(), &mut topics);
        topics.extend(files);
        Ok(topics)
    }

    // ---- Files ----------------------------------------------------------

    pub fn read_text(&self, rel: &str) -> Result<String> {
        let p = self.abs(rel)?;
        fs::read_to_string(&p).at(&p)
    }

    pub fn read_bytes(&self, rel: &str) -> Result<Vec<u8>> {
        let p = self.abs(rel)?;
        fs::read(&p).at(&p)
    }

    /// Saves a Markdown note. Only `.md` files can be written this way.
    pub fn write_note(&self, rel: &str, content: &str) -> Result<()> {
        if extension(rel) != "md" {
            return Err(Error::InvalidPath(format!("{rel} is not a note")));
        }
        let p = self.abs(rel)?;
        if let Some(parent) = p.parent() {
            if !parent.is_dir() {
                return Err(Error::NotFound(paths::parent(rel).to_string()));
            }
        }
        self.snapshot_before_write(rel, content)?;
        write_atomic(&p, content.as_bytes())
    }

    pub fn exists(&self, rel: &str) -> bool {
        self.abs(rel).map(|p| p.exists()).unwrap_or(false)
    }

    // ---- Topics and notes -----------------------------------------------

    /// Creates a subject (when `parent` is "") or a topic inside `parent`,
    /// along with its folder note. Returns the new folder's path.
    pub fn create_topic(&self, parent: &str, name: &str) -> Result<String> {
        let name = paths::validate_name(name)?;
        if RESERVED_DIRS.iter().any(|r| r.eq_ignore_ascii_case(&name)) {
            return Err(Error::InvalidName(format!(
                "\"{name}\" is reserved for StudyAid's own items"
            )));
        }
        let parent_abs = self.abs(parent)?;
        if !parent_abs.is_dir() {
            return Err(Error::NotFound(parent.to_string()));
        }
        let rel = paths::join(parent, &name);
        let p = self.abs(&rel)?;
        if p.exists() {
            return Err(Error::AlreadyExists(rel));
        }
        fs::create_dir(&p).at(&p)?;
        let note = p.join(format!("{name}.md"));
        write_atomic(&note, format!("# {name}\n\n").as_bytes())?;
        Ok(rel)
    }

    /// Creates an empty note in a topic. Returns its path.
    pub fn create_note(&self, topic: &str, name: &str) -> Result<String> {
        let name = paths::validate_name(name.trim_end_matches(".md"))?;
        let dir = self.abs(topic)?;
        if !dir.is_dir() {
            return Err(Error::NotFound(topic.to_string()));
        }
        let rel = paths::join(topic, &format!("{name}.md"));
        let p = self.abs(&rel)?;
        if p.exists() {
            return Err(Error::AlreadyExists(rel));
        }
        write_atomic(&p, format!("# {name}\n\n").as_bytes())?;
        Ok(rel)
    }

    /// Renames a topic or file in place. A topic's folder note is renamed with
    /// it. Returns the new path.
    pub fn rename(&self, rel: &str, new_name: &str) -> Result<String> {
        if rel.trim_matches('/').is_empty() {
            return Err(Error::InvalidPath("the vault itself".into()));
        }
        let from = self.abs(rel)?;
        if !from.exists() {
            return Err(Error::NotFound(rel.to_string()));
        }
        let is_dir = from.is_dir();
        let mut new_name = paths::validate_name(new_name)?;
        if !is_dir {
            // Keep the extension unless the user typed one.
            let ext = extension(rel);
            if !ext.is_empty() && extension(&new_name) != ext {
                new_name = format!("{new_name}.{ext}");
            }
        }
        let old_name = from
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let new_rel = paths::join(paths::parent(rel), &new_name);
        if new_rel == rel {
            return Ok(new_rel);
        }
        let to = self.abs(&new_rel)?;
        // Allow a change of letter case only on the same item.
        if to.exists() && !old_name.eq_ignore_ascii_case(&new_name) {
            return Err(Error::AlreadyExists(new_rel));
        }
        fs::rename(&from, &to).at(&from)?;
        self.history_moved(rel, &new_rel)?;
        self.kinds_moved(rel.trim_matches('/'), &new_rel)?;
        if is_dir {
            let old_note = to.join(format!("{old_name}.md"));
            let new_note = to.join(format!("{new_name}.md"));
            if old_note.is_file() && !new_note.exists() {
                fs::rename(&old_note, &new_note).at(&old_note)?;
                self.history_moved(
                    &paths::join(&new_rel, &format!("{old_name}.md")),
                    &paths::join(&new_rel, &format!("{new_name}.md")),
                )?;
            }
            self.topic_moved(rel.trim_matches('/'), &new_rel)?;
        }
        Ok(new_rel)
    }

    /// Moves a topic or file into the vault's trash folder, keeping its
    /// place in the library so it can be put back.
    pub fn trash(&self, rel: &str) -> Result<String> {
        if rel.trim_matches('/').is_empty() {
            return Err(Error::InvalidPath("the vault itself".into()));
        }
        let from = self.abs(rel)?;
        if !from.exists() {
            return Err(Error::NotFound(rel.to_string()));
        }
        let dest = self.trash_slot(rel)?;
        fs::rename(&from, &dest).at(&from)?;
        Ok(self.rel(&dest).unwrap_or_default())
    }

    /// A free place in the trash for `rel`, under a folder named for now.
    fn trash_slot(&self, rel: &str) -> Result<std::path::PathBuf> {
        let stamp = chrono::Local::now().format("%Y-%m-%d %H-%M-%S").to_string();
        let mut dest = self.app_dir().join("trash").join(&stamp).join(rel);
        let mut n = 2;
        while dest.exists() {
            dest = self
                .app_dir()
                .join("trash")
                .join(format!("{stamp} ({n})"))
                .join(rel);
            n += 1;
        }
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).at(parent)?;
        }
        Ok(dest)
    }

    /// Puts something back from the trash at `to` (its old place, or
    /// another free path). Returns `to`.
    pub fn restore_trashed(&self, trashed: &str, to: &str) -> Result<String> {
        let trash_root = format!("{}/trash/", APP_DIR);
        let trashed = trashed.trim_matches('/');
        if !trashed.starts_with(&trash_root) {
            return Err(Error::InvalidPath(format!("{trashed} isn't in the trash")));
        }
        let to = to.trim_matches('/');
        if to.is_empty() {
            return Err(Error::InvalidPath("the vault itself".into()));
        }
        let from = self.abs(trashed)?;
        if !from.exists() {
            return Err(Error::NotFound(trashed.to_string()));
        }
        let dest = self.abs(to)?;
        if dest.exists() {
            return Err(Error::AlreadyExists(to.to_string()));
        }
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).at(parent)?;
        }
        fs::rename(&from, &dest).at(&from)?;
        Ok(to.to_string())
    }

    /// Copies a file from elsewhere on the computer into a topic. A file with
    /// the same name is never overwritten; the copy gets a number instead.
    pub fn import_file(&self, topic: &str, source: &Path) -> Result<String> {
        let dir = self.abs(topic)?;
        if !dir.is_dir() {
            return Err(Error::NotFound(topic.to_string()));
        }
        if !source.is_file() {
            return Err(Error::NotFound(source.display().to_string()));
        }
        let file_name = source
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .ok_or_else(|| Error::InvalidPath(source.display().to_string()))?;
        let file_name = sanitize_file_name(&file_name);
        let target = unique_path(&dir, &file_name);
        fs::copy(source, &target).at(source)?;
        Ok(self.rel(&target).unwrap_or_default())
    }

    /// Saves a file the app made (such as a PDF from photos) into a topic.
    /// Like an import, it never overwrites: a taken name gets a number.
    /// `topic` can also be a topic's attachments folder, which is made if
    /// needed.
    pub fn add_file(&self, topic: &str, name: &str, data: &[u8]) -> Result<String> {
        let topic = topic.trim_matches('/');
        let dir = self.abs(topic)?;
        if paths::file_name(topic) == ATTACHMENTS_DIR && self.abs(paths::parent(topic))?.is_dir() {
            fs::create_dir_all(&dir).at(&dir)?;
        }
        if topic.is_empty() || !dir.is_dir() {
            return Err(Error::NotFound(topic.to_string()));
        }
        let name = sanitize_file_name(name);
        if extension(&name) == "md" {
            return Err(Error::InvalidName("notes are saved as notes".into()));
        }
        let target = unique_path(&dir, &name);
        write_atomic(&target, data)?;
        Ok(self.rel(&target).unwrap_or_default())
    }

    /// Replaces a file with a new version (such as a PDF made searchable),
    /// keeping the old one in the trash. Returns where the old one went.
    pub fn replace_file(&self, rel: &str, data: &[u8]) -> Result<String> {
        let p = self.abs(rel)?;
        if !p.is_file() {
            return Err(Error::NotFound(rel.to_string()));
        }
        if extension(rel) == "md" || rel.starts_with(&format!("{APP_DIR}/")) {
            return Err(Error::InvalidPath(rel.to_string()));
        }
        // Write the new version beside it first, so nothing is lost if that fails.
        let fresh = p.with_file_name(format!(".{}.new", uuid::Uuid::new_v4().simple()));
        fs::write(&fresh, data).at(&fresh)?;
        let old = match self.trash(rel) {
            Ok(t) => t,
            Err(e) => {
                let _ = fs::remove_file(&fresh);
                return Err(e);
            }
        };
        fs::rename(&fresh, &p).at(&p)?;
        Ok(old)
    }

    /// Saves a new version of a file the app changed (such as a PDF with new
    /// highlights), in place. With `keep_copy`, a copy of the old version goes
    /// to the trash first, and its place there is returned. A PDF keeps its
    /// saved text, since highlights and notes don't change it.
    pub fn write_file(&self, rel: &str, data: &[u8], keep_copy: bool) -> Result<Option<String>> {
        let p = self.abs(rel)?;
        if !p.is_file() {
            return Err(Error::NotFound(rel.to_string()));
        }
        if extension(rel) == "md" || rel.starts_with(&format!("{APP_DIR}/")) {
            return Err(Error::InvalidPath(rel.to_string()));
        }
        let copy = if keep_copy {
            let dest = self.trash_slot(rel)?;
            fs::copy(&p, &dest).at(&p)?;
            Some(self.rel(&dest).unwrap_or_default())
        } else {
            None
        };
        let text = if extension(rel) == "pdf" {
            self.pdf_text(rel)
        } else {
            None
        };
        write_atomic(&p, data)?;
        if let Some(pages) = text {
            let _ = self.save_pdf_text(rel, pages);
        }
        Ok(copy)
    }

    // ---- Links ----------------------------------------------------------

    /// Finds what an Obsidian `[[link]]` points at, the way Obsidian does: an
    /// exact path first, then any file with that name (closest to the note
    /// the link is in), then a topic of that name.
    pub fn resolve_link(&self, target: &str, from: &str) -> Option<String> {
        let target = target.split('|').next()?.split('#').next()?.trim();
        if target.is_empty() {
            return None;
        }
        let has_ext = !extension(target).is_empty() && NodeKind::of_file(target) != NodeKind::Other;
        let with_md = if has_ext {
            target.to_string()
        } else {
            format!("{target}.md")
        };

        if target.contains('/') {
            for cand in [with_md.as_str(), target] {
                if let Ok(p) = self.abs(cand) {
                    if p.is_file() {
                        return Some(paths::join("", cand));
                    }
                }
            }
            // Obsidian also resolves partial paths by their ending.
        }

        let want = with_md.to_lowercase();
        let want_topic = target.rsplit('/').next().unwrap_or(target).to_lowercase();
        let from_dir = paths::parent(from).to_string();
        let mut best: Option<(usize, String)> = None;
        let mut topic_hit: Option<String> = None;
        for entry in walkdir::WalkDir::new(&self.root)
            .into_iter()
            .filter_entry(|e| e.depth() == 0 || !is_hidden(e.file_name()))
            .flatten()
        {
            let Some(rel) = self.rel(entry.path()) else {
                continue;
            };
            if rel.is_empty() {
                continue;
            }
            let lower = rel.to_lowercase();
            if entry.file_type().is_file() {
                let matches = if want.contains('/') {
                    lower == want || lower.ends_with(&format!("/{want}"))
                } else {
                    lower.rsplit('/').next() == Some(want.as_str())
                };
                if matches {
                    let score = distance(&from_dir, &rel);
                    if best
                        .as_ref()
                        .is_none_or(|(s, p)| score < *s || (score == *s && rel < *p))
                    {
                        best = Some((score, rel));
                    }
                }
            } else if entry.file_type().is_dir()
                && topic_hit.is_none()
                && lower.rsplit('/').next() == Some(want_topic.as_str())
            {
                topic_hit = Some(rel);
            }
        }
        best.map(|(_, p)| p).or(topic_hit)
    }

    /// Every Markdown file in the vault (notes and cards), skipping hidden
    /// folders such as `.obsidian` and `.studyaid`.
    pub fn markdown_files(&self) -> Vec<String> {
        walkdir::WalkDir::new(&self.root)
            .into_iter()
            .filter_entry(|e| e.depth() == 0 || !is_hidden(e.file_name()))
            .flatten()
            .filter(|e| {
                e.file_type().is_file() && extension(&e.file_name().to_string_lossy()) == "md"
            })
            .filter_map(|e| self.rel(e.path()))
            .collect()
    }

    /// Every file of any kind, for searching by file name.
    pub fn all_files(&self) -> Vec<String> {
        walkdir::WalkDir::new(&self.root)
            .into_iter()
            .filter_entry(|e| e.depth() == 0 || !is_hidden(e.file_name()))
            .flatten()
            .filter(|e| e.file_type().is_file())
            .filter_map(|e| self.rel(e.path()))
            .collect()
    }
}

fn is_hidden(name: &std::ffi::OsStr) -> bool {
    name.to_string_lossy().starts_with('.')
}

fn count_cards(dir: &Path) -> usize {
    fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.file_name().to_string_lossy().ends_with(".md"))
                .count()
        })
        .unwrap_or(0)
}

/// How far apart two places in the vault are, counted in folders.
fn distance(from_dir: &str, file: &str) -> usize {
    let a: Vec<&str> = from_dir.split('/').filter(|s| !s.is_empty()).collect();
    let file_dir = paths::parent(file);
    let b: Vec<&str> = file_dir.split('/').filter(|s| !s.is_empty()).collect();
    let common = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    (a.len() - common) + (b.len() - common)
}

pub fn extension(name: &str) -> String {
    let base = name.rsplit('/').next().unwrap_or(name);
    match base.rfind('.') {
        Some(i) if i > 0 => base[i + 1..].to_lowercase(),
        _ => String::new(),
    }
}

pub(crate) fn sanitize_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '#' | '^' | '[' | ']' => '-',
            c if c.is_control() => '-',
            c => c,
        })
        .collect();
    let cleaned = cleaned.trim_start_matches('.').trim().to_string();
    if cleaned.is_empty() {
        "imported file".into()
    } else {
        cleaned
    }
}

/// `dir/name`, or `dir/name (2)`, `dir/name (3)`... if that is taken.
pub(crate) fn unique_path(dir: &Path, file_name: &str) -> PathBuf {
    let first = dir.join(file_name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = match file_name.rfind('.') {
        Some(i) if i > 0 => (&file_name[..i], &file_name[i..]),
        _ => (file_name, ""),
    };
    (2..)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|p| !p.exists())
        .expect("an unused name exists")
}

/// Writes through a temporary file and a rename, so a crash never leaves a
/// half-written note behind.
pub(crate) fn write_atomic(path: &Path, data: &[u8]) -> Result<()> {
    let dir = path.parent().unwrap_or(Path::new("."));
    let tmp = dir.join(format!(
        ".{}.{}.tmp",
        path.file_name()
            .map(|n| n.to_string_lossy())
            .unwrap_or_default(),
        uuid::Uuid::new_v4().simple()
    ));
    fs::write(&tmp, data).at(&tmp)?;
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(Error::Io {
            path: path.to_path_buf(),
            source: e,
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault() -> (tempfile::TempDir, Vault) {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::open(dir.path()).unwrap();
        (dir, v)
    }

    #[test]
    fn topics_and_tree() {
        let (_d, v) = vault();
        let bio = v.create_topic("", "Biology").unwrap();
        let cells = v.create_topic(&bio, "Cell Biology").unwrap();
        v.create_topic(&cells, "Mitosis").unwrap();
        v.create_note(&cells, "Lecture notes").unwrap();
        fs::create_dir_all(v.root().join(".obsidian")).unwrap();

        let tree = v.tree().unwrap();
        assert_eq!(tree.len(), 1);
        let bio_node = &tree[0];
        assert_eq!(bio_node.kind, NodeKind::Topic);
        assert_eq!(bio_node.note.as_deref(), Some("Biology/Biology.md"));
        // The folder note is not listed as a separate child.
        assert_eq!(bio_node.children.len(), 1);
        let cells_node = &bio_node.children[0];
        assert_eq!(cells_node.path, "Biology/Cell Biology");
        let names: Vec<_> = cells_node
            .children
            .iter()
            .map(|c| c.name.as_str())
            .collect();
        assert_eq!(names, vec!["Mitosis", "Lecture notes.md"]);
    }

    #[test]
    fn reserved_and_duplicate_names() {
        let (_d, v) = vault();
        v.create_topic("", "Math").unwrap();
        assert!(matches!(
            v.create_topic("", "Math"),
            Err(Error::AlreadyExists(_))
        ));
        assert!(v.create_topic("Math", "cards").is_err());
        assert!(v.create_topic("Nope", "X").is_err());
        assert!(v.create_topic("", "../evil").is_err());
    }

    #[test]
    fn notes_round_trip_and_only_md_is_writable() {
        let (_d, v) = vault();
        v.create_topic("", "Math").unwrap();
        let n = v.create_note("Math", "Limits").unwrap();
        v.write_note(&n, "# Limits\n$\\lim_{x\\to0}$").unwrap();
        assert!(v.read_text(&n).unwrap().contains("lim"));
        assert!(v.write_note("Math/evil.sh", "x").is_err());
        assert!(v.write_note("../x.md", "x").is_err());
        assert!(v.write_note("Missing/x.md", "x").is_err());
    }

    #[test]
    fn rename_topic_moves_folder_note() {
        let (_d, v) = vault();
        v.create_topic("", "Calc").unwrap();
        let new = v.rename("Calc", "Calculus 1").unwrap();
        assert_eq!(new, "Calculus 1");
        assert!(v.exists("Calculus 1/Calculus 1.md"));
        let n = v.create_note("Calculus 1", "Derivatives").unwrap();
        assert_eq!(v.rename(&n, "Rules").unwrap(), "Calculus 1/Rules.md");
        v.create_note("Calculus 1", "Other").unwrap();
        assert!(v.rename("Calculus 1/Other.md", "Rules").is_err());
    }

    #[test]
    fn trash_keeps_files() {
        let (_d, v) = vault();
        v.create_topic("", "History").unwrap();
        let t = v.trash("History").unwrap();
        assert!(!v.exists("History"));
        assert!(t.starts_with(".studyaid/trash/"));
        assert!(v.root().join(&t).join("History.md").is_file());
        assert!(v.trash("").is_err());
    }

    #[test]
    fn restore_puts_trashed_items_back() {
        let (_d, v) = vault();
        v.create_topic("", "History").unwrap();
        v.create_topic("History", "Rome").unwrap();
        let t = v.trash("History/Rome").unwrap();
        assert_eq!(
            v.restore_trashed(&t, "History/Rome").unwrap(),
            "History/Rome"
        );
        assert!(v.root().join("History/Rome/Rome.md").is_file());
        // Never over something, and only from the trash.
        let t = v.trash("History/Rome").unwrap();
        v.create_topic("History", "Rome").unwrap();
        assert!(v.restore_trashed(&t, "History/Rome").is_err());
        assert!(v.restore_trashed("History", "Elsewhere").is_err());
        assert!(v.restore_trashed(&t, "").is_err());
    }

    #[test]
    fn added_and_replaced_files() {
        let (_d, v) = vault();
        v.create_topic("", "Physics").unwrap();
        assert_eq!(
            v.add_file("Physics", "scan.pdf", b"one").unwrap(),
            "Physics/scan.pdf"
        );
        assert_eq!(
            v.add_file("Physics", "scan.pdf", b"two").unwrap(),
            "Physics/scan (2).pdf"
        );
        assert!(v.add_file("", "x.pdf", b"").is_err());
        assert_eq!(
            v.add_file("Physics/Attachments", "slide 1.png", b"png")
                .unwrap(),
            "Physics/Attachments/slide 1.png"
        );
        assert!(v.add_file("Nope/Attachments", "x.png", b"").is_err());
        // Attachments don't show as a topic.
        assert!(v.tree().unwrap()[0]
            .children
            .iter()
            .all(|n| n.name != "Attachments"));
        assert!(v.add_file("Physics", "x.md", b"").is_err());
        let old = v.replace_file("Physics/scan.pdf", b"three").unwrap();
        assert_eq!(v.read_bytes("Physics/scan.pdf").unwrap(), b"three");
        assert_eq!(v.read_bytes(&old).unwrap(), b"one");
        assert!(v.replace_file("Physics/Physics.md", b"").is_err());
        v.save_pdf_text("Physics/scan.pdf", vec!["page one".into()])
            .unwrap();
        let copy = v
            .write_file("Physics/scan.pdf", b"four!", true)
            .unwrap()
            .unwrap();
        assert!(copy.starts_with(".studyaid/trash/"));
        assert_eq!(v.read_bytes(&copy).unwrap(), b"three");
        assert_eq!(v.read_bytes("Physics/scan.pdf").unwrap(), b"four!");
        assert_eq!(
            v.pdf_text("Physics/scan.pdf").unwrap(),
            vec!["page one".to_string()]
        );
        assert_eq!(
            v.write_file("Physics/scan.pdf", b"five!!", false).unwrap(),
            None
        );
        assert!(v.write_file("Physics/Physics.md", b"", false).is_err());
        assert!(v.write_file("Physics/new.pdf", b"", false).is_err());
        assert!(v.replace_file("Physics/none.pdf", b"").is_err());
    }

    #[test]
    fn import_never_overwrites() {
        let (_d, v) = vault();
        v.create_topic("", "Physics").unwrap();
        let src_dir = tempfile::tempdir().unwrap();
        let src = src_dir.path().join("lecture.pdf");
        fs::write(&src, b"%PDF-1.4").unwrap();
        assert_eq!(
            v.import_file("Physics", &src).unwrap(),
            "Physics/lecture.pdf"
        );
        assert_eq!(
            v.import_file("Physics", &src).unwrap(),
            "Physics/lecture (2).pdf"
        );
        assert_eq!(
            v.read_bytes("Physics/lecture (2).pdf").unwrap(),
            b"%PDF-1.4"
        );
    }

    #[test]
    fn link_resolution() {
        let (_d, v) = vault();
        v.create_topic("", "Bio").unwrap();
        v.create_topic("Bio", "Cells").unwrap();
        v.create_topic("", "Chem").unwrap();
        v.create_note("Bio/Cells", "Membrane").unwrap();
        v.create_note("Chem", "Membrane").unwrap();
        // Closest file wins.
        assert_eq!(
            v.resolve_link("Membrane", "Bio/Cells/Cells.md").as_deref(),
            Some("Bio/Cells/Membrane.md")
        );
        assert_eq!(
            v.resolve_link("Membrane|the membrane", "Chem/Chem.md")
                .as_deref(),
            Some("Chem/Membrane.md")
        );
        assert_eq!(
            v.resolve_link("Chem/Membrane#Structure", "Bio/Bio.md")
                .as_deref(),
            Some("Chem/Membrane.md")
        );
        // Topic names resolve to their folder note.
        assert_eq!(
            v.resolve_link("Cells", "Chem/Chem.md").as_deref(),
            Some("Bio/Cells/Cells.md")
        );
        assert_eq!(v.resolve_link("nothing here", "Chem/Chem.md"), None);
    }

    #[test]
    fn extension_helper() {
        assert_eq!(extension("a/b.PDF"), "pdf");
        assert_eq!(extension(".hidden"), "");
        assert_eq!(extension("noext"), "");
    }
}
