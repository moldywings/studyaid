//! Vault-relative paths.
//!
//! The UI only ever talks about paths relative to the vault root, written with
//! forward slashes. Every path coming in from the UI goes through
//! [`resolve`], which refuses anything that could escape the vault.

use std::path::{Component, Path, PathBuf};

use crate::{Error, Result};

/// Joins a vault-relative path onto the vault root, refusing absolute paths,
/// `..` and other tricks that would leave the vault.
pub fn resolve(root: &Path, rel: &str) -> Result<PathBuf> {
    let rel = rel.trim_matches('/');
    let mut out = root.to_path_buf();
    if rel.is_empty() {
        return Ok(out);
    }
    for part in rel.split('/') {
        let comp = Path::new(part).components().collect::<Vec<_>>();
        match comp.as_slice() {
            [Component::Normal(p)] => out.push(p),
            _ => return Err(Error::InvalidPath(rel.to_string())),
        }
    }
    Ok(out)
}

/// Turns an absolute path inside the vault back into a vault-relative one.
pub fn relative(root: &Path, abs: &Path) -> Option<String> {
    let rel = abs.strip_prefix(root).ok()?;
    let parts: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    Some(parts.join("/"))
}

/// Checks a single file or folder name typed by the user.
pub fn validate_name(name: &str) -> Result<String> {
    let name = name.trim();
    let bad = name.is_empty()
        || name == "."
        || name == ".."
        || name.starts_with('.')
        || name.chars().any(|c| {
            matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '#' | '^' | '[' | ']')
                || c.is_control()
        })
        || name.len() > 200;
    if bad {
        return Err(Error::InvalidName(name.to_string()));
    }
    Ok(name.to_string())
}

/// The parent of a vault-relative path ("" for top level).
pub fn parent(rel: &str) -> &str {
    match rel.trim_end_matches('/').rfind('/') {
        Some(i) => &rel[..i],
        None => "",
    }
}

/// The last part of a vault-relative path.
pub fn file_name(rel: &str) -> &str {
    let t = rel.trim_end_matches('/');
    match t.rfind('/') {
        Some(i) => &t[i + 1..],
        None => t,
    }
}

/// Joins two vault-relative paths.
pub fn join(a: &str, b: &str) -> String {
    let a = a.trim_matches('/');
    let b = b.trim_matches('/');
    if a.is_empty() {
        b.to_string()
    } else if b.is_empty() {
        a.to_string()
    } else {
        format!("{a}/{b}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_rejects_escapes() {
        let root = Path::new("/vault");
        assert!(resolve(root, "../etc/passwd").is_err());
        assert!(resolve(root, "a/../../b").is_err());
        assert!(resolve(root, "a/./b").is_err());
        assert_eq!(resolve(root, "").unwrap(), PathBuf::from("/vault"));
        assert_eq!(
            resolve(root, "Biology/Cells/note.md").unwrap(),
            PathBuf::from("/vault/Biology/Cells/note.md")
        );
    }

    #[cfg(unix)]
    #[test]
    fn resolve_rejects_absolute_parts() {
        let root = Path::new("/vault");
        // Leading slashes are trimmed, so this stays inside the vault.
        assert_eq!(resolve(root, "/etc").unwrap(), PathBuf::from("/vault/etc"));
        assert!(resolve(root, "a//b").is_err());
    }

    #[test]
    fn names() {
        assert!(validate_name("Cell Biology").is_ok());
        assert!(validate_name("Calc 1 (Fall)").is_ok());
        assert!(validate_name("").is_err());
        assert!(validate_name("a/b").is_err());
        assert!(validate_name(".hidden").is_err());
        assert!(validate_name("what?").is_err());
        assert!(validate_name("[[x]]").is_err());
    }

    #[test]
    fn parent_and_join() {
        assert_eq!(parent("a/b/c.md"), "a/b");
        assert_eq!(parent("c.md"), "");
        assert_eq!(join("", "x"), "x");
        assert_eq!(join("a/b", "x"), "a/b/x");
    }
}
