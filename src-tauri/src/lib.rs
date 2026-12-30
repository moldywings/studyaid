//! The desktop shell: exposes the core library to the UI as Tauri commands.

mod ai;
mod backups;
mod office;
mod secrets;
mod settings;
mod research;
mod tikz;
mod tutor;
mod web;

use std::path::PathBuf;
use std::sync::Mutex;

use chrono::NaiveDate;
use serde::Serialize;
use studyaid_core::ai::tasks::GeneratedQuestion;
use studyaid_core::cards::{Card, CardInput, DeckSummary, ReviewPreview};
use studyaid_core::exams::{ExamGroup, ExamRun, ExamSet};
use studyaid_core::kinds::FileKind;
use studyaid_core::known_vaults::{self, RecentVault};
use studyaid_core::questions::{Attempt, Grade, Instance, Question, QuestionInput, Response};
use studyaid_core::search::Hit;
use studyaid_core::srs::Rating;
use studyaid_core::vault::TreeNode;
use studyaid_core::weak::WeakAreas;
use studyaid_core::worksheets::{Worksheet, WorksheetItem};
use studyaid_core::projects::{Project, ProjectBrief, ProjectGrade, SpecCheck};
use studyaid_core::cad::CadMeasure;
use studyaid_core::Vault;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;

use settings::Settings;

#[derive(Default)]
pub(crate) struct AppState {
    pub(crate) vault: Mutex<Option<Vault>>,
    /// A shared topic the app was opened with, waiting for the window to ask.
    pending_pack: Mutex<Option<String>>,
}

/// The first `.studypack` file among command-line arguments.
fn pack_in_args<I: IntoIterator<Item = String>>(args: I) -> Option<String> {
    args.into_iter().skip(1).find(|a| {
        a.to_lowercase()
            .ends_with(&format!(".{}", studyaid_core::pack::PACK_EXT))
    })
}

/// Hands a shared topic to the window: kept until asked for, and announced
/// in case the window is already listening.
#[cfg(desktop)]
fn offer_pack(app: &tauri::AppHandle, path: String) {
    use tauri::Emitter;
    if let Some(state) = app.try_state::<AppState>() {
        if let Ok(mut p) = state.pending_pack.lock() {
            *p = Some(path.clone());
        }
    }
    let _ = app.emit("pack-opened", path);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// A shared topic the app was opened with, once.
#[tauri::command]
fn pending_pack(state: State<AppState>) -> CmdResult<Option<String>> {
    Ok(state.pending_pack.lock().map_err(err)?.take())
}

/// Writes a topic, with everything in it, to a shared-topic file.
#[tauri::command]
fn export_pack(
    state: State<AppState>,
    topic: String,
    dest: String,
) -> CmdResult<studyaid_core::pack::ExportResult> {
    with_vault(&state, |v| {
        v.export_pack(&topic, &PathBuf::from(&dest), today())
    })
}

/// What a shared-topic file holds.
#[tauri::command]
fn read_pack(file: String) -> CmdResult<studyaid_core::pack::PackInfo> {
    Vault::read_pack(&PathBuf::from(file)).map_err(err)
}

/// Adds a shared topic to the library inside `parent`.
#[tauri::command]
fn install_pack(state: State<AppState>, file: String, parent: String) -> CmdResult<String> {
    with_vault(&state, |v| v.install_pack(&PathBuf::from(&file), &parent))
}

pub(crate) type CmdResult<T> = Result<T, String>;

pub(crate) fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn today() -> NaiveDate {
    chrono::Local::now().date_naive()
}

pub(crate) fn with_vault<T>(
    state: &State<AppState>,
    f: impl FnOnce(&Vault) -> studyaid_core::Result<T>,
) -> CmdResult<T> {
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

/// Saves the settings the UI controls. The vault list is managed here, so
/// it is kept as stored rather than taken from the UI.
#[tauri::command]
fn save_settings(app: AppHandle, settings: Settings) -> CmdResult<()> {
    let stored = Settings::load(&app);
    Settings {
        last_vault: stored.last_vault,
        recent_vaults: stored.recent_vaults,
        ai: stored.ai,
        ..settings
    }
    .save(&app)
    .map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct KnownVault {
    path: String,
    name: String,
    /// When StudyAid last opened it; `None` for vaults only Obsidian knows.
    last_opened: Option<String>,
    /// "studyaid" or "obsidian".
    source: &'static str,
    /// False when the folder has been moved or deleted.
    exists: bool,
}

fn folder_name(path: &std::path::Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string())
}

/// Vaults the user already has: the ones opened in StudyAid before, then
/// any Obsidian vaults that aren't in that list.
#[tauri::command]
fn known_vaults(app: AppHandle) -> CmdResult<Vec<KnownVault>> {
    let settings = Settings::load(&app);
    let mut out: Vec<KnownVault> = settings
        .recent_vaults
        .iter()
        .map(|r: &RecentVault| KnownVault {
            path: r.path.display().to_string(),
            name: r.name.clone(),
            last_opened: Some(r.last_opened.clone()),
            source: "studyaid",
            exists: r.path.is_dir(),
        })
        .collect();
    if let Ok(config_dir) = app.path().config_dir() {
        let file = known_vaults::obsidian_config_file(&config_dir);
        if let Ok(text) = std::fs::read_to_string(file) {
            for path in known_vaults::obsidian_vaults_from_json(&text) {
                let seen = settings.recent_vaults.iter().any(|r| {
                    r.path == path || path.canonicalize().ok().as_deref() == Some(r.path.as_path())
                });
                if !seen && path.is_dir() {
                    out.push(KnownVault {
                        name: folder_name(&path),
                        path: path.display().to_string(),
                        last_opened: None,
                        source: "obsidian",
                        exists: true,
                    });
                }
            }
        }
    }
    Ok(out)
}

/// Removes a vault from the recent list. The folder itself isn't touched.
#[tauri::command]
fn forget_vault(app: AppHandle, path: String) -> CmdResult<()> {
    let mut settings = Settings::load(&app);
    settings
        .recent_vaults
        .retain(|r| r.path != std::path::Path::new(&path));
    settings.save(&app).map_err(err)
}

/// Opens a folder as the vault. With `create`, the folder is made first.
#[tauri::command]
fn open_vault(
    app: AppHandle,
    state: State<AppState>,
    path: String,
    create: bool,
) -> CmdResult<VaultInfo> {
    let v = if create {
        Vault::create(&path)
    } else {
        Vault::open(&path)
    }
    .map_err(err)?;
    tutor::forget_all(&app);
    let info = VaultInfo::from(&v);
    let mut settings = Settings::load(&app);
    settings.last_vault = Some(v.root().to_path_buf());
    known_vaults::remember(
        &mut settings.recent_vaults,
        v.root(),
        &v.name(),
        &chrono::Local::now().to_rfc3339(),
    );
    settings.save(&app).map_err(err)?;
    *state.vault.lock().map_err(err)? = Some(v);
    Ok(info)
}

#[tauri::command]
fn close_vault(app: AppHandle, state: State<AppState>) -> CmdResult<()> {
    tutor::forget_all(&app);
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
fn note_versions(
    state: State<AppState>,
    path: String,
) -> CmdResult<Vec<studyaid_core::history::NoteVersion>> {
    with_vault(&state, |v| v.note_versions(&path))
}

#[tauri::command]
fn read_note_version(state: State<AppState>, path: String, id: String) -> CmdResult<String> {
    with_vault(&state, |v| v.read_note_version(&path, &id))
}

#[tauri::command]
fn restore_note_version(state: State<AppState>, path: String, id: String) -> CmdResult<String> {
    with_vault(&state, |v| v.restore_note_version(&path, &id))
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

/// Moves a topic or file into another topic (or a topic to the top level
/// with `new_parent` ""), placing it before `before` in the sidebar.
#[tauri::command]
fn move_entry(
    state: State<AppState>,
    path: String,
    new_parent: String,
    before: Option<String>,
) -> CmdResult<String> {
    with_vault(&state, |v| {
        v.move_entry(&path, &new_parent, before.as_deref())
    })
}

#[tauri::command]
fn trash_entry(state: State<AppState>, path: String) -> CmdResult<String> {
    with_vault(&state, |v| v.trash(&path))
}

/// A text value sent as a header with raw file bytes (percent-encoded, as
/// headers can only hold plain ASCII).
fn header(request: &tauri::ipc::Request<'_>, key: &str) -> CmdResult<String> {
    let raw = request
        .headers()
        .get(key)
        .and_then(|v| v.to_str().ok())
        .ok_or(format!("missing {key}"))?;
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).map_err(err)?;
            out.push(u8::from_str_radix(hex, 16).map_err(err)?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(err)
}

fn body<'a>(request: &'a tauri::ipc::Request<'_>) -> CmdResult<&'a [u8]> {
    match request.body() {
        tauri::ipc::InvokeBody::Raw(data) => Ok(data),
        _ => Err("expected the file's bytes".into()),
    }
}

#[tauri::command]
fn add_file(state: State<AppState>, request: tauri::ipc::Request<'_>) -> CmdResult<String> {
    let (topic, name) = (header(&request, "topic")?, header(&request, "name")?);
    let data = body(&request)?;
    with_vault(&state, |v| v.add_file(&topic, &name, data))
}

#[tauri::command]
fn replace_file(state: State<AppState>, request: tauri::ipc::Request<'_>) -> CmdResult<String> {
    let path = header(&request, "path")?;
    let data = body(&request)?;
    with_vault(&state, |v| v.replace_file(&path, data))
}

#[tauri::command]
fn write_file(
    state: State<AppState>,
    request: tauri::ipc::Request<'_>,
) -> CmdResult<Option<String>> {
    let path = header(&request, "path")?;
    let keep_copy = header(&request, "keep-copy").is_ok_and(|v| v == "1");
    let data = body(&request)?;
    with_vault(&state, |v| v.write_file(&path, data, keep_copy))
}

#[tauri::command]
fn unread_pdfs(state: State<AppState>) -> CmdResult<Vec<String>> {
    with_vault(&state, |v| Ok(v.unread_pdfs()))
}

#[tauri::command]
fn save_pdf_text(state: State<AppState>, path: String, pages: Vec<String>) -> CmdResult<()> {
    with_vault(&state, |v| v.save_pdf_text(&path, pages))
}

#[tauri::command]
fn restore_trashed(state: State<AppState>, trashed: String, to: String) -> CmdResult<String> {
    with_vault(&state, |v| v.restore_trashed(&trashed, &to))
}

/// Sets the sidebar order of the topics inside `parent` ("" for subjects).
#[tauri::command]
fn set_order(state: State<AppState>, parent: String, names: Vec<String>) -> CmdResult<()> {
    with_vault(&state, |v| v.set_order(&parent, &names))
}

/// Copies files picked in the file dialog into a topic.
#[tauri::command]
fn import_files(
    state: State<AppState>,
    topic: String,
    files: Vec<String>,
) -> CmdResult<Vec<String>> {
    with_vault(&state, |v| {
        files
            .iter()
            .map(|f| v.import_file(&topic, &PathBuf::from(f)))
            .collect()
    })
}

/// Files a PDF as a kind of material ("textbook", "worksheet", ...), or
/// back to the app's own guess with `None`.
#[tauri::command]
fn set_file_kind(state: State<AppState>, path: String, kind: Option<String>) -> CmdResult<()> {
    let kind = match kind.as_deref() {
        None | Some("") => None,
        Some(k) => Some(FileKind::parse(k).ok_or_else(|| format!("unknown kind of file: {k}"))?),
    };
    with_vault(&state, |v| v.set_file_kind(&path, kind))
}

/// Marks a topic to show as a circle around what's inside it in the graph,
/// or as a dot again.
#[tauri::command]
fn set_topic_circle(state: State<AppState>, topic: String, on: bool) -> CmdResult<()> {
    with_vault(&state, |v| v.set_topic_circle(&topic, on))
}

/// Kinds of files that can be read before they're sorted into the library.
const SORTABLE: &[&str] = &["pdf", "md", "txt", "docx", "pptx", "png", "jpg", "jpeg", "gif", "webp"];

/// The bytes of a file picked in the file dialog, read before it's copied
/// into the library (to work out where it goes). Only study files, and not
/// huge ones.
#[tauri::command]
fn read_picked_file(path: String) -> CmdResult<tauri::ipc::Response> {
    let p = PathBuf::from(&path);
    let ext = p
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if !SORTABLE.contains(&ext.as_str()) {
        return Err(format!("{path} isn't a kind of file that can be sorted"));
    }
    let meta = std::fs::metadata(&p).map_err(err)?;
    if !meta.is_file() || meta.len() > 300 * 1024 * 1024 {
        return Err(format!("{path} is too big to read"));
    }
    std::fs::read(&p).map(tauri::ipc::Response::new).map_err(err)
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
fn list_questions(
    state: State<AppState>,
    topic: String,
    recursive: bool,
) -> CmdResult<Vec<Question>> {
    with_vault(&state, |v| v.list_questions(&topic, recursive))
}

#[tauri::command]
fn save_question(state: State<AppState>, input: QuestionInput) -> CmdResult<Question> {
    with_vault(&state, |v| v.save_question(&input, today()))
}

#[tauri::command]
fn read_question(state: State<AppState>, path: String) -> CmdResult<Question> {
    with_vault(&state, |v| v.read_question(&path))
}

#[tauri::command]
fn question_instance(state: State<AppState>, path: String, seed: u64) -> CmdResult<Instance> {
    let q = with_vault(&state, |v| v.read_question(&path))?;
    q.instance(seed)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Preview {
    instance: Instance,
    expected: String,
}

/// Shows how an unsaved question will look, or says what to fix.
#[tauri::command]
fn preview_question(question: GeneratedQuestion, seed: u64) -> CmdResult<Preview> {
    let q = Question::preview(&question);
    q.validate()?;
    Ok(Preview {
        instance: q.instance(seed)?,
        expected: q.expected(seed)?,
    })
}

#[tauri::command]
fn grade_answer(
    state: State<AppState>,
    path: String,
    seed: u64,
    response: Response,
) -> CmdResult<Grade> {
    let q = with_vault(&state, |v| v.read_question(&path))?;
    q.grade(seed, &response)
}

#[tauri::command]
fn log_attempt(state: State<AppState>, attempt: Attempt) -> CmdResult<()> {
    with_vault(&state, |v| v.log_attempt(&attempt, today()))
}

#[tauri::command]
fn forget_quiz(state: State<AppState>, quiz: String) -> CmdResult<()> {
    with_vault(&state, |v| v.forget_quiz(&quiz))
}

#[tauri::command]
fn log_chat_points(
    state: State<AppState>,
    note: String,
    points: Vec<studyaid_core::ai::chat_review::ChatPoint>,
) -> CmdResult<()> {
    with_vault(&state, |v| v.log_chat_points(&note, &points, today()))
}

#[tauri::command]
fn exam_questions(
    state: State<AppState>,
    topics: Vec<String>,
    count: usize,
    seed: u64,
) -> CmdResult<Vec<Question>> {
    with_vault(&state, |v| v.exam_questions(&topics, count, seed))
}

#[tauri::command]
fn weak_areas(state: State<AppState>, days: u32, topic: Option<String>) -> CmdResult<WeakAreas> {
    with_vault(&state, |v| {
        Ok(v.weak_areas(today(), days, topic.as_deref()))
    })
}

#[tauri::command]
fn study_stats(state: State<AppState>, days: u32) -> CmdResult<studyaid_core::stats::StudyStats> {
    with_vault(&state, |v| Ok(v.study_stats(today(), days)))
}

#[tauri::command]
fn add_sample_subject(state: State<AppState>) -> CmdResult<String> {
    with_vault(&state, |v| v.add_sample_subject(today()))
}

#[tauri::command]
fn add_study_minutes(state: State<AppState>, kind: String, minutes: u32) -> CmdResult<()> {
    with_vault(&state, |v| v.add_study_minutes(today(), &kind, minutes))
}

#[tauri::command]
fn list_exams(state: State<AppState>) -> CmdResult<Vec<ExamSet>> {
    with_vault(&state, |v| v.list_exams())
}

#[tauri::command]
fn read_exam(state: State<AppState>, path: String) -> CmdResult<ExamSet> {
    with_vault(&state, |v| v.read_exam(&path))
}

#[tauri::command]
fn create_exam(
    state: State<AppState>,
    topic: String,
    name: String,
    group: ExamGroup,
) -> CmdResult<ExamSet> {
    with_vault(&state, |v| v.create_exam(&topic, &name, group, today()))
}

// ---- Worksheets ---------------------------------------------------------------

#[tauri::command]
fn create_worksheet(
    state: State<AppState>,
    topic: String,
    name: String,
    items: Vec<WorksheetItem>,
) -> CmdResult<Worksheet> {
    with_vault(&state, |v| v.create_worksheet(&topic, &name, &items, today()))
}

#[tauri::command]
fn list_worksheets(state: State<AppState>, topic: String) -> CmdResult<Vec<Worksheet>> {
    with_vault(&state, |v| v.list_worksheets(&topic))
}

#[tauri::command]
fn read_worksheet(state: State<AppState>, path: String) -> CmdResult<Worksheet> {
    with_vault(&state, |v| v.read_worksheet(&path))
}

#[tauri::command]
fn save_worksheet_results(
    state: State<AppState>,
    path: String,
    score: f64,
    total: usize,
    results: String,
) -> CmdResult<Worksheet> {
    with_vault(&state, |v| v.save_worksheet_results(&path, score, total, &results, today()))
}

// ---- Projects -----------------------------------------------------------------

#[tauri::command]
fn create_project(state: State<AppState>, topic: String, name: String, brief: ProjectBrief) -> CmdResult<Project> {
    with_vault(&state, |v| v.create_project(&topic, &name, &brief, today()))
}

#[tauri::command]
fn list_projects(state: State<AppState>, topic: String) -> CmdResult<Vec<Project>> {
    with_vault(&state, |v| v.list_projects(&topic))
}

#[tauri::command]
fn read_project(state: State<AppState>, path: String) -> CmdResult<Project> {
    with_vault(&state, |v| v.read_project(&path))
}

#[tauri::command]
fn save_project_grade(state: State<AppState>, path: String, grade: ProjectGrade) -> CmdResult<Project> {
    with_vault(&state, |v| v.save_project_grade(&path, &grade, today()))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CadCheck {
    measure: CadMeasure,
    checks: Vec<SpecCheck>,
}

/// Measures an exported STL or STEP file in a project and checks it
/// against the project's sizes and holes.
#[tauri::command]
fn measure_cad(state: State<AppState>, project: String, path: String) -> CmdResult<CadCheck> {
    with_vault(&state, |v| {
        let p = v.read_project(&project)?;
        let bytes = v.read_bytes(&path)?;
        let name = path.rsplit('/').next().unwrap_or(&path).to_string();
        let measure = studyaid_core::cad::measure(&name, &bytes).map_err(|e| studyaid_core::Error::Refused(format!("{name}: {e}")))?;
        let checks = studyaid_core::cad::check_against(&p.brief, &measure, &name);
        Ok(CadCheck { measure, checks })
    })
}

/// Copies a vault file to a place outside the vault (such as Downloads).
#[tauri::command]
fn export_file(state: State<AppState>, path: String, dest: String) -> CmdResult<()> {
    let src = with_vault(&state, |v| v.abs(&path))?;
    if !src.is_file() {
        return Err(format!("{path} wasn't found."));
    }
    std::fs::copy(&src, PathBuf::from(&dest)).map(|_| ()).map_err(err)
}

#[tauri::command]
fn set_exam_group(state: State<AppState>, path: String, group: ExamGroup) -> CmdResult<String> {
    with_vault(&state, |v| v.set_exam_group(&path, group))
}

// ---- Graph and prerequisites -----------------------------------------------

#[tauri::command(async)]
fn graph(state: State<AppState>, with_notes: bool) -> CmdResult<studyaid_core::graph::Graph> {
    with_vault(&state, |v| v.graph(with_notes))
}

#[tauri::command]
fn look(state: State<AppState>, path: String, pages: Option<String>) -> CmdResult<String> {
    match pages.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
        // Pages asked for by name get more room than a first look.
        Some(p) => with_vault(&state, |v| v.look_with(&path, Some(p), LOOK_PAGES_CHARS)),
        None => with_vault(&state, |v| v.look(&path)),
    }
}

/// Most characters of a PDF's named pages the assistant gets at once.
const LOOK_PAGES_CHARS: usize = 30_000;

#[tauri::command]
fn graph_layout(state: State<AppState>) -> CmdResult<serde_json::Value> {
    with_vault(&state, |v| Ok(v.graph_layout()))
}

#[tauri::command]
fn save_graph_layout(state: State<AppState>, layout: serde_json::Value) -> CmdResult<()> {
    with_vault(&state, |v| v.save_graph_layout(&layout))
}

#[tauri::command]
fn topic_links(
    state: State<AppState>,
    topic: String,
) -> CmdResult<studyaid_core::links::TopicLinks> {
    with_vault(&state, |v| v.topic_links(&topic))
}

#[tauri::command]
fn set_prerequisites(
    state: State<AppState>,
    topic: String,
    prerequisites: Vec<String>,
) -> CmdResult<studyaid_core::links::TopicLinks> {
    with_vault(&state, |v| v.set_prerequisites(&topic, &prerequisites))
}

#[tauri::command]
fn prerequisite_chain(
    state: State<AppState>,
    topic: String,
    whole: bool,
) -> CmdResult<Vec<studyaid_core::links::ChainStep>> {
    with_vault(&state, |v| v.prerequisite_chain(&topic, whole))
}

#[tauri::command]
fn add_related(
    state: State<AppState>,
    topic: String,
    other: String,
) -> CmdResult<studyaid_core::links::TopicLinks> {
    with_vault(&state, |v| v.add_related(&topic, &other))
}

#[tauri::command]
fn remove_related(state: State<AppState>, topic: String, other: String) -> CmdResult<()> {
    with_vault(&state, |v| v.remove_related(&topic, &other))
}

#[tauri::command]
fn dismiss_link(state: State<AppState>, a: String, b: String) -> CmdResult<()> {
    with_vault(&state, |v| v.dismiss_link(&a, &b))
}

#[tauri::command]
fn topic_material(state: State<AppState>, topic: String) -> CmdResult<String> {
    with_vault(&state, |v| {
        v.topic_material(&topic, studyaid_core::ai::concepts::MAX_MATERIAL)
    })
}

#[tauri::command]
fn concept_map(
    state: State<AppState>,
    topic: String,
) -> CmdResult<Option<studyaid_core::ai::concepts::ConceptMap>> {
    with_vault(&state, |v| Ok(v.concept_map(&topic)))
}

#[tauri::command]
fn save_concept_map(
    state: State<AppState>,
    topic: String,
    map: studyaid_core::ai::concepts::ConceptMap,
) -> CmdResult<String> {
    with_vault(&state, |v| v.save_concept_map(&topic, &map))
}

#[tauri::command]
fn set_exam_key_exam(
    state: State<AppState>,
    path: String,
    key_exam: Option<String>,
) -> CmdResult<ExamSet> {
    with_vault(&state, |v| v.set_exam_key_exam(&path, key_exam.as_deref()))
}

#[tauri::command]
fn set_exam_graded(state: State<AppState>, path: String, graded: bool) -> CmdResult<ExamSet> {
    with_vault(&state, |v| v.set_exam_graded(&path, graded))
}

#[tauri::command]
fn set_exam_files(
    state: State<AppState>,
    path: String,
    paper: Vec<String>,
    key: Vec<String>,
) -> CmdResult<ExamSet> {
    with_vault(&state, |v| v.set_exam_files(&path, &paper, &key))
}

/// Every exam taken, newest first (generated ones and uploaded ones).
#[tauri::command]
fn exam_runs(state: State<AppState>) -> CmdResult<Vec<ExamRun>> {
    with_vault(&state, |v| Ok(v.exam_runs()))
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
    let builder = tauri::Builder::default()
        .register_uri_scheme_protocol(tutor::DEMO_SCHEME, |ctx, request| tutor::serve_demo(ctx.app_handle(), request.uri().path()));
    // Opening a shared topic while StudyAid runs starts a second copy;
    // it hands the file to the first one and quits.
    #[cfg(desktop)]
    let builder =
        builder.plugin(tauri_plugin_single_instance::init(
            |app, args, _cwd| match pack_in_args(args) {
                Some(path) => offer_pack(app, path),
                None => {
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.unminimize();
                        let _ = w.set_focus();
                    }
                }
            },
        ));
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            #[cfg(desktop)]
            {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
                app.handle().plugin(tauri_plugin_process::init())?;
            }
            // reqwest and the updater both use rustls; pick its crypto once.
            let _ = rustls::crypto::ring::default_provider().install_default();
            app.manage(AppState::default());
            if let Some(path) = pack_in_args(std::env::args()) {
                if let Ok(mut p) = app.state::<AppState>().pending_pack.lock() {
                    *p = Some(path);
                }
            }
            app.manage(ai::AiState::new());
            app.manage(tutor::TutorState::default());
            backups::start_schedule(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            startup,
            pending_pack,
            export_pack,
            read_pack,
            install_pack,
            graph,
            topic_links,
            set_prerequisites,
            prerequisite_chain,
            add_related,
            remove_related,
            dismiss_link,
            graph_layout,
            look,
            save_graph_layout,
            topic_material,
            concept_map,
            save_concept_map,
            backups::list_backups,
            study_stats,
            add_sample_subject,
            add_study_minutes,
            backups::backup_now,
            backups::restore_backup,
            backups::delete_backup,
            ai::ai_estimate_concepts,
            ai::ai_concepts,
            save_settings,
            ai::ai_status,
            ai::ai_save_settings,
            ai::ai_set_key,
            ai::ai_clear_key,
            ai::ai_list_models,
            ai::ai_test,
            ai::ai_resume,
            ai::ai_estimate_cards,
            ai::ai_estimate_assistant,
            ai::ai_assistant,
            ai::ai_cancel,
            ai::ai_estimate_annotate,
            ai::ai_annotate,
            ai::ai_estimate_review_chat,
            ai::ai_review_chat,
            ai::ai_estimate_sort_notes,
            ai::ai_sort_notes,
            ai::ai_estimate_modeled,
            ai::ai_modeled_questions,
            ai::ai_estimate_worksheet,
            ai::ai_grade_worksheet,
            ai::ai_estimate_project,
            ai::ai_write_project,
            ai::ai_estimate_project_grade,
            ai::ai_grade_project,
            ai::ai_estimate_textbook,
            ai::ai_textbook_problems,
            ai::ai_estimate_questions,
            ai::ai_generate_cards,
            ai::ai_generate_questions,
            ai::ai_grade_written,
            ai::ai_grade_photo,
            ai::ai_estimate_exam,
            ai::ai_read_exam,
            ai::ai_explain,
            ai::ai_diagram,
            ai::ai_transcribe,
            tutor::tutor_start,
            tutor::tutor_get,
            tutor::tutor_material,
            tutor::tutor_list,
            tutor::tutor_answer,
            tutor::tutor_reply,
            tutor::tutor_already_know,
            tutor::tutor_resume,
            tutor::tutor_stop,
            tutor::tutor_exit,
            tutor::tutor_side_question,
            tutor::tutor_delete,
            tutor::tutor_rendered,
            tutor::tutor_demo_problem,
            tutor::knowledge_get,
            tutor::knowledge_extract_topic,
            tutor::knowledge_delete,
            tutor::knowledge_forget_source,
            tikz::render_tikz,
            tutor::tutor_practice,
            tutor::review_overview,
            tutor::review_plan,
            tutor::tutor_review,
            tutor::tutor_rate,
            tutor::tutor_hint,
            tutor::tutor_submit_work,
            research::service_keys,
            research::service_key_set,
            research::service_key_delete,
            research::dictate_deepgram,
            tutor::tutor_prompts,
            tutor::tutor_save_prompt,
            open_vault,
            close_vault,
            known_vaults,
            forget_vault,
            tree,
            read_text,
            read_bytes,
            write_note,
            note_versions,
            read_note_version,
            restore_note_version,
            create_topic,
            create_note,
            rename_entry,
            move_entry,
            trash_entry,
            restore_trashed,
            office::office_available,
            office::office_to_pdf,
            web::web_fetch,
            web::web_fetch_bytes,
            add_file,
            replace_file,
            write_file,
            unread_pdfs,
            save_pdf_text,
            set_order,
            import_files,
            set_file_kind,
            set_topic_circle,
            read_picked_file,
            resolve_link,
            open_in_system,
            search,
            list_cards,
            save_card,
            list_questions,
            save_question,
            read_question,
            question_instance,
            preview_question,
            grade_answer,
            log_attempt,
            forget_quiz,
            log_chat_points,
            exam_questions,
            weak_areas,
            list_exams,
            read_exam,
            create_exam,
            create_worksheet,
            list_worksheets,
            read_worksheet,
            save_worksheet_results,
            create_project,
            list_projects,
            read_project,
            save_project_grade,
            measure_cad,
            export_file,
            set_exam_group,
            set_exam_files,
            set_exam_graded,
            set_exam_key_exam,
            exam_runs,
            review_card,
            review_preview,
            log_practice,
            study_queue,
            deck_summary,
        ])
        .build(tauri::generate_context!())
        .expect("error while starting StudyAid")
        .run(|_app, _event| {
            // On macOS a double-clicked file arrives as an event.
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            if let tauri::RunEvent::Opened { urls } = &_event {
                for url in urls {
                    if let Ok(path) = url.to_file_path() {
                        let path = path.to_string_lossy().to_string();
                        if pack_in_args(["".to_string(), path.clone()]).is_some() {
                            offer_pack(_app, path);
                        }
                    }
                }
            }
        });
}
