//! Exact PDF copies of PowerPoint and Word files, made by LibreOffice when
//! it's installed. Without it the app still imports the text, pictures and
//! speaker notes as a note (done in the window, `src/lib/office.ts`).

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use tauri::State;

use crate::{with_vault, AppState};

type CmdResult<T> = Result<T, String>;

/// A big deck can take a while; a stuck conversion is stopped after this.
const LIMIT: Duration = Duration::from_secs(180);

/// Finds LibreOffice's `soffice` program.
fn soffice() -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) {
        &["soffice.exe"]
    } else {
        &["soffice", "libreoffice"]
    };
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            for n in names {
                let p = dir.join(n);
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }
    let mut known: Vec<PathBuf> = vec![
        "/Applications/LibreOffice.app/Contents/MacOS/soffice".into(),
        "/usr/lib/libreoffice/program/soffice".into(),
        "/opt/libreoffice/program/soffice".into(),
        "/snap/bin/libreoffice".into(),
        "/var/lib/flatpak/exports/bin/org.libreoffice.LibreOffice".into(),
    ];
    for var in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(pf) = std::env::var_os(var) {
            known.push(PathBuf::from(pf).join("LibreOffice/program/soffice.exe"));
        }
    }
    known.into_iter().find(|p| p.is_file())
}

/// `file://` URL of a folder, as LibreOffice wants for its profile.
fn file_url(dir: &Path) -> String {
    let s = dir.to_string_lossy().replace('\\', "/");
    let s = s.trim_start_matches('/');
    let encoded: String = s
        .chars()
        .map(|c| match c {
            ' ' => "%20".to_string(),
            c => c.to_string(),
        })
        .collect();
    format!("file:///{encoded}")
}

fn convert(bin: &Path, source: &Path, work: &Path) -> Result<PathBuf, String> {
    // A profile of its own, so it works even while LibreOffice is open.
    let profile = work.join("profile");
    let out = work.join("out");
    std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    let mut cmd = Command::new(bin);
    cmd.arg(format!("-env:UserInstallation={}", file_url(&profile)))
        .args(["--headless", "--norestore", "--nologo", "--convert-to", "pdf", "--outdir"])
        .arg(&out)
        .arg(source)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("LibreOffice couldn't be started ({e})."))?;
    let started = Instant::now();
    loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(_) => break,
            None if started.elapsed() > LIMIT => {
                let _ = child.kill();
                return Err("LibreOffice took too long to convert it.".into());
            }
            None => std::thread::sleep(Duration::from_millis(200)),
        }
    }
    let stem = source
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let pdf = out.join(format!("{stem}.pdf"));
    if pdf.is_file() {
        Ok(pdf)
    } else {
        Err("LibreOffice couldn't convert it.".into())
    }
}

/// Whether LibreOffice is installed.
#[tauri::command]
pub fn office_available() -> bool {
    soffice().is_some()
}

/// Makes a PDF copy of a PowerPoint or Word file beside it. Resolves to the
/// new PDF's path, or nothing when LibreOffice isn't installed.
#[tauri::command]
pub async fn office_to_pdf(state: State<'_, AppState>, path: String) -> CmdResult<Option<String>> {
    let Some(bin) = soffice() else {
        return Ok(None);
    };
    let source = with_vault(&state, |v| v.abs(&path))?;
    let topic = studyaid_core::paths::parent(&path).to_string();
    let work = std::env::temp_dir().join(format!("studyaid-office-{}", std::process::id()))
        .join(format!("{}", chrono::Local::now().timestamp_nanos_opt().unwrap_or_default()));
    let pdf = tauri::async_runtime::spawn_blocking({
        let work = work.clone();
        move || convert(&bin, &source, &work)
    })
    .await
    .map_err(|e| e.to_string());
    let result = match pdf {
        Ok(Ok(pdf)) => std::fs::read(&pdf)
            .map_err(|e| e.to_string())
            .and_then(|bytes| {
                let name = pdf
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "converted.pdf".into());
                with_vault(&state, |v| v.add_file(&topic, &name, &bytes))
            })
            .map(Some),
        Ok(Err(e)) | Err(e) => Err(e),
    };
    let _ = std::fs::remove_dir_all(&work);
    result
}
