//! Obsidian-style properties: a YAML block between `---` lines at the very
//! top of a Markdown file.
//!
//! Unknown keys are kept as they are, so properties written by Obsidian or
//! its plugins survive a round trip through StudyAid.

use serde_yaml::{Mapping, Value};

use crate::{Error, Result};

/// A Markdown document split into its properties and its body.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Document {
    pub props: Mapping,
    pub body: String,
}

impl Document {
    pub fn parse(text: &str) -> Result<Self> {
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        let Some((yaml, body)) = split(text) else {
            return Ok(Document {
                props: Mapping::new(),
                body: text.to_string(),
            });
        };
        let props = if yaml.trim().is_empty() {
            Mapping::new()
        } else {
            match serde_yaml::from_str::<Value>(yaml) {
                Ok(Value::Mapping(m)) => m,
                Ok(Value::Null) => Mapping::new(),
                Ok(_) => return Err(Error::Frontmatter("properties must be key: value pairs".into())),
                Err(e) => return Err(Error::Frontmatter(e.to_string())),
            }
        };
        Ok(Document {
            props,
            body: body.to_string(),
        })
    }

    pub fn to_markdown(&self) -> String {
        if self.props.is_empty() {
            return self.body.clone();
        }
        let yaml = serde_yaml::to_string(&self.props).unwrap_or_default();
        let mut out = String::with_capacity(yaml.len() + self.body.len() + 8);
        out.push_str("---\n");
        out.push_str(&yaml);
        if !yaml.ends_with('\n') {
            out.push('\n');
        }
        out.push_str("---\n");
        out.push_str(&self.body);
        out
    }

    pub fn get_str(&self, key: &str) -> Option<String> {
        match self.props.get(key)? {
            Value::String(s) => Some(s.clone()),
            Value::Number(n) => Some(n.to_string()),
            Value::Bool(b) => Some(b.to_string()),
            _ => None,
        }
    }

    pub fn get_f64(&self, key: &str) -> Option<f64> {
        match self.props.get(key)? {
            Value::Number(n) => n.as_f64(),
            Value::String(s) => s.trim().parse().ok(),
            _ => None,
        }
    }

    pub fn get_u32(&self, key: &str) -> Option<u32> {
        self.get_f64(key)
            .filter(|v| *v >= 0.0 && v.fract() == 0.0)
            .map(|v| v as u32)
    }

    /// A list property such as `tags` or `prerequisites`. A single string is
    /// treated as a one-item list, as Obsidian does.
    pub fn get_list(&self, key: &str) -> Vec<String> {
        match self.props.get(key) {
            Some(Value::Sequence(items)) => items
                .iter()
                .filter_map(|v| match v {
                    Value::String(s) => Some(s.clone()),
                    Value::Number(n) => Some(n.to_string()),
                    _ => None,
                })
                .collect(),
            Some(Value::String(s)) if !s.is_empty() => vec![s.clone()],
            _ => Vec::new(),
        }
    }

    pub fn set(&mut self, key: &str, value: impl Into<Value>) {
        self.props.insert(Value::String(key.to_string()), value.into());
    }

    pub fn remove(&mut self, key: &str) {
        self.props.remove(key);
    }
}

/// Splits `---\nyaml\n---\nbody` into (yaml, body).
fn split(text: &str) -> Option<(&str, &str)> {
    let rest = text
        .strip_prefix("---\n")
        .or_else(|| text.strip_prefix("---\r\n"))?;
    let mut offset = 0;
    for line in rest.split_inclusive('\n') {
        let trimmed = line.trim_end_matches(['\n', '\r']);
        if trimmed == "---" {
            let yaml = &rest[..offset];
            let body = &rest[offset + line.len()..];
            return Some((yaml, body));
        }
        offset += line.len();
    }
    // A closing line with no trailing newline at end of file.
    if rest[offset..].trim_end() == "---" {
        return Some((&rest[..offset], ""));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_frontmatter() {
        let d = Document::parse("# Hello\n\nworld").unwrap();
        assert!(d.props.is_empty());
        assert_eq!(d.body, "# Hello\n\nworld");
        assert_eq!(d.to_markdown(), "# Hello\n\nworld");
    }

    #[test]
    fn round_trip_keeps_unknown_keys() {
        let src = "---\ntags:\n  - bio/cells\ncssclasses: wide\nprerequisites:\n  - \"[[Chemistry]]\"\n---\n# Mitosis\n";
        let mut d = Document::parse(src).unwrap();
        assert_eq!(d.get_list("tags"), vec!["bio/cells"]);
        assert_eq!(d.get_list("prerequisites"), vec!["[[Chemistry]]"]);
        assert_eq!(d.body, "# Mitosis\n");
        d.set("reviewed", 3);
        let out = d.to_markdown();
        let again = Document::parse(&out).unwrap();
        assert_eq!(again.get_str("cssclasses").as_deref(), Some("wide"));
        assert_eq!(again.get_u32("reviewed"), Some(3));
        assert_eq!(again.body, "# Mitosis\n");
    }

    #[test]
    fn crlf_and_bom() {
        let d = Document::parse("\u{feff}---\r\ntitle: x\r\n---\r\nbody").unwrap();
        assert_eq!(d.get_str("title").as_deref(), Some("x"));
        assert_eq!(d.body, "body");
    }

    #[test]
    fn unterminated_block_is_body() {
        let d = Document::parse("---\nnot: closed\n").unwrap();
        assert!(d.props.is_empty());
    }

    #[test]
    fn bad_yaml_is_an_error() {
        assert!(Document::parse("---\n: : :\n  - [\n---\n").is_err());
    }

    #[test]
    fn single_string_list() {
        let d = Document::parse("---\ntags: physics\n---\n").unwrap();
        assert_eq!(d.get_list("tags"), vec!["physics"]);
    }
}
