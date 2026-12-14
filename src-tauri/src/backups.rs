//! Automatic backups: where they live, the schedule, and the commands.
//!
//! Backups sit in the app's own data folder, one folder per vault, so they
//! survive the vault folder being deleted or damaged.

use std::path::{Path, PathBuf};
use std::time::Duration;

use studyaid_core::backup::{self, BackupInfo, BackupReason};
use studyaid_core::Vault;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::settings::Settings;
use crate::{err, AppState, CmdResult};

/// A short stable tag for a vault's folder path.
pub(crate) fn path_tag(p: &Path) -> String {
    // FNV-1a: stable across runs and versions, unlike the std hasher.
    let mut h: u64 = 0xcbf29ce484222325;
    for b in p.to_string_lossy().as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{:08x}", h as u32)
}

pub(crate) fn backup_dir(app: &AppHandle, v: &Vault) -> CmdResult<PathBuf> {
    let base = app.path().app_data_dir().map_err(err)?;
    let name: String = v
        .name()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == ' ' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .take(40)
        .collect();
    Ok(base
        .join("backups")
        .join(format!("{} {}", name.trim(), path_tag(v.root()))))
}

fn current_vault(state: &State<AppState>) -> CmdResult<Vault> {
    state
        .vault
        .lock()
        .map_err(err)?
        .clone()
        .ok_or_else(|| "No vault is open.".to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Backups {
    folder: String,
    backups: Vec<BackupInfo>,
}

#[tauri::command]
pub(crate) fn list_backups(app: AppHandle, state: State<AppState>) -> CmdResult<Backups> {
    let v = current_vault(&state)?;
    let dir = backup_dir(&app, &v)?;
    Ok(Backups {
        folder: dir.to_string_lossy().into_owned(),
        backups: backup::list_backups(&dir),
    })
}

#[tauri::command]
pub(crate) async fn backup_now(
    app: AppHandle,
    state: State<'_, AppState>,
) -> CmdResult<BackupInfo> {
    let v = current_vault(&state)?;
    let dir = backup_dir(&app, &v)?;
    tauri::async_runtime::spawn_blocking(move || v.create_backup(&dir, BackupReason::Manual))
        .await
        .map_err(err)?
        .map_err(err)
}

#[tauri::command]
pub(crate) async fn restore_backup(
    app: AppHandle,
    state: State<'_, AppState>,
    file: String,
) -> CmdResult<BackupInfo> {
    let v = current_vault(&state)?;
    let dir = backup_dir(&app, &v)?;
    let file = PathBuf::from(file);
    if file.parent() != Some(dir.as_path()) {
        return Err("That backup belongs to another library.".into());
    }
    let app2 = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Hold the vault so nothing else writes while files are swapped.
        let state = app2.state::<AppState>();
        let _guard = state.vault.lock().map_err(err)?;
        v.restore_backup(&file, &dir).map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub(crate) fn delete_backup(app: AppHandle, state: State<AppState>, file: String) -> CmdResult<()> {
    let v = current_vault(&state)?;
    let dir = backup_dir(&app, &v)?;
    backup::delete_backup(&dir, Path::new(&file)).map_err(err)
}

/// Backs up the open vault when the last backup is older than the setting
/// asks for. Checks shortly after start, then every ten minutes.
pub(crate) fn start_schedule(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(90));
        loop {
            run_if_due(&app);
            std::thread::sleep(Duration::from_secs(600));
        }
    });
}

fn run_if_due(app: &AppHandle) {
    let settings = Settings::load(app);
    if !settings.backups {
        return;
    }
    let Some(v) = app
        .state::<AppState>()
        .vault
        .lock()
        .ok()
        .and_then(|g| g.clone())
    else {
        return;
    };
    let Ok(dir) = backup_dir(app, &v) else { return };
    let every = chrono::Duration::hours(settings.backup_every_hours.clamp(1, 24 * 7) as i64);
    let newest = backup::list_backups(&dir)
        .into_iter()
        .find(|b| b.reason != BackupReason::BeforeRestore)
        .map(|b| b.at);
    if newest.is_some_and(|at| chrono::Local::now().fixed_offset() - at < every) {
        return;
    }
    if let Ok(Some(info)) = v.auto_backup(&dir, settings.backups_kept.max(1)) {
        let _ = app.emit("backup-done", info);
    }
}
