//! The desktop shell: exposes the core library to the UI as Tauri commands.

mod settings;

use std::path::PathBuf;
use std::sync::Mutex;

use chrono::NaiveDate;
use serde::Serialize;
use studyaid_core::cards::{Card, CardInput, DeckSummary, ReviewPreview};
use studyaid_core::search::Hit;
use studyaid_core::srs::Rating;
use studyaid_core::vault::TreeNode;
use studyaid_core::Vault;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;

use settings::Settings;

#[derive(Default)]
struct AppState {
    vault: Mutex<Option<Vault>>,
}

type CmdResult<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn today() -> NaiveDate {
    chrono::Local::now().date_naive()
}

fn with_vault<T>(state: &State<AppState>, f: impl FnOnce(&Vault) -> studyaid_core::Result<T>) -> CmdResult<T> {
    let guard = state.vault.lock().map_err(err)?;
    let vault = guard.as_ref().ok_or("No vault is open.")?;
    f(vault).map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VaultInfo {
    name: String,
    path: String,
}

impl From<&Vault> for VaultInfo {
    fn from(v: &Vault) -> Self {
        VaultInfo {
            name: v.name(),
            path: v.root().display().to_string(),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Startup {
    settings: Settings,
    vault: Option<VaultInfo>,
}

// ---- App and vault ------------------------------------------------------

/// Loads settings and reopens the last vault, if it still exists.
#[tauri::command]
fn startup(app: AppHandle, state: State<AppState>) -> CmdResult<Startup> {
    let settings = Settings::load(&app);
    let mut vault = None;
    if let Some(path) = &settings.last_vault {
        if let Ok(v) = Vault::open(path) {
            vault = Some(VaultInfo::from(&v));
            *state.vault.lock().map_err(err)? = Some(v);
        }
    }
    Ok(Startup { settings, vault })
}

#[tauri::command]
fn save_settings(app: AppHandle, settings: Settings) -> CmdResult<()> {
    settings.save(&app).map_err(err)
}

/// Opens a folder as the vault. With `create`, the folder is made first.
#[tauri::command]
fn open_vault(app: AppHandle, state: State<AppState>, path: String, create: bool) -> CmdResult<VaultInfo> {
    let v = if create { Vault::create(&path) } else { Vault::open(&path) }.map_err(err)?;
    let info = VaultInfo::from(&v);
    let mut settings = Settings::load(&app);
    settings.last_vault = Some(v.root().to_path_buf());
    settings.save(&app).map_err(err)?;
    *state.vault.lock().map_err(err)? = Some(v);
    Ok(info)
}

#[tauri::command]
fn close_vault(app: AppHandle, state: State<AppState>) -> CmdResult<()> {
    *state.vault.lock().map_err(err)? = None;
    let mut settings = Settings::load(&app);
    settings.last_vault = None;
    settings.save(&app).map_err(err)
}

// ---- Library ------------------------------------------------------------

#[tauri::command]
fn tree(state: State<AppState>) -> CmdResult<Vec<TreeNode>> {
    with_vault(&state, |v| v.tree())
}

#[tauri::command]
fn read_text(state: State<AppState>, path: String) -> CmdResult<String> {
    with_vault(&state, |v| v.read_text(&path))
}

/// Sends a file's raw bytes (PDFs, images) without JSON encoding.
#[tauri::command]
fn read_bytes(state: State<AppState>, path: String) -> CmdResult<tauri::ipc::Response> {
    with_vault(&state, |v| v.read_bytes(&path)).map(tauri::ipc::Response::new)
}

#[tauri::command]
fn write_note(state: State<AppState>, path: String, content: String) -> CmdResult<()> {
    with_vault(&state, |v| v.write_note(&path, &content))
}

#[tauri::command]
fn create_topic(state: State<AppState>, parent: String, name: String) -> CmdResult<String> {
    with_vault(&state, |v| v.create_topic(&parent, &name))
}

#[tauri::command]
fn create_note(state: State<AppState>, topic: String, name: String) -> CmdResult<String> {
    with_vault(&state, |v| v.create_note(&topic, &name))
}

#[tauri::command]
fn rename_entry(state: State<AppState>, path: String, new_name: String) -> CmdResult<String> {
    with_vault(&state, |v| v.rename(&path, &new_name))
}

#[tauri::command]
fn trash_entry(state: State<AppState>, path: String) -> CmdResult<String> {
    with_vault(&state, |v| v.trash(&path))
}

/// Copies files picked in the file dialog into a topic.
#[tauri::command]
fn import_files(state: State<AppState>, topic: String, files: Vec<String>) -> CmdResult<Vec<String>> {
    with_vault(&state, |v| {
        files
            .iter()
            .map(|f| v.import_file(&topic, &PathBuf::from(f)))
            .collect()
    })
}

#[tauri::command]
fn resolve_link(state: State<AppState>, target: String, from: String) -> CmdResult<Option<String>> {
    with_vault(&state, |v| Ok(v.resolve_link(&target, &from)))
}

/// Opens a vault file in the computer's default app (for file types
/// StudyAid can't show yet).
#[tauri::command]
fn open_in_system(app: AppHandle, state: State<AppState>, path: String) -> CmdResult<()> {
    let abs = with_vault(&state, |v| v.abs(&path))?;
    app.opener()
        .open_path(abs.display().to_string(), None::<&str>)
        .map_err(err)
}

#[tauri::command]
fn search(state: State<AppState>, query: String) -> CmdResult<Vec<Hit>> {
    with_vault(&state, |v| Ok(v.search(&query, 50)))
}

// ---- Flashcards ---------------------------------------------------------

#[tauri::command]
fn list_cards(state: State<AppState>, topic: String, recursive: bool) -> CmdResult<Vec<Card>> {
    with_vault(&state, |v| v.list_cards(&topic, recursive))
}

#[tauri::command]
fn save_card(state: State<AppState>, input: CardInput) -> CmdResult<Card> {
    with_vault(&state, |v| v.save_card(&input, today()))
}

#[tauri::command]
fn review_card(state: State<AppState>, path: String, rating: Rating) -> CmdResult<Card> {
    with_vault(&state, |v| v.review_card(&path, rating, today()))
}

#[tauri::command]
fn log_practice(state: State<AppState>, path: String, rating: Rating) -> CmdResult<()> {
    with_vault(&state, |v| v.log_practice(&path, rating, today()))
}

#[tauri::command]
fn review_preview(state: State<AppState>, path: String) -> CmdResult<ReviewPreview> {
    with_vault(&state, |v| v.review_preview(&path, today()))
}

#[tauri::command]
fn study_queue(state: State<AppState>, topic: String, new_limit: usize) -> CmdResult<Vec<Card>> {
    with_vault(&state, |v| v.study_queue(&topic, today(), new_limit))
}

#[tauri::command]
fn deck_summary(state: State<AppState>, topic: String) -> CmdResult<DeckSummary> {
    with_vault(&state, |v| v.deck_summary(&topic, today()))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            #[cfg(desktop)]
            {
                app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
                app.handle().plugin(tauri_plugin_process::init())?;
            }
            app.manage(AppState::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            startup,
            save_settings,
            open_vault,
            close_vault,
            tree,
            read_text,
            read_bytes,
            write_note,
            create_topic,
            create_note,
            rename_entry,
            trash_entry,
            import_files,
            resolve_link,
            open_in_system,
            search,
            list_cards,
            save_card,
            review_card,
            review_preview,
            log_practice,
            study_queue,
            deck_summary,
        ])
        .run(tauri::generate_context!())
        .expect("error while running StudyAid");
}
