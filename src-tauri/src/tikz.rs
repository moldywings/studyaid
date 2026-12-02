//! Draws "tikz" code blocks with the learner's own LaTeX (TeX Live or
//! MiKTeX): the code goes into a standalone document, `latex` makes a DVI
//! and `dvisvgm` turns it into SVG. Shell escape stays off. Drawings are
//! kept in `.studyaid/tikz/`, named by their code, so each is made once.

use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use studyaid_core::tutor::visual::content_hash;
use tauri::State;

use crate::{err, AppState, CmdResult};

const LIMIT: Duration = Duration::from_secs(40);

fn document(code: &str) -> String {
    let body = if code.contains("\\begin{tikzpicture}") || code.contains("\\begin{circuitikz}") {
        code.to_string()
    } else {
        format!("\\begin{{tikzpicture}}\n{code}\n\\end{{tikzpicture}}")
    };
    format!(
        "\\documentclass[tikz,border=4pt]{{standalone}}\n\\usepackage{{amsmath,amssymb}}\n\\IfFileExists{{circuitikz.sty}}{{\\usepackage{{circuitikz}}}}{{}}\n\\IfFileExists{{pgfplots.sty}}{{\\usepackage{{pgfplots}}\\pgfplotsset{{compat=newest}}}}{{}}\n\\usetikzlibrary{{arrows.meta,positioning,calc,shapes,decorations.pathreplacing}}\n\\begin{{document}}\n{body}\n\\end{{document}}\n"
    )
}

fn run(dir: &Path, program: &str, args: &[&str]) -> Result<(), String> {
    let mut child = Command::new(program)
        .args(args)
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| {
            format!("TikZ drawings need LaTeX on this computer ({program} wasn't found). Install TeX Live or MiKTeX, then try again.")
        })?;
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            if status.success() {
                return Ok(());
            }
            let mut log = String::new();
            if let Ok(text) = std::fs::read_to_string(dir.join("doc.log")) {
                // LaTeX errors start with "!".
                if let Some(i) = text.find("\n!") {
                    log = text[i + 1..].lines().take(4).collect::<Vec<_>>().join(" ");
                }
            }
            return Err(if log.is_empty() {
                format!("{program} couldn't draw it.")
            } else {
                format!("LaTeX couldn't draw it: {log}")
            });
        }
        if start.elapsed() > LIMIT {
            let _ = child.kill();
            return Err("Drawing it took too long.".into());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn draw(cache: &Path, code: &str) -> Result<String, String> {
    let name = content_hash(code.as_bytes());
    let out = cache.join(format!("{name}.svg"));
    if let Ok(svg) = std::fs::read_to_string(&out) {
        return Ok(svg);
    }
    let work = std::env::temp_dir().join(format!("studyaid-tikz-{name}"));
    std::fs::create_dir_all(&work).map_err(|e| e.to_string())?;
    std::fs::write(work.join("doc.tex"), document(code)).map_err(|e| e.to_string())?;
    let result = run(
        &work,
        "latex",
        &[
            "-interaction=nonstopmode",
            "-halt-on-error",
            "-no-shell-escape",
            "doc.tex",
        ],
    )
    .and_then(|_| {
        run(
            &work,
            "dvisvgm",
            &["--no-fonts", "--exact-bbox", "-o", "doc.svg", "doc.dvi"],
        )
    })
    .and_then(|_| std::fs::read_to_string(work.join("doc.svg")).map_err(|e| e.to_string()));
    let _ = std::fs::remove_dir_all(&work);
    let svg = result?;
    let _ = std::fs::create_dir_all(cache);
    let _ = std::fs::write(&out, &svg);
    Ok(svg)
}

/// The SVG for a tikz block.
#[tauri::command]
pub async fn render_tikz(state: State<'_, AppState>, code: String) -> CmdResult<String> {
    if code.len() > 50_000 {
        return Err("This drawing is too long.".into());
    }
    let cache = {
        let v = state.vault.lock().map_err(err)?;
        v.as_ref().map(|v| v.app_dir().join("tikz"))
    }
    .unwrap_or_else(|| std::env::temp_dir().join("studyaid-tikz-cache"));
    tauri::async_runtime::spawn_blocking(move || draw(&cache, &code))
        .await
        .map_err(err)?
}
