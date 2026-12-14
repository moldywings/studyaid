//! Syncing a library between devices through a cloud folder.
//!
//! The engine here knows nothing about any particular cloud: it talks to a
//! [`Remote`], which holds one copy of every file of the library keyed by its
//! vault-relative path, with an MD5 checksum (Google Drive reports one for
//! every file). The desktop app supplies the Google Drive remote.
//!
//! Each sync is a three-way comparison per file between
//! - the *base*: the version both sides agreed on at the end of the last sync,
//!   kept in a small state folder outside the vault,
//! - the local file, and
//! - the remote file.
//!
//! A side that still matches the base hasn't changed, so the other side's
//! change wins (an edit, a new file, or a deletion). When both sides changed
//! the same file, it is merged where StudyAid knows how (logs are combined,
//! study minutes are added up, a flashcard keeps its latest review) and
//! otherwise the newer version wins and the older one is kept next to it as
//! a "conflict" copy, so nothing anyone wrote is lost.
//!
//! Files deleted locally because the other device deleted them go to the
//! vault's trash, never straight to nothing.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use chrono::{DateTime, Local, Utc};
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};

use crate::error::IoContext;
use crate::frontmatter::Document;
use crate::vault::{write_atomic, APP_DIR};
use crate::{Error, Result, Vault};

/// One file as the cloud holds it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteFile {
    /// The cloud's own id for the file.
    pub id: String,
    /// Vault-relative path, forward slashes.
    pub path: String,
    /// Lowercase hex MD5 of the content.
    pub md5: String,
    /// Last change, milliseconds since 1970.
    pub modified_ms: i64,
    pub size: u64,
}

/// The cloud side of a sync. Calls may come from several threads at once.
pub trait Remote: Sync {
    /// Every file of the library.
    fn list(&self) -> Result<Vec<RemoteFile>>;
    fn download(&self, file: &RemoteFile) -> Result<Vec<u8>>;
    /// Uploads `data` as `path`, replacing the file with id `existing` when
    /// given.
    fn upload(
        &self,
        path: &str,
        existing: Option<&str>,
        data: &[u8],
        modified_ms: i64,
    ) -> Result<RemoteFile>;
    fn delete(&self, id: &str) -> Result<()>;
}

/// What a sync did.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub uploaded: usize,
    pub downloaded: usize,
    /// Files removed here because they were deleted on another device (they
    /// are in the trash).
    pub removed_here: usize,
    /// Files removed from the cloud because they were deleted here.
    pub removed_there: usize,
    /// Files changed on both sides and combined.
    pub merged: usize,
    /// Copies kept because a file changed on both sides and couldn't be
    /// combined: vault-relative paths.
    pub conflicts: Vec<String>,
    /// Files that couldn't be synced this time, with the reason. They are
    /// tried again next time.
    pub failed: Vec<String>,
    /// Files this sync changed or removed on this device, so open views of
    /// them can be reloaded.
    pub changed: Vec<String>,
    pub finished_at: Option<DateTime<Utc>>,
}

impl SyncReport {
    /// Whether anything in the vault changed, so the app should reload.
    pub fn changed_here(&self) -> bool {
        !self.changed.is_empty() || !self.conflicts.is_empty()
    }
}

/// What the last sync agreed on for one file.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct Known {
    md5: String,
    /// The local file's size and modified time when it had this content, so
    /// unchanged files needn't be read again.
    size: u64,
    mtime_ms: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct State {
    files: BTreeMap<String, Known>,
    last: Option<SyncReport>,
}

const STATE_FILE: &str = "state.json";
/// Copies of the base version of files that are merged with a three-way
/// merge.
const BASE_DIR: &str = "base";
/// How many transfers run at once.
const WORKERS: usize = 4;

/// Paths that never sync: StudyAid's trash and caches that are rebuilt from
/// the files anyway, version control, Obsidian's window layout, and
/// half-written temporary files.
pub fn left_out(rel: &str) -> bool {
    let mut parts = rel.split('/');
    let first = parts.next().unwrap_or("");
    let second = parts.next().unwrap_or("");
    if first == ".git" || first == ".trash" {
        return true;
    }
    if first == APP_DIR
        && (matches!(second, "trash" | "pdf-text" | "tikz" | "restoring")
            || second.starts_with("replaced"))
    {
        return true;
    }
    if first == ".obsidian" && (second.starts_with("workspace") || second == "cache") {
        return true;
    }
    let name = rel.rsplit('/').next().unwrap_or("");
    (name.starts_with('.') && name.ends_with(".tmp"))
        || name == ".DS_Store"
        || name == "desktop.ini"
}

/// Files merged three ways, which need their base version kept.
fn keeps_base(rel: &str) -> bool {
    rel == format!("{APP_DIR}/study-time.json")
}

pub fn md5_hex(data: &[u8]) -> String {
    let d = Md5::digest(data);
    d.iter().map(|b| format!("{b:02x}")).collect()
}

fn mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone)]
struct LocalFile {
    md5: String,
    size: u64,
    mtime_ms: i64,
}

/// One thing a sync has to do for one path.
#[derive(Debug, Clone)]
enum Action {
    Upload {
        path: String,
        existing: Option<String>,
    },
    Download {
        remote: RemoteFile,
    },
    RemoveHere {
        path: String,
    },
    RemoveThere {
        path: String,
        id: String,
    },
    Merge {
        remote: RemoteFile,
    },
    /// Both sides already agree; only the base needs recording.
    Agree {
        path: String,
    },
    /// Both sides are gone; forget the base.
    Forget {
        path: String,
    },
    /// A second cloud copy of a path (two devices uploaded the same new file
    /// at once): removed.
    DropDuplicate {
        id: String,
    },
}

/// The sync state of one library on this device, kept in `dir`.
pub struct Syncer<'a> {
    vault: &'a Vault,
    dir: PathBuf,
}

/// Where a sync is: files done out of total.
pub type Progress<'p> = &'p (dyn Fn(usize, usize) + Sync);

impl<'a> Syncer<'a> {
    pub fn new(vault: &'a Vault, state_dir: impl Into<PathBuf>) -> Self {
        Syncer {
            vault,
            dir: state_dir.into(),
        }
    }

    fn load(&self) -> State {
        fs::read_to_string(self.dir.join(STATE_FILE))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    fn save(&self, state: &State) -> Result<()> {
        fs::create_dir_all(&self.dir).at(&self.dir)?;
        let json = serde_json::to_vec_pretty(state).map_err(|e| Error::Refused(e.to_string()))?;
        write_atomic(&self.dir.join(STATE_FILE), &json)
    }

    /// The report of the last finished sync, if any.
    pub fn last_report(&self) -> Option<SyncReport> {
        self.load().last
    }

    /// Forgets everything about past syncs, for when the library is
    /// unlinked from its cloud copy. The next sync compares both sides from
    /// scratch and keeps everything from both.
    pub fn reset(&self) -> Result<()> {
        if self.dir.exists() {
            fs::remove_dir_all(&self.dir).at(&self.dir)?;
        }
        Ok(())
    }

    fn base_copy(&self, rel: &str) -> PathBuf {
        let mut p = self.dir.join(BASE_DIR);
        for part in rel.split('/') {
            p.push(part);
        }
        p
    }

    fn scan(&self, state: &State) -> BTreeMap<String, LocalFile> {
        let root = self.vault.root();
        let mut out = BTreeMap::new();
        let walk = walkdir::WalkDir::new(root).into_iter().filter_entry(|e| {
            e.depth() == 0 || self.vault.rel(e.path()).is_some_and(|rel| !left_out(&rel))
        });
        for e in walk.flatten() {
            if !e.file_type().is_file() {
                continue;
            }
            let Some(rel) = self.vault.rel(e.path()) else {
                continue;
            };
            let Ok(meta) = e.metadata() else { continue };
            let size = meta.len();
            let mtime = mtime_ms(&meta);
            let md5 = match state.files.get(&rel) {
                Some(k) if k.size == size && k.mtime_ms == mtime => k.md5.clone(),
                _ => match fs::read(e.path()) {
                    Ok(data) => md5_hex(&data),
                    // Locked or vanished since the walk: try next time.
                    Err(_) => continue,
                },
            };
            out.insert(
                rel,
                LocalFile {
                    md5,
                    size,
                    mtime_ms: mtime,
                },
            );
        }
        out
    }

    fn plan(
        state: &State,
        local: &BTreeMap<String, LocalFile>,
        remote: &BTreeMap<String, RemoteFile>,
    ) -> Vec<Action> {
        let paths: BTreeSet<&String> = state
            .files
            .keys()
            .chain(local.keys())
            .chain(remote.keys())
            .collect();
        let mut out = Vec::new();
        for path in paths {
            if left_out(path) {
                continue;
            }
            let b = state.files.get(path).map(|k| k.md5.as_str());
            let l = local.get(path).map(|f| f.md5.as_str());
            let r = remote.get(path);
            let rm = r.map(|f| f.md5.as_str());
            let path = path.clone();
            let action = if l == rm {
                match l {
                    Some(_) => Action::Agree { path },
                    None => Action::Forget { path },
                }
            } else if l == b {
                // Only the cloud changed.
                match r {
                    Some(r) => Action::Download { remote: r.clone() },
                    None => Action::RemoveHere { path },
                }
            } else if rm == b {
                // Only this device changed.
                match (l, r) {
                    (Some(_), r) => Action::Upload {
                        path,
                        existing: r.map(|r| r.id.clone()),
                    },
                    (None, Some(r)) => Action::RemoveThere {
                        path,
                        id: r.id.clone(),
                    },
                    (None, None) => Action::Forget { path },
                }
            } else {
                // Both changed. A deletion on one side loses to an edit on
                // the other, so the edit survives.
                match (l, r) {
                    (Some(_), Some(r)) => Action::Merge { remote: r.clone() },
                    (Some(_), None) => Action::Upload {
                        path,
                        existing: None,
                    },
                    (None, Some(r)) => Action::Download { remote: r.clone() },
                    (None, None) => Action::Forget { path },
                }
            };
            out.push(action);
        }
        out
    }

    /// Syncs the library with `remote`.
    pub fn sync(&self, remote: &dyn Remote, progress: Progress) -> Result<SyncReport> {
        let mut state = self.load();
        let local = self.scan(&state);

        let mut remote_files: BTreeMap<String, RemoteFile> = BTreeMap::new();
        let mut duplicates = Vec::new();
        for f in remote.list()? {
            match remote_files.get(&f.path) {
                Some(have) if have.modified_ms >= f.modified_ms => duplicates.push(f.id),
                Some(_) => {
                    let old = remote_files.insert(f.path.clone(), f).unwrap();
                    duplicates.push(old.id);
                }
                None => {
                    remote_files.insert(f.path.clone(), f);
                }
            }
        }

        let mut actions = Self::plan(&state, &local, &remote_files);
        guard_mass_removal(&state, &actions)?;
        actions.extend(
            duplicates
                .into_iter()
                .map(|id| Action::DropDuplicate { id }),
        );

        let total = actions
            .iter()
            .filter(|a| !matches!(a, Action::Agree { .. } | Action::Forget { .. }))
            .count();
        let done = AtomicUsize::new(0);
        progress(0, total);

        let report = Mutex::new(SyncReport::default());
        let known: Mutex<Vec<(String, Option<Known>)>> = Mutex::new(Vec::new());
        let queue = Mutex::new(actions.into_iter());
        std::thread::scope(|s| {
            for _ in 0..WORKERS {
                s.spawn(|| {
                    // The lock is let go before the work, inside `next`.
                    let next = || queue.lock().ok().and_then(|mut q| q.next());
                    while let Some(action) = next() {
                        let counts =
                            !matches!(action, Action::Agree { .. } | Action::Forget { .. });
                        let path = action_path(&action);
                        match self.run(&action, remote, &local, &report) {
                            Ok(entries) => {
                                if let Ok(mut k) = known.lock() {
                                    k.extend(entries);
                                }
                            }
                            Err(e) => {
                                if let Ok(mut r) = report.lock() {
                                    r.failed.push(format!("{path}: {e}"));
                                }
                            }
                        }
                        if counts {
                            let n = done.fetch_add(1, Ordering::SeqCst) + 1;
                            progress(n, total);
                        }
                    }
                });
            }
        });

        for (path, k) in known.into_inner().unwrap_or_default() {
            match k {
                Some(k) => {
                    state.files.insert(path, k);
                }
                None => {
                    state.files.remove(&path);
                    let _ = fs::remove_file(self.base_copy(&path));
                }
            }
        }
        let mut report = report.into_inner().unwrap_or_default();
        report.conflicts.sort();
        report.failed.sort();
        report.changed.sort();
        report.finished_at = Some(Utc::now());
        state.last = Some(report.clone());
        self.save(&state)?;
        Ok(report)
    }

    /// The base entry for a local file as it is on disk now.
    fn known_now(&self, rel: &str, md5: String) -> Result<Known> {
        let abs = self.vault.abs(rel)?;
        let meta = fs::metadata(&abs).at(&abs)?;
        Ok(Known {
            md5,
            size: meta.len(),
            mtime_ms: mtime_ms(&meta),
        })
    }

    fn keep_base(&self, rel: &str, data: &[u8]) {
        if keeps_base(rel) {
            let p = self.base_copy(rel);
            if let Some(dir) = p.parent() {
                let _ = fs::create_dir_all(dir);
            }
            let _ = write_atomic(&p, data);
        }
    }

    /// Whether the local file still is what the scan saw, so it is safe to
    /// replace or remove.
    fn unchanged_since_scan(&self, rel: &str, local: &BTreeMap<String, LocalFile>) -> bool {
        let Ok(abs) = self.vault.abs(rel) else {
            return false;
        };
        match (fs::metadata(&abs), local.get(rel)) {
            (Ok(m), Some(f)) => m.len() == f.size && mtime_ms(&m) == f.mtime_ms,
            (Err(_), None) => true,
            _ => false,
        }
    }

    /// Removes folders left empty by a file deleted on another device, so a
    /// topic removed there doesn't linger here as an empty folder.
    fn remove_empty_parents(&self, rel: &str) {
        let mut dir = crate::paths::parent(rel).to_string();
        while !dir.is_empty() {
            let Ok(abs) = self.vault.abs(&dir) else {
                return;
            };
            if fs::remove_dir(&abs).is_err() {
                return;
            }
            dir = crate::paths::parent(&dir).to_string();
        }
    }

    fn write_local(&self, rel: &str, data: &[u8]) -> Result<()> {
        let abs = self.vault.abs(rel)?;
        if let Some(dir) = abs.parent() {
            fs::create_dir_all(dir).at(dir)?;
        }
        write_atomic(&abs, data)
    }

    fn read_local(&self, rel: &str) -> Result<Vec<u8>> {
        let abs = self.vault.abs(rel)?;
        fs::read(&abs).at(&abs)
    }

    fn upload_local(
        &self,
        remote: &dyn Remote,
        rel: &str,
        existing: Option<&str>,
    ) -> Result<(String, Option<Known>)> {
        let data = self.read_local(rel)?;
        let md5 = md5_hex(&data);
        let abs = self.vault.abs(rel)?;
        let modified = fs::metadata(&abs).map(|m| mtime_ms(&m)).unwrap_or(0);
        let up = remote.upload(rel, existing, &data, modified)?;
        if up.md5 != md5 {
            return Err(Error::Refused("the upload arrived damaged".into()));
        }
        let k = self.known_now(rel, md5)?;
        self.keep_base(rel, &data);
        Ok((rel.to_string(), Some(k)))
    }

    fn run(
        &self,
        action: &Action,
        remote: &dyn Remote,
        local: &BTreeMap<String, LocalFile>,
        report: &Mutex<SyncReport>,
    ) -> Result<Vec<(String, Option<Known>)>> {
        let bump = |f: &dyn Fn(&mut SyncReport)| {
            if let Ok(mut r) = report.lock() {
                f(&mut r);
            }
        };
        match action {
            Action::Agree { path } => {
                let f = &local[path];
                if keeps_base(path) && !self.base_copy(path).exists() {
                    if let Ok(data) = self.read_local(path) {
                        self.keep_base(path, &data);
                    }
                }
                Ok(vec![(
                    path.clone(),
                    Some(Known {
                        md5: f.md5.clone(),
                        size: f.size,
                        mtime_ms: f.mtime_ms,
                    }),
                )])
            }
            Action::Forget { path } => Ok(vec![(path.clone(), None)]),
            Action::DropDuplicate { id } => {
                remote.delete(id)?;
                Ok(vec![])
            }
            Action::Upload { path, existing } => {
                let out = self.upload_local(remote, path, existing.as_deref())?;
                bump(&|r| r.uploaded += 1);
                Ok(vec![out])
            }
            Action::RemoveThere { path, id } => {
                remote.delete(id)?;
                bump(&|r| r.removed_there += 1);
                Ok(vec![(path.clone(), None)])
            }
            Action::RemoveHere { path } => {
                if !self.unchanged_since_scan(path, local) {
                    return Err(Error::Refused("it changed while syncing".into()));
                }
                self.vault.trash(path)?;
                self.remove_empty_parents(path);
                bump(&|r| {
                    r.removed_here += 1;
                    r.changed.push(path.clone());
                });
                Ok(vec![(path.clone(), None)])
            }
            Action::Download { remote: rf } => {
                if !self.unchanged_since_scan(&rf.path, local) {
                    return Err(Error::Refused("it changed while syncing".into()));
                }
                let data = remote.download(rf)?;
                let md5 = md5_hex(&data);
                if md5 != rf.md5 {
                    return Err(Error::Refused("the download arrived damaged".into()));
                }
                self.write_local(&rf.path, &data)?;
                self.keep_base(&rf.path, &data);
                bump(&|r| {
                    r.downloaded += 1;
                    r.changed.push(rf.path.clone());
                });
                Ok(vec![(
                    rf.path.clone(),
                    Some(self.known_now(&rf.path, md5)?),
                )])
            }
            Action::Merge { remote: rf } => {
                if !self.unchanged_since_scan(&rf.path, local) {
                    return Err(Error::Refused("it changed while syncing".into()));
                }
                let path = &rf.path;
                let mine = self.read_local(path)?;
                let theirs = remote.download(rf)?;
                if md5_hex(&theirs) != rf.md5 {
                    return Err(Error::Refused("the download arrived damaged".into()));
                }
                let base = fs::read(self.base_copy(path)).ok();
                let mine_ms = local.get(path).map(|f| f.mtime_ms).unwrap_or(0);
                let mut out = Vec::new();
                match merge(
                    path,
                    base.as_deref(),
                    &mine,
                    mine_ms,
                    &theirs,
                    rf.modified_ms,
                ) {
                    Merged::Combined(data) => {
                        if data != mine {
                            self.write_local(path, &data)?;
                            bump(&|r| r.changed.push(path.clone()));
                        }
                        let md5 = md5_hex(&data);
                        if md5 != rf.md5 {
                            let up = remote.upload(
                                path,
                                Some(&rf.id),
                                &data,
                                Utc::now().timestamp_millis(),
                            )?;
                            if up.md5 != md5 {
                                return Err(Error::Refused("the upload arrived damaged".into()));
                            }
                        }
                        self.keep_base(path, &data);
                        out.push((path.clone(), Some(self.known_now(path, md5)?)));
                        bump(&|r| r.merged += 1);
                    }
                    Merged::KeepBoth { winner_is_mine } => {
                        let (winner, loser, loser_ms) = if winner_is_mine {
                            (&mine, &theirs, rf.modified_ms)
                        } else {
                            (&theirs, &mine, mine_ms)
                        };
                        let copy = self.conflict_name(path, loser_ms);
                        self.write_local(&copy, loser)?;
                        let copy_entry = self.upload_local(remote, &copy, None)?;
                        if !winner_is_mine {
                            self.write_local(path, winner)?;
                            bump(&|r| r.changed.push(path.clone()));
                        } else {
                            remote.upload(path, Some(&rf.id), winner, mine_ms)?;
                        }
                        out.push((path.clone(), Some(self.known_now(path, md5_hex(winner))?)));
                        out.push(copy_entry);
                        bump(&|r| r.conflicts.push(copy.clone()));
                    }
                }
                Ok(out)
            }
        }
    }

    /// A free name next to `rel` for the version that lost a conflict.
    fn conflict_name(&self, rel: &str, modified_ms: i64) -> String {
        let (dir, name) = match rel.rfind('/') {
            Some(i) => (&rel[..=i], &rel[i + 1..]),
            None => ("", rel),
        };
        let (stem, ext) = match name.rfind('.') {
            Some(i) if i > 0 => (&name[..i], &name[i..]),
            _ => (name, ""),
        };
        let when = DateTime::<Utc>::from_timestamp_millis(modified_ms)
            .unwrap_or_else(Utc::now)
            .with_timezone(&Local)
            .format("%Y-%m-%d %H%M");
        let mut n = 1;
        loop {
            let extra = if n == 1 {
                String::new()
            } else {
                format!(" {n}")
            };
            let candidate = format!("{dir}{stem} (conflict {when}{extra}){ext}");
            if !self.vault.exists(&candidate) {
                return candidate;
            }
            n += 1;
        }
    }
}

fn action_path(a: &Action) -> String {
    match a {
        Action::Upload { path, .. }
        | Action::RemoveHere { path }
        | Action::RemoveThere { path, .. }
        | Action::Agree { path }
        | Action::Forget { path } => path.clone(),
        Action::Download { remote } | Action::Merge { remote } => remote.path.clone(),
        Action::DropDuplicate { id } => id.clone(),
    }
}

/// Refuses a sync that would remove most of the library on either side,
/// which almost always means a folder went missing rather than that the
/// learner deleted everything.
fn guard_mass_removal(state: &State, actions: &[Action]) -> Result<()> {
    let known = state.files.len();
    if known < 20 {
        return Ok(());
    }
    let here = actions
        .iter()
        .filter(|a| matches!(a, Action::RemoveHere { .. }))
        .count();
    let there = actions
        .iter()
        .filter(|a| matches!(a, Action::RemoveThere { .. }))
        .count();
    if here * 2 > known {
        return Err(Error::Refused(format!(
            "Sync stopped: it would remove {here} of {known} files from this device because they are gone from the cloud. Nothing was changed."
        )));
    }
    if there * 2 > known {
        return Err(Error::Refused(format!(
            "Sync stopped: {there} of {known} files are missing from this library folder, and syncing would remove them from the cloud. Nothing was changed."
        )));
    }
    Ok(())
}

#[derive(Debug, PartialEq)]
enum Merged {
    /// One version that holds both sides' changes.
    Combined(Vec<u8>),
    /// No way to combine: the newer one stays, the other is kept as a copy.
    KeepBoth { winner_is_mine: bool },
}

/// Combines two versions of a file that both changed since `base`.
fn merge(
    rel: &str,
    base: Option<&[u8]>,
    mine: &[u8],
    mine_ms: i64,
    theirs: &[u8],
    theirs_ms: i64,
) -> Merged {
    let mine_newer = mine_ms >= theirs_ms;
    let newer = || {
        if mine_newer {
            mine.to_vec()
        } else {
            theirs.to_vec()
        }
    };
    if rel.ends_with(".jsonl") {
        return Merged::Combined(merge_lines(mine, theirs));
    }
    if keeps_base(rel) {
        if let Some(m) = merge_minutes(base, mine, theirs) {
            return Merged::Combined(m);
        }
    }
    if rel.starts_with(&format!("{APP_DIR}/")) {
        // StudyAid's own settings for the library (topic order, graph
        // layout and so on): the newer one is the one the learner expects.
        return Merged::Combined(newer());
    }
    if rel.ends_with(".md") {
        if let Some(m) = merge_card(mine, theirs, mine_newer) {
            return Merged::Combined(m);
        }
    }
    Merged::KeepBoth {
        winner_is_mine: mine_newer,
    }
}

/// Every line of `mine`, then the lines of `theirs` that `mine` lacks.
fn merge_lines(mine: &[u8], theirs: &[u8]) -> Vec<u8> {
    let mine = String::from_utf8_lossy(mine);
    let theirs = String::from_utf8_lossy(theirs);
    let mut seen: BTreeSet<&str> = BTreeSet::new();
    let mut out = String::with_capacity(mine.len() + theirs.len());
    for line in mine.lines().chain(theirs.lines()) {
        if line.trim().is_empty() || !seen.insert(line) {
            continue;
        }
        out.push_str(line);
        out.push('\n');
    }
    out.into_bytes()
}

type MinutesFile = BTreeMap<String, crate::stats::Minutes>;

/// Study minutes per day: each device's additions since the base are added
/// up.
fn merge_minutes(base: Option<&[u8]>, mine: &[u8], theirs: &[u8]) -> Option<Vec<u8>> {
    let base: MinutesFile = match base {
        Some(b) => serde_json::from_slice(b).ok()?,
        None => MinutesFile::new(),
    };
    let mine: MinutesFile = serde_json::from_slice(mine).ok()?;
    let theirs: MinutesFile = serde_json::from_slice(theirs).ok()?;
    let days: BTreeSet<&String> = mine.keys().chain(theirs.keys()).collect();
    let mut out = MinutesFile::new();
    for day in days {
        let b = base.get(day).cloned().unwrap_or_default();
        let m = mine.get(day).cloned().unwrap_or_default();
        let t = theirs.get(day).cloned().unwrap_or_default();
        let add = |b: u32, m: u32, t: u32| (m.max(b) + t.max(b)).saturating_sub(b);
        out.insert(
            day.clone(),
            crate::stats::Minutes {
                notes: add(b.notes, m.notes, t.notes),
                practice: add(b.practice, m.practice, t.practice),
            },
        );
    }
    serde_json::to_vec_pretty(&out).ok()
}

/// Scheduling properties of a flashcard.
const SCHEDULE_KEYS: &[&str] = &["due", "interval", "ease", "reps", "lapses", "last_reviewed"];

/// A flashcard reviewed on both devices: when the card's text is the same,
/// the side with the later review wins, since its schedule already counts
/// the learner's most recent answer.
fn merge_card(mine: &[u8], theirs: &[u8], mine_newer: bool) -> Option<Vec<u8>> {
    let a = Document::parse(std::str::from_utf8(mine).ok()?).ok()?;
    let b = Document::parse(std::str::from_utf8(theirs).ok()?).ok()?;
    let is_card = |d: &Document| d.get_str("last_reviewed").is_some() || d.get_str("due").is_some();
    if !is_card(&a) && !is_card(&b) {
        return None;
    }
    let strip = |d: &Document| {
        let mut d = d.clone();
        for k in SCHEDULE_KEYS {
            d.remove(k);
        }
        d
    };
    if strip(&a) != strip(&b) {
        return None;
    }
    let key = |d: &Document| {
        (
            d.get_str("last_reviewed").unwrap_or_default(),
            d.get_u32("reps").unwrap_or(0) + d.get_u32("lapses").unwrap_or(0),
        )
    };
    let pick_mine = match key(&a).cmp(&key(&b)) {
        std::cmp::Ordering::Greater => true,
        std::cmp::Ordering::Less => false,
        std::cmp::Ordering::Equal => mine_newer,
    };
    Some(if pick_mine {
        mine.to_vec()
    } else {
        theirs.to_vec()
    })
}

/// The folder for one library's sync state, under the app's data folder.
pub fn state_dir(app_data: &Path, library_id: &str) -> PathBuf {
    let safe: String = library_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(80)
        .collect();
    app_data.join("sync").join(safe)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A cloud in memory.
    #[derive(Default)]
    struct Mem {
        files: Mutex<BTreeMap<String, (RemoteFile, Vec<u8>)>>,
        next: AtomicUsize,
    }

    impl Mem {
        fn put(&self, path: &str, data: &[u8], ms: i64) {
            self.upload(path, None, data, ms).unwrap();
        }
        fn get(&self, path: &str) -> Option<Vec<u8>> {
            let f = self.files.lock().unwrap();
            f.values()
                .find(|(r, _)| r.path == path)
                .map(|(_, d)| d.clone())
        }
        fn count(&self) -> usize {
            self.files.lock().unwrap().len()
        }
    }

    impl Remote for Mem {
        fn list(&self) -> Result<Vec<RemoteFile>> {
            Ok(self
                .files
                .lock()
                .unwrap()
                .values()
                .map(|(r, _)| r.clone())
                .collect())
        }
        fn download(&self, file: &RemoteFile) -> Result<Vec<u8>> {
            Ok(self.files.lock().unwrap()[&file.id].1.clone())
        }
        fn upload(
            &self,
            path: &str,
            existing: Option<&str>,
            data: &[u8],
            ms: i64,
        ) -> Result<RemoteFile> {
            let id = existing
                .map(str::to_string)
                .unwrap_or_else(|| format!("id{}", self.next.fetch_add(1, Ordering::SeqCst)));
            let r = RemoteFile {
                id: id.clone(),
                path: path.to_string(),
                md5: md5_hex(data),
                modified_ms: ms,
                size: data.len() as u64,
            };
            self.files
                .lock()
                .unwrap()
                .insert(id, (r.clone(), data.to_vec()));
            Ok(r)
        }
        fn delete(&self, id: &str) -> Result<()> {
            self.files.lock().unwrap().remove(id);
            Ok(())
        }
    }

    struct Device {
        _dir: tempfile::TempDir,
        vault: Vault,
        state: PathBuf,
    }

    impl Device {
        fn new() -> Device {
            let dir = tempfile::tempdir().unwrap();
            let vault = Vault::create(dir.path().join("lib")).unwrap();
            let state = dir.path().join("state");
            Device {
                _dir: dir,
                vault,
                state,
            }
        }
        fn sync(&self, remote: &Mem) -> SyncReport {
            Syncer::new(&self.vault, &self.state)
                .sync(remote, &|_, _| {})
                .unwrap()
        }
        fn write(&self, rel: &str, text: &str) {
            let p = self.vault.abs(rel).unwrap();
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, text).unwrap();
            // A distinct modified time for every write, as on a real clock
            // between two edits.
            let t = std::time::SystemTime::now() + std::time::Duration::from_millis(tick());
            let f = fs::File::options().write(true).open(&p).unwrap();
            f.set_modified(t).unwrap();
        }
        fn read(&self, rel: &str) -> Option<String> {
            fs::read_to_string(self.vault.abs(rel).unwrap()).ok()
        }
    }

    fn tick() -> u64 {
        static N: AtomicUsize = AtomicUsize::new(1);
        N.fetch_add(1000, Ordering::SeqCst) as u64
    }

    #[test]
    fn new_device_gets_everything() {
        let cloud = Mem::default();
        let a = Device::new();
        a.write("Bio/Cell.md", "cells");
        a.write("Bio/Cards/c1.md", "front\n---\nback");
        let r = a.sync(&cloud);
        assert_eq!(r.uploaded, 2);
        assert_eq!(cloud.get("Bio/Cell.md").unwrap(), b"cells");

        let b = Device::new();
        let r = b.sync(&cloud);
        assert_eq!(r.downloaded, 2);
        assert_eq!(b.read("Bio/Cell.md").unwrap(), "cells");

        // Nothing to do the second time.
        let r = b.sync(&cloud);
        assert_eq!((r.uploaded, r.downloaded), (0, 0));
    }

    #[test]
    fn edits_and_deletions_travel() {
        let cloud = Mem::default();
        let a = Device::new();
        let b = Device::new();
        a.write("N.md", "one");
        a.write("Gone.md", "bye");
        a.write("Old topic/Only.md", "x");
        a.sync(&cloud);
        b.sync(&cloud);

        b.write("N.md", "two");
        fs::remove_file(b.vault.abs("Gone.md").unwrap()).unwrap();
        fs::remove_dir_all(b.vault.abs("Old topic").unwrap()).unwrap();
        let r = b.sync(&cloud);
        assert_eq!((r.uploaded, r.removed_there), (1, 2));

        let r = a.sync(&cloud);
        assert_eq!((r.downloaded, r.removed_here), (1, 2));
        assert!(!a.vault.abs("Old topic").unwrap().exists());
        assert_eq!(a.read("N.md").unwrap(), "two");
        assert!(a.read("Gone.md").is_none());
        // The removed file went to the trash.
        let trash = a.vault.app_dir().join("trash");
        assert!(walkdir::WalkDir::new(trash)
            .into_iter()
            .flatten()
            .any(|e| e.file_name() == "Gone.md"));
    }

    #[test]
    fn note_changed_on_both_keeps_both() {
        let cloud = Mem::default();
        let a = Device::new();
        let b = Device::new();
        a.write("T/N.md", "base");
        a.sync(&cloud);
        b.sync(&cloud);
        a.write("T/N.md", "from a");
        a.sync(&cloud);
        b.write("T/N.md", "from b");
        let r = b.sync(&cloud);
        assert_eq!(r.conflicts.len(), 1);
        let copy = &r.conflicts[0];
        assert!(copy.starts_with("T/N (conflict "), "{copy}");
        let texts: BTreeSet<String> = [b.read("T/N.md").unwrap(), b.read(copy).unwrap()].into();
        assert_eq!(texts, ["from a".to_string(), "from b".to_string()].into());
        a.sync(&cloud);
        assert_eq!(a.read("T/N.md"), b.read("T/N.md"));
        assert_eq!(a.read(copy), b.read(copy));
    }

    #[test]
    fn logs_are_combined() {
        let cloud = Mem::default();
        let a = Device::new();
        let b = Device::new();
        a.write(".studyaid/reviews.jsonl", "{\"r\":1}\n");
        a.sync(&cloud);
        b.sync(&cloud);
        a.write(".studyaid/reviews.jsonl", "{\"r\":1}\n{\"r\":2}\n");
        b.write(".studyaid/reviews.jsonl", "{\"r\":1}\n{\"r\":3}\n");
        a.sync(&cloud);
        let r = b.sync(&cloud);
        assert_eq!(r.merged, 1);
        a.sync(&cloud);
        for d in [&a, &b] {
            let log = d.read(".studyaid/reviews.jsonl").unwrap();
            assert_eq!(log.lines().count(), 3, "{log}");
        }
    }

    #[test]
    fn study_minutes_add_up() {
        let cloud = Mem::default();
        let a = Device::new();
        let b = Device::new();
        let f = ".studyaid/study-time.json";
        a.write(f, r#"{"2026-12-14":{"notes":10,"practice":0}}"#);
        a.sync(&cloud);
        b.sync(&cloud);
        a.write(f, r#"{"2026-12-14":{"notes":15,"practice":0}}"#);
        b.write(f, r#"{"2026-12-14":{"notes":12,"practice":4}}"#);
        a.sync(&cloud);
        b.sync(&cloud);
        let m: MinutesFile = serde_json::from_str(&b.read(f).unwrap()).unwrap();
        assert_eq!(m["2026-12-14"].notes, 17);
        assert_eq!(m["2026-12-14"].practice, 4);
    }

    #[test]
    fn card_keeps_latest_review() {
        let cloud = Mem::default();
        let a = Device::new();
        let b = Device::new();
        let card = |day: &str, reps: u32| {
            format!("---\ndue: 2026-12-20\nreps: {reps}\nlast_reviewed: {day}\n---\nQ\n---\nA\n")
        };
        a.write("T/Cards/c.md", &card("2026-12-10", 1));
        a.sync(&cloud);
        b.sync(&cloud);
        a.write("T/Cards/c.md", &card("2026-12-14", 3));
        b.write("T/Cards/c.md", &card("2026-12-12", 2));
        a.sync(&cloud);
        let r = b.sync(&cloud);
        assert_eq!((r.merged, r.conflicts.len()), (1, 0));
        assert_eq!(b.read("T/Cards/c.md").unwrap(), card("2026-12-14", 3));
    }

    #[test]
    fn caches_and_trash_stay_home() {
        let cloud = Mem::default();
        let a = Device::new();
        a.write(".studyaid/pdf-text/x.json", "{}");
        a.write(".studyaid/trash/old/N.md", "x");
        a.write(".obsidian/workspace.json", "{}");
        a.write(".obsidian/app.json", "{}");
        a.sync(&cloud);
        assert!(cloud.get(".obsidian/app.json").is_some());
        assert!(cloud.get(".obsidian/workspace.json").is_none());
        assert!(cloud.get(".studyaid/pdf-text/x.json").is_none());
        assert!(cloud.get(".studyaid/trash/old/N.md").is_none());
    }

    #[test]
    fn refuses_to_empty_the_cloud() {
        let cloud = Mem::default();
        let a = Device::new();
        for i in 0..30 {
            a.write(&format!("T/N{i}.md"), "x");
        }
        a.sync(&cloud);
        fs::remove_dir_all(a.vault.abs("T").unwrap()).unwrap();
        let e = Syncer::new(&a.vault, &a.state)
            .sync(&cloud, &|_, _| {})
            .unwrap_err();
        assert!(e.to_string().contains("missing"), "{e}");
        assert!(cloud.count() >= 30);
    }

    #[test]
    fn duplicate_uploads_collapse() {
        let cloud = Mem::default();
        cloud.put("N.md", b"old", 1);
        cloud.put("N.md", b"new", 2);
        let a = Device::new();
        a.sync(&cloud);
        assert_eq!(a.read("N.md").unwrap(), "new");
        assert_eq!(cloud.count(), 1);
    }

    #[test]
    fn linking_two_existing_libraries_keeps_both() {
        let cloud = Mem::default();
        let a = Device::new();
        a.write("N.md", "a's");
        a.sync(&cloud);
        let b = Device::new();
        b.write("N.md", "b's");
        b.write("Only b.md", "b");
        let r = b.sync(&cloud);
        assert_eq!(r.conflicts.len(), 1);
        assert!(cloud.get("Only b.md").is_some());
    }
}
