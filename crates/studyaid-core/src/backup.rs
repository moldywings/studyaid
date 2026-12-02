//! Automatic backups of the whole vault.
//!
//! A backup is one zip file holding every file in the vault (StudyAid's own
//! trash and a `.git` folder aside) and a `backup.json` describing it. The
//! app keeps backups outside the vault, so losing the vault folder doesn't
//! lose them too. Restoring takes a backup of the library as it is first,
//! so a restore can itself be undone.

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use chrono::{DateTime, FixedOffset, Local};
use serde::{Deserialize, Serialize};

use crate::error::IoContext;
use crate::vault::APP_DIR;
use crate::{Error, Result, Vault};

const MANIFEST: &str = "backup.json";
const FILES: &str = "files/";
const FORMAT: u32 = 1;
const STATE: &str = "last-backup.json";
const RESTORING: &str = "restoring";
const REPLACED: &str = "replaced";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BackupReason {
    /// Taken on a schedule.
    Auto,
    /// "Back up now".
    Manual,
    /// The library as it was just before a restore.
    BeforeRestore,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    pub format: u32,
    pub vault: String,
    pub at: DateTime<FixedOffset>,
    pub reason: BackupReason,
    pub files: usize,
    /// Size of the files before packing.
    pub size: u64,
    /// Filled in when listed: where the backup is and its size on disk.
    #[serde(default)]
    pub file: String,
    #[serde(default)]
    pub bytes: u64,
}

#[derive(Serialize, Deserialize, Default, PartialEq)]
struct Fingerprint {
    files: usize,
    size: u64,
    newest: u64,
}

/// Paths a backup leaves out, and a restore leaves alone.
fn left_out(rel: &str) -> bool {
    let first = rel.split('/').next().unwrap_or("");
    if first == ".git" {
        return true;
    }
    if first == APP_DIR {
        let second = rel.split('/').nth(1).unwrap_or("");
        if second == "trash" || second == RESTORING || second.starts_with(REPLACED) {
            return true;
        }
    }
    // Half-written temporary files.
    let name = rel.rsplit('/').next().unwrap_or("");
    name.starts_with('.') && name.ends_with(".tmp")
}

/// Already-packed formats aren't worth compressing again.
fn stored(rel: &str) -> bool {
    let ext = rel.rsplit('.').next().unwrap_or("").to_lowercase();
    matches!(
        ext.as_str(),
        "pdf"
            | "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "mp4"
            | "m4v"
            | "mov"
            | "webm"
            | "mp3"
            | "m4a"
            | "ogg"
            | "zip"
            | "studypack"
            | "docx"
            | "pptx"
            | "xlsx"
            | "gz"
    )
}

fn zerr(path: &Path) -> impl Fn(zip::result::ZipError) -> Error + '_ {
    move |e| Error::Io {
        path: path.to_path_buf(),
        source: std::io::Error::other(e),
    }
}

fn damaged(file: &Path, e: impl std::fmt::Display) -> Error {
    Error::Refused(format!(
        "{} isn't a StudyAid backup, or it's damaged ({e}).",
        file.file_name()
            .map(|n| n.to_string_lossy())
            .unwrap_or_default()
    ))
}

impl Vault {
    /// Every file a backup holds, as vault-relative paths.
    fn backup_files(&self) -> Vec<(String, PathBuf, fs::Metadata)> {
        let mut out = Vec::new();
        let walker = walkdir::WalkDir::new(self.root())
            .follow_links(false)
            .into_iter()
            .filter_entry(|e| {
                self.rel(e.path())
                    .map(|r| r.is_empty() || !left_out(&r))
                    .unwrap_or(false)
            });
        for e in walker.flatten() {
            if !e.file_type().is_file() {
                continue;
            }
            let Some(rel) = self.rel(e.path()) else {
                continue;
            };
            if let Ok(meta) = e.metadata() {
                out.push((rel, e.path().to_path_buf(), meta));
            }
        }
        out.sort_by(|a, b| a.0.cmp(&b.0));
        out
    }

    fn fingerprint(files: &[(String, PathBuf, fs::Metadata)]) -> Fingerprint {
        Fingerprint {
            files: files.len(),
            size: files.iter().map(|f| f.2.len()).sum(),
            newest: files
                .iter()
                .filter_map(|f| f.2.modified().ok())
                .filter_map(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .max()
                .unwrap_or(0),
        }
    }

    /// Packs the whole vault into a new backup in `dir`.
    pub fn create_backup(&self, dir: &Path, reason: BackupReason) -> Result<BackupInfo> {
        let files = self.backup_files();
        let print = Self::fingerprint(&files);
        fs::create_dir_all(dir).at(dir)?;
        let now = Local::now();
        let mut stem = format!("StudyAid backup {}", now.format("%Y-%m-%d %H%M%S"));
        let mut n = 2;
        while dir.join(format!("{stem}.zip")).exists() {
            stem = format!("StudyAid backup {} ({n})", now.format("%Y-%m-%d %H%M%S"));
            n += 1;
        }
        let dest = dir.join(format!("{stem}.zip"));
        let tmp = dir.join(format!("{stem}.zip.part"));
        let mut info = BackupInfo {
            format: FORMAT,
            vault: self.name(),
            at: now.fixed_offset(),
            reason,
            files: 0,
            size: 0,
            file: String::new(),
            bytes: 0,
        };
        let result = (|| -> Result<()> {
            let out = fs::File::create(&tmp).at(&tmp)?;
            let mut zip = zip::ZipWriter::new(std::io::BufWriter::new(out));
            let deflate = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated)
                .large_file(true);
            let store = deflate.compression_method(zip::CompressionMethod::Stored);
            for (rel, abs, meta) in &files {
                // A file that vanished or is locked since the walk is skipped.
                let Ok(mut f) = fs::File::open(abs) else {
                    continue;
                };
                zip.start_file(
                    format!("{FILES}{rel}"),
                    if stored(rel) { store } else { deflate },
                )
                .map_err(zerr(&tmp))?;
                std::io::copy(&mut f, &mut zip).at(abs)?;
                info.files += 1;
                info.size += meta.len();
            }
            zip.start_file(MANIFEST, deflate).map_err(zerr(&tmp))?;
            zip.write_all(&serde_json::to_vec_pretty(&info).unwrap_or_default())
                .at(&tmp)?;
            zip.finish().map_err(zerr(&tmp))?.flush().at(&tmp)?;
            Ok(())
        })();
        if let Err(e) = result {
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
        fs::rename(&tmp, &dest).at(&dest)?;
        let _ = fs::write(
            dir.join(STATE),
            serde_json::to_vec(&print).unwrap_or_default(),
        );
        info.bytes = fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
        info.file = dest.to_string_lossy().into_owned();
        Ok(info)
    }

    /// The scheduled backup: skipped when nothing changed since the last
    /// one. Keeps the newest `keep` scheduled backups.
    pub fn auto_backup(&self, dir: &Path, keep: usize) -> Result<Option<BackupInfo>> {
        let print = Self::fingerprint(&self.backup_files());
        let last: Option<Fingerprint> = fs::read(dir.join(STATE))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok());
        if last.as_ref() == Some(&print) && !list_backups(dir).is_empty() {
            return Ok(None);
        }
        let info = self.create_backup(dir, BackupReason::Auto)?;
        prune(dir, keep);
        Ok(Some(info))
    }

    /// Puts the library back the way it was in `file`. The library as it is
    /// now is backed up into `dir` first; that backup is returned.
    pub fn restore_backup(&self, file: &Path, dir: &Path) -> Result<BackupInfo> {
        // Check every entry before touching anything.
        let f = fs::File::open(file).at(file)?;
        let mut zip = zip::ZipArchive::new(f).map_err(|e| damaged(file, e))?;
        read_manifest(&mut zip, file)?;
        let mut plan = Vec::new();
        for i in 0..zip.len() {
            let entry = zip.by_index(i).map_err(|e| damaged(file, e))?;
            let raw = entry
                .name()
                .map_err(|e| damaged(file, e))?
                .replace('\\', "/");
            if entry.is_dir() || raw == MANIFEST {
                continue;
            }
            let Some(rel) = raw.strip_prefix(FILES) else {
                return Err(damaged(file, format!("unexpected entry {raw}")));
            };
            let safe = entry.enclosed_name().is_some()
                && rel
                    .split('/')
                    .all(|s| !s.is_empty() && s != "." && s != "..");
            if !safe || left_out(rel) {
                return Err(damaged(file, format!("unsafe entry {raw}")));
            }
            plan.push((i, rel.to_string()));
        }

        let safety = self.create_backup(dir, BackupReason::BeforeRestore)?;

        let app = self.app_dir();
        let staging = app.join(RESTORING);
        if staging.exists() {
            fs::remove_dir_all(&staging).at(&staging)?;
        }
        fs::create_dir_all(&staging).at(&staging)?;
        let unpack = (|| -> Result<()> {
            for (i, rel) in &plan {
                let mut entry = zip.by_index(*i).map_err(|e| damaged(file, e))?;
                let to = staging.join(rel);
                if let Some(parent) = to.parent() {
                    fs::create_dir_all(parent).at(parent)?;
                }
                let mut out = fs::File::create(&to).at(&to)?;
                std::io::copy(&mut entry, &mut out).at(&to)?;
            }
            Ok(())
        })();
        if let Err(e) = unpack {
            let _ = fs::remove_dir_all(&staging);
            return Err(e);
        }

        // Move what's there now aside, then the backup's files in.
        let aside = app.join(format!(
            "{REPLACED}-{}",
            Local::now().format("%Y%m%d%H%M%S")
        ));
        fs::create_dir_all(&aside).at(&aside)?;
        let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
        let swap = (|| -> Result<()> {
            for (from, to) in self.top_level_items(&aside)? {
                fs::rename(&from, &to).at(&from)?;
                moved.push((from, to));
            }
            for (rel, from) in staged_items(&staging)? {
                let to = self.root().join(&rel);
                if let Some(parent) = to.parent() {
                    fs::create_dir_all(parent).at(parent)?;
                }
                fs::rename(&from, &to).at(&from)?;
            }
            Ok(())
        })();
        if let Err(e) = swap {
            // Put back what was moved aside; the backup taken above has it too.
            for (orig, now) in moved.iter().rev() {
                if !orig.exists() {
                    let _ = fs::rename(now, orig);
                }
            }
            let _ = fs::remove_dir_all(&staging);
            return Err(e);
        }
        let _ = fs::remove_dir_all(&staging);
        let _ = fs::remove_dir_all(&aside);
        Ok(safety)
    }

    /// The vault's own items that a restore replaces, each paired with where
    /// it's moved aside to: everything at the top, and inside the app folder
    /// everything but the trash and restore work.
    fn top_level_items(&self, aside: &Path) -> Result<Vec<(PathBuf, PathBuf)>> {
        let mut out = Vec::new();
        for e in fs::read_dir(self.root()).at(self.root())?.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name == APP_DIR || left_out(&name) {
                continue;
            }
            out.push((e.path(), aside.join(&name)));
        }
        let app = self.app_dir();
        if app.is_dir() {
            fs::create_dir_all(aside.join(APP_DIR)).at(aside)?;
            for e in fs::read_dir(&app).at(&app)?.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                if left_out(&format!("{APP_DIR}/{name}")) {
                    continue;
                }
                out.push((e.path(), aside.join(APP_DIR).join(&name)));
            }
        }
        Ok(out)
    }
}

/// What to move out of the staging folder: its top-level items, and the
/// app folder's items one by one (the app folder itself stays in place).
fn staged_items(staging: &Path) -> Result<Vec<(String, PathBuf)>> {
    let mut out = Vec::new();
    for e in fs::read_dir(staging).at(staging)?.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name == APP_DIR {
            for inner in fs::read_dir(e.path()).at(e.path())?.flatten() {
                let n = inner.file_name().to_string_lossy().into_owned();
                out.push((format!("{APP_DIR}/{n}"), inner.path()));
            }
        } else {
            out.push((name, e.path()));
        }
    }
    Ok(out)
}

fn read_manifest(zip: &mut zip::ZipArchive<fs::File>, file: &Path) -> Result<BackupInfo> {
    let mut text = String::new();
    zip.by_name(MANIFEST)
        .map_err(|e| damaged(file, e))?
        .take(1 << 20)
        .read_to_string(&mut text)
        .at(file)?;
    let info: BackupInfo = serde_json::from_str(&text).map_err(|e| damaged(file, e))?;
    if info.format > FORMAT {
        return Err(Error::Refused(
            "This backup was made by a newer version of StudyAid. Update StudyAid to restore it."
                .into(),
        ));
    }
    Ok(info)
}

/// The backups in `dir`, newest first.
pub fn list_backups(dir: &Path) -> Vec<BackupInfo> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out: Vec<BackupInfo> = entries
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "zip"))
        .filter_map(|e| {
            let path = e.path();
            let f = fs::File::open(&path).ok()?;
            let mut zip = zip::ZipArchive::new(f).ok()?;
            let mut info = read_manifest(&mut zip, &path).ok()?;
            info.file = path.to_string_lossy().into_owned();
            info.bytes = e.metadata().map(|m| m.len()).unwrap_or(0);
            Some(info)
        })
        .collect();
    out.sort_by_key(|b| std::cmp::Reverse(b.at));
    out
}

/// Keeps the newest `keep` scheduled backups and the newest five others.
pub fn prune(dir: &Path, keep: usize) {
    let all = list_backups(dir);
    let (auto, other): (Vec<_>, Vec<_>) = all.iter().partition(|b| b.reason == BackupReason::Auto);
    for b in auto.iter().skip(keep.max(1)).chain(other.iter().skip(5)) {
        let _ = fs::remove_file(&b.file);
    }
}

/// Deletes one backup file in `dir`.
pub fn delete_backup(dir: &Path, file: &Path) -> Result<()> {
    let inside = file
        .parent()
        .zip(dir.canonicalize().ok())
        .and_then(|(p, d)| p.canonicalize().ok().map(|p| p == d))
        .unwrap_or(false);
    if !inside || file.extension().is_none_or(|x| x != "zip") {
        return Err(Error::InvalidPath(file.to_string_lossy().into_owned()));
    }
    fs::remove_file(file).at(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backs_up_and_restores() {
        let tmp = tempfile::tempdir().unwrap();
        let backups = tempfile::tempdir().unwrap();
        let v = Vault::create(tmp.path().join("Vault")).unwrap();
        let t = v.create_topic("", "Bio").unwrap();
        v.write_note(&format!("{t}/Cells.md"), "# Cells\n\nMitochondria")
            .unwrap();
        fs::write(v.app_dir().join("reviews.jsonl"), "{\"a\":1}\n").unwrap();
        fs::create_dir_all(v.app_dir().join("trash")).unwrap();
        fs::write(v.app_dir().join("trash").join("old.md"), "gone").unwrap();

        let first = v.auto_backup(backups.path(), 3).unwrap().unwrap();
        assert!(first.files >= 3);
        // Nothing changed: no new backup.
        assert!(v.auto_backup(backups.path(), 3).unwrap().is_none());

        // Change things, then restore.
        v.write_note(&format!("{t}/Cells.md"), "# Cells\n\nRibosomes")
            .unwrap();
        v.create_topic("", "Chem").unwrap();
        fs::write(v.app_dir().join("reviews.jsonl"), "{\"a\":1}\n{\"b\":2}\n").unwrap();
        let safety = v
            .restore_backup(Path::new(&first.file), backups.path())
            .unwrap();
        assert_eq!(safety.reason, BackupReason::BeforeRestore);
        assert_eq!(
            v.read_text("Bio/Cells.md").unwrap(),
            "# Cells\n\nMitochondria"
        );
        assert!(!v.exists("Chem"));
        assert_eq!(
            fs::read_to_string(v.app_dir().join("reviews.jsonl")).unwrap(),
            "{\"a\":1}\n"
        );
        // The trash wasn't in the backup and is left alone.
        assert!(v.app_dir().join("trash").join("old.md").exists());
        assert!(!v.app_dir().join(RESTORING).exists());

        // The safety backup undoes the restore.
        v.restore_backup(Path::new(&safety.file), backups.path())
            .unwrap();
        assert!(v.exists("Chem"));
        assert_eq!(list_backups(backups.path()).len(), 3);

        // Pruning keeps the newest scheduled ones.
        prune(backups.path(), 1);
        assert_eq!(list_backups(backups.path()).len(), 3);
        delete_backup(backups.path(), Path::new(&first.file)).unwrap();
        assert_eq!(list_backups(backups.path()).len(), 2);
        assert!(delete_backup(backups.path(), &tmp.path().join("Vault/Bio/Cells.md")).is_err());
    }
}
