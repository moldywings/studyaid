//! What the tutor shows besides words: figures it draws (SVG), small
//! interactive demos, and the learner's own images or PDF pages with
//! arrows, boxes and labels on them.
//!
//! Figures and marked-up images are rendered here and sent back to the
//! tutor as pictures, so it looks at what it made and fixes it before
//! moving on (render and inspect). Images shown in a lesson are copied
//! into the lesson's `Media` folder, named by their content, so the lesson
//! still shows them if the original moves.

use std::fmt::Write as _;
use std::fs;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ai::convo::{Block, Picture};
use crate::{paths, Vault};

/// The largest figure the tutor may draw, in bytes of SVG.
pub const MAX_SVG: usize = 200_000;
/// The largest demo, in bytes of HTML.
pub const MAX_DEMO: usize = 120_000;
/// Pictures sent back to the tutor are at most this wide or tall.
const INSPECT_SIZE: f32 = 1_000.0;
/// Images larger than this aren't sent to the tutor.
const MAX_PICTURE: usize = 4_500_000;
/// The folder next to a lesson's note that holds its images.
pub const MEDIA_DIR: &str = "Media";

/// A mark on an image, in a 0 to 1000 grid over the shown part (x right,
/// y down).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mark {
    /// "arrow", "box", "circle" or "label".
    pub kind: String,
    pub x: f64,
    pub y: f64,
    /// The arrow's head, or the box's far corner.
    #[serde(default)]
    pub x2: Option<f64>,
    #[serde(default)]
    pub y2: Option<f64>,
    #[serde(default)]
    pub text: String,
}

/// The shown part of an image or page, as fractions (0 to 1).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Region {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Region {
    pub fn from_value(v: &Value) -> Option<Region> {
        let f = |k: &str| v[k].as_f64();
        let r = Region {
            x: f("x")?.clamp(0.0, 1.0),
            y: f("y")?.clamp(0.0, 1.0),
            w: f("w")?.clamp(0.0, 1.0),
            h: f("h")?.clamp(0.0, 1.0),
        };
        (r.w > 0.01 && r.h > 0.01).then_some(r)
    }
}

pub fn marks_from(v: &Value) -> Result<Vec<Mark>, String> {
    let Some(list) = v.as_array() else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for m in list.iter().take(30) {
        let kind = m["kind"].as_str().unwrap_or("").to_string();
        if !["arrow", "box", "circle", "label"].contains(&kind.as_str()) {
            return Err("A mark's kind is arrow, box, circle or label.".into());
        }
        let num = |k: &str| m[k].as_f64().map(|n| n.clamp(0.0, 1000.0));
        let (Some(x), Some(y)) = (num("x"), num("y")) else {
            return Err("Each mark needs x and y (0 to 1000).".into());
        };
        let (x2, y2) = (num("x2"), num("y2"));
        if matches!(kind.as_str(), "arrow" | "box") && (x2.is_none() || y2.is_none()) {
            return Err(format!(
                "A{} {kind} needs x2 and y2.",
                if kind == "arrow" { "n" } else { "" }
            ));
        }
        out.push(Mark {
            kind,
            x,
            y,
            x2,
            y2,
            text: m["text"].as_str().unwrap_or("").trim().to_string(),
        });
    }
    Ok(out)
}

/// Checks a figure: SVG that parses and isn't too big.
pub fn check_svg(svg: &str) -> Result<(), String> {
    if svg.len() > MAX_SVG {
        return Err(format!(
            "The figure is too big (keep it under {} KB).",
            MAX_SVG / 1000
        ));
    }
    if !svg.contains("<svg") {
        return Err("The figure must be an <svg> element.".into());
    }
    resvg::usvg::Tree::from_str(svg, &options())
        .map(|_| ())
        .map_err(|e| format!("The SVG couldn't be read: {e}"))
}

fn options() -> resvg::usvg::Options<'static> {
    let mut o = resvg::usvg::Options::default();
    o.fontdb_mut().load_system_fonts();
    o
}

/// Renders SVG to a PNG at most [`INSPECT_SIZE`] across, on white.
pub fn render_png(svg: &str) -> Result<Vec<u8>, String> {
    let tree = resvg::usvg::Tree::from_str(svg, &options()).map_err(|e| e.to_string())?;
    let size = tree.size();
    let scale = (INSPECT_SIZE / size.width().max(size.height())).min(3.0);
    let w = (size.width() * scale).ceil().max(1.0) as u32;
    let h = (size.height() * scale).ceil().max(1.0) as u32;
    let mut pixmap = resvg::tiny_skia::Pixmap::new(w, h).ok_or("The figure has no size.")?;
    pixmap.fill(resvg::tiny_skia::Color::WHITE);
    resvg::render(
        &tree,
        resvg::tiny_skia::Transform::from_scale(scale, scale),
        &mut pixmap.as_mut(),
    );
    pixmap.encode_png().map_err(|e| e.to_string())
}

/// The size of a PNG, JPEG, GIF or WebP image, if it can be read.
pub fn image_size(bytes: &[u8]) -> Option<(u32, u32)> {
    let be32 = |i: usize| {
        bytes
            .get(i..i + 4)
            .map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    };
    let le16 = |i: usize| {
        bytes
            .get(i..i + 2)
            .map(|b| u16::from_le_bytes([b[0], b[1]]) as u32)
    };
    if bytes.starts_with(b"\x89PNG") {
        return Some((be32(16)?, be32(20)?));
    }
    if bytes.starts_with(b"GIF8") {
        return Some((le16(6)?, le16(8)?));
    }
    if bytes.starts_with(&[0xFF, 0xD8]) {
        let mut i = 2;
        while i + 9 < bytes.len() {
            if bytes[i] != 0xFF {
                i += 1;
                continue;
            }
            let marker = bytes[i + 1];
            let len = u16::from_be_bytes([bytes[i + 2], bytes[i + 3]]) as usize;
            if (0xC0..=0xCF).contains(&marker) && ![0xC4, 0xC8, 0xCC].contains(&marker) {
                let h = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
                let w = u16::from_be_bytes([bytes[i + 7], bytes[i + 8]]) as u32;
                return Some((w, h));
            }
            i += 2 + len;
        }
        return None;
    }
    if bytes.len() > 30 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        match &bytes[12..16] {
            b"VP8X" => {
                let w = 1 + u32::from_le_bytes([bytes[24], bytes[25], bytes[26], 0]);
                let h = 1 + u32::from_le_bytes([bytes[27], bytes[28], bytes[29], 0]);
                return Some((w, h));
            }
            b"VP8 " => return Some((le16(26)? & 0x3FFF, le16(28)? & 0x3FFF)),
            b"VP8L" => {
                let b = &bytes[21..25];
                let w = 1 + (((b[1] as u32 & 0x3F) << 8) | b[0] as u32);
                let h = 1
                    + (((b[3] as u32 & 0xF) << 10)
                        | ((b[2] as u32) << 2)
                        | ((b[1] as u32 & 0xC0) >> 6));
                return Some((w, h));
            }
            _ => {}
        }
    }
    None
}

pub fn media_type(name: &str) -> Option<&'static str> {
    match crate::vault::extension(name).as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// The marks as SVG over a `w` × `h` picture. The window draws the same
/// marks the same way.
pub fn marks_svg(marks: &[Mark], w: f64, h: f64) -> String {
    let sx = w / 1000.0;
    let sy = h / 1000.0;
    let stroke = (w.max(h) / 220.0).max(2.0);
    let font = (w.max(h) / 38.0).max(12.0);
    let mut out = String::new();
    let _ = write!(
        out,
        r##"<defs><marker id="head" markerWidth="4" markerHeight="4" refX="2.6" refY="2" orient="auto" markerUnits="strokeWidth"><path d="M0,0 L4,2 L0,4 z" fill="#e5484d"/></marker></defs>"##
    );
    for m in marks {
        let (x, y) = (m.x * sx, m.y * sy);
        let (x2, y2) = (m.x2.unwrap_or(m.x) * sx, m.y2.unwrap_or(m.y) * sy);
        match m.kind.as_str() {
            "arrow" => {
                let _ = write!(
                    out,
                    r##"<line x1="{x:.1}" y1="{y:.1}" x2="{x2:.1}" y2="{y2:.1}" stroke="#e5484d" stroke-width="{stroke:.1}" marker-end="url(#head)"/>"##
                );
            }
            "box" => {
                let _ = write!(
                    out,
                    r##"<rect x="{:.1}" y="{:.1}" width="{:.1}" height="{:.1}" fill="none" stroke="#e5484d" stroke-width="{stroke:.1}" rx="{:.1}"/>"##,
                    x.min(x2),
                    y.min(y2),
                    (x2 - x).abs(),
                    (y2 - y).abs(),
                    stroke
                );
            }
            "circle" => {
                let r =
                    m.x2.map(|x2| (x2 - m.x).abs() * sx)
                        .unwrap_or(w.min(h) / 14.0)
                        .max(stroke * 3.0);
                let _ = write!(
                    out,
                    r##"<circle cx="{x:.1}" cy="{y:.1}" r="{r:.1}" fill="none" stroke="#e5484d" stroke-width="{stroke:.1}"/>"##
                );
            }
            _ => {}
        }
        if !m.text.is_empty() {
            // Labels sit at the mark's start (an arrow's tail).
            let _ = write!(
                out,
                r##"<text x="{:.1}" y="{:.1}" font-family="Arial, Helvetica, sans-serif" font-size="{font:.1}" font-weight="bold" fill="#e5484d" stroke="#ffffff" stroke-width="{:.1}" paint-order="stroke">{}</text>"##,
                x + stroke,
                y - stroke,
                font / 5.0,
                esc(&m.text)
            );
        }
    }
    out
}

/// The image (or the shown part of it) with its marks, rendered for the
/// tutor to check.
pub fn render_marked(
    image: &[u8],
    media: &str,
    region: Option<Region>,
    marks: &[Mark],
) -> Result<Vec<u8>, String> {
    let (iw, ih) = image_size(image).ok_or("The image's size couldn't be read.")?;
    let r = region.unwrap_or(Region {
        x: 0.0,
        y: 0.0,
        w: 1.0,
        h: 1.0,
    });
    let (iw, ih) = (iw as f64, ih as f64);
    let (w, h) = (iw * r.w, ih * r.h);
    let svg = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="{w:.0}" height="{h:.0}" viewBox="0 0 {w:.1} {h:.1}"><image x="{:.1}" y="{:.1}" width="{iw:.0}" height="{ih:.0}" xlink:href="data:{media};base64,{}"/>{}</svg>"#,
        -iw * r.x,
        -ih * r.y,
        base64(image),
        marks_svg(marks, w, h)
    );
    render_png(&svg)
}

pub fn picture(png: Vec<u8>) -> Block {
    Block::Picture(Picture {
        media_type: "image/png".into(),
        data: base64(&png),
    })
}

pub fn picture_of(bytes: &[u8], media: &str) -> Option<Block> {
    (bytes.len() <= MAX_PICTURE).then(|| {
        Block::Picture(Picture {
            media_type: media.into(),
            data: base64(bytes),
        })
    })
}

/// A stable 64-bit hash (FNV-1a), for naming media by content.
pub fn content_hash(bytes: &[u8]) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// Saves an image in the lesson's media folder (once per content) and
/// gives its file name.
pub fn save_media(v: &Vault, note: &str, bytes: &[u8], ext: &str) -> Result<String, String> {
    let dir = paths::join(paths::parent(note), MEDIA_DIR);
    let name = format!("{}.{ext}", content_hash(bytes));
    let rel = paths::join(&dir, &name);
    let abs = v.abs(&rel).map_err(|e| e.to_string())?;
    if !abs.exists() {
        if let Some(parent) = abs.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::write(&abs, bytes).map_err(|e| e.to_string())?;
    }
    Ok(name)
}

/// Standard base64 with padding.
pub fn base64(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let n = (c[0] as u32) << 16
            | (*c.get(1).unwrap_or(&0) as u32) << 8
            | *c.get(2).unwrap_or(&0) as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if c.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// Checks a demo: one self-contained HTML page that loads nothing.
pub fn check_demo(html: &str) -> Result<(), String> {
    if html.len() > MAX_DEMO {
        return Err(format!(
            "The demo is too big (keep it under {} KB).",
            MAX_DEMO / 1000
        ));
    }
    if html.trim().is_empty() {
        return Err("The demo is empty.".into());
    }
    let lower = html.to_lowercase();
    for bad in [
        "<script src",
        "src=\"http",
        "src='http",
        "href=\"http",
        "@import",
        "fetch(",
        "xmlhttprequest",
        "websocket",
    ] {
        if lower.contains(bad) {
            return Err(format!(
                "Demos run with no network, so they can't load anything ({bad}…). Put all the code and styles in the page."
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn base64_round_trips() {
        for s in ["", "a", "ab", "abc", "hello world"] {
            let e = base64(s.as_bytes());
            assert_eq!(crate::ai::speech::decode_base64(&e).unwrap(), s.as_bytes());
        }
        assert_eq!(base64(b"hello"), "aGVsbG8=");
    }

    #[test]
    fn figures_render() {
        let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect x="10" y="10" width="80" height="40" fill="blue"/></svg>"#;
        check_svg(svg).unwrap();
        let png = render_png(svg).unwrap();
        assert!(png.starts_with(b"\x89PNG"));
        // Scaled up to the inspection size.
        assert_eq!(image_size(&png), Some((600, 300)));
        assert!(check_svg("<svg><rect").is_err());
        assert!(check_svg("hello").is_err());
    }

    #[test]
    fn marks_are_checked_and_drawn() {
        let m = marks_from(&json!([{"kind": "arrow", "x": 100, "y": 100, "x2": 400, "y2": 300, "text": "nucleus"}, {"kind": "circle", "x": 500, "y": 500}])).unwrap();
        assert_eq!(m.len(), 2);
        assert!(marks_from(&json!([{"kind": "arrow", "x": 1, "y": 1}])).is_err());
        assert!(marks_from(&json!([{"kind": "blob", "x": 1, "y": 1}])).is_err());
        let svg = marks_svg(&m, 200.0, 100.0);
        assert!(svg.contains("<line x1=\"20.0\" y1=\"10.0\" x2=\"80.0\" y2=\"30.0\""));
        assert!(svg.contains(">nucleus</text>"));

        // An image with marks renders for the tutor.
        let img = render_png(r#"<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="green"/></svg>"#).unwrap();
        let marked = render_marked(
            &img,
            "image/png",
            Some(Region {
                x: 0.5,
                y: 0.0,
                w: 0.5,
                h: 1.0,
            }),
            &m,
        )
        .unwrap();
        assert!(marked.starts_with(b"\x89PNG"));
        assert_eq!(image_size(&marked), Some((180, 180)));
    }

    #[test]
    fn demos_load_nothing() {
        assert!(check_demo("<input type=range><script>x=1</script>").is_ok());
        assert!(check_demo("<script src=\"https://cdn/x.js\"></script>").is_err());
        assert!(check_demo("<script>fetch('/x')</script>").is_err());
    }

    #[test]
    fn hashes_are_stable() {
        assert_eq!(content_hash(b"abc"), "e71fa2190541574b");
    }
}
