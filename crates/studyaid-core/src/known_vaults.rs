//! Finding vaults on this computer that the user already has: the ones
//! StudyAid opened before, and the ones Obsidian knows about.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// A vault StudyAid has opened before.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentVault {
    pub path: PathBuf,
    pub name: String,
    /// RFC 3339 time it was last opened.
    pub last_opened: String,
}

/// How many recent vaults are remembered.
pub const MAX_RECENT: usize = 20;

/// Moves `path` to the front of the recent list (adding it if new).
pub fn remember(recent: &mut Vec<RecentVault>, path: &Path, name: &str, now: &str) {
    recent.retain(|r| r.path != path);
    recent.insert(
        0,
        RecentVault {
            path: path.to_path_buf(),
            name: name.to_string(),
            last_opened: now.to_string(),
        },
    );
    recent.truncate(MAX_RECENT);
}

/// Reads the vault folders listed in Obsidian's own `obsidian.json`
/// (in Obsidian's config folder), most recently used first.
pub fn obsidian_vaults_from_json(text: &str) -> Vec<PathBuf> {
    #[derive(Deserialize)]
    struct Config {
        #[serde(default)]
        vaults: std::collections::HashMap<String, Entry>,
    }
    #[derive(Deserialize)]
    struct Entry {
        path: PathBuf,
        #[serde(default)]
        ts: u64,
    }
    let Ok(config) = serde_json::from_str::<Config>(text) else {
        return Vec::new();
    };
    let mut entries: Vec<Entry> = config.vaults.into_values().collect();
    entries.sort_by(|a, b| b.ts.cmp(&a.ts).then_with(|| a.path.cmp(&b.path)));
    entries.into_iter().map(|e| e.path).collect()
}

/// Where Obsidian keeps `obsidian.json`, given the OS config folder
/// (`~/.config` on Linux, `~/Library/Application Support` on macOS,
/// `%APPDATA%` on Windows).
pub fn obsidian_config_file(config_dir: &Path) -> PathBuf {
    config_dir.join("obsidian").join("obsidian.json")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remember_moves_to_front_and_caps() {
        let mut r = Vec::new();
        for i in 0..25 {
            remember(&mut r, Path::new(&format!("/v{i}")), &format!("v{i}"), "t");
        }
        assert_eq!(r.len(), MAX_RECENT);
        assert_eq!(r[0].path, PathBuf::from("/v24"));
        remember(&mut r, Path::new("/v20"), "v20", "later");
        assert_eq!(r[0].path, PathBuf::from("/v20"));
        assert_eq!(r[0].last_opened, "later");
        assert_eq!(r.iter().filter(|v| v.path == Path::new("/v20")).count(), 1);
    }

    #[test]
    fn reads_obsidian_config() {
        let json = r#"{"vaults":{
            "a1":{"path":"/home/j/Notes","ts":100,"open":true},
            "b2":{"path":"C:\\Users\\j\\School","ts":300}
        },"frame":"hidden"}"#;
        let v = obsidian_vaults_from_json(json);
        assert_eq!(
            v,
            vec![
                PathBuf::from("C:\\Users\\j\\School"),
                PathBuf::from("/home/j/Notes")
            ]
        );
        assert!(obsidian_vaults_from_json("not json").is_empty());
        assert!(obsidian_vaults_from_json("{}").is_empty());
    }
}
