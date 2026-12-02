//! Runs tutor lessons. The core decides what happens next; this file sends
//! the requests (streaming the tutor's words to the window as they come),
//! keeps the spending guard and record in the loop, and saves the lesson
//! after every step.
//!
//! A lesson that's open stays in memory, so the window can steer it or
//! stop it while a request is on its way. One runner works on a lesson at
//! a time, and at most [`MAX_RUNNING`] lessons run at once.

use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use studyaid_core::ai::convo::{self, ConvoRequest, ConvoResponse, Message, Stream, Usage};
use studyaid_core::ai::ledger::UsageRecord;
use studyaid_core::ai::pricing::{estimate_tokens, Price};
use studyaid_core::ai::provider::{describe_error, is_retryable, ProviderKind};
use studyaid_core::ai::tasks::Tier;
use studyaid_core::tutor::{
    self, prompts, Answer, Entry, Lesson, LessonInfo, LessonStats, Next, Phase, PlanStep,
    RequestOptions, SideQuestion, Status,
};
use studyaid_core::Vault;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::ai::{self, AiState, Route};
use crate::settings::{AiSettings, Settings};
use crate::{err, AppState, CmdResult};

const MAX_RUNNING: usize = 3;
/// Automatic retries of a failed request.
const MAX_RETRIES: u32 = 2;
/// How long to wait when the guard says requests are coming too fast.
const TOO_FAST_WAIT: Duration = Duration::from_secs(10);
const TOO_FAST_TRIES: u32 = 6;

type Shared = Arc<Mutex<Lesson>>;

#[derive(Default)]
pub struct TutorState {
    /// Open lessons by id.
    lessons: Mutex<HashMap<String, Shared>>,
    /// Lessons being worked on, with their stop flags.
    running: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl TutorState {
    fn is_running(&self, id: &str) -> bool {
        self.running
            .lock()
            .map(|r| r.contains_key(id))
            .unwrap_or(false)
    }
}

/// The lesson as the window shows it: no conversation, and no committed
/// answers for a question that's still open.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LessonView {
    id: String,
    note: String,
    topic: String,
    goal: String,
    phase: Phase,
    status: Status,
    running: bool,
    transcript: Vec<Entry>,
    plan: Vec<PlanStep>,
    side_questions: Vec<SideQuestion>,
    steers: Vec<String>,
    summary: String,
    stats: LessonStats,
    sources: Vec<String>,
    /// The tutor's words so far in the request on its way.
    draft: String,
}

fn view(l: &Lesson, running: bool, draft: &str) -> LessonView {
    let mut transcript = l.transcript.clone();
    for e in &mut transcript {
        if let Entry::Question(q) = e {
            if q.answer.is_none() {
                q.correct = None;
                q.model_answer.clear();
                q.why.clear();
            }
        }
    }
    LessonView {
        id: l.id.clone(),
        note: l.note.clone(),
        topic: l.topic.clone(),
        goal: l.goal.clone(),
        phase: l.phase,
        status: l.status.clone(),
        running,
        transcript,
        plan: l.plan.clone(),
        side_questions: l.side_questions.clone(),
        steers: l.steers.clone(),
        summary: l.summary.clone(),
        stats: l.stats.clone(),
        sources: l.sources.clone(),
        draft: draft.to_string(),
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Delta {
    id: String,
    text: String,
}

fn vault(app: &AppHandle) -> CmdResult<Vault> {
    let state = app.state::<AppState>();
    let guard = state.vault.lock().map_err(err)?;
    guard.clone().ok_or_else(|| "No vault is open.".to_string())
}

/// The open lesson for a note, loaded if needed.
fn open(app: &AppHandle, note: &str) -> CmdResult<Shared> {
    let v = vault(app)?;
    let fresh = v.load_lesson(note).map_err(err)?;
    let tutor = app.state::<TutorState>();
    let mut lessons = tutor.lessons.lock().map_err(err)?;
    if let Some(l) = lessons.get(&fresh.id) {
        // The note may have moved since it was opened.
        if let Ok(mut l) = l.lock() {
            l.note = fresh.note;
            l.topic = fresh.topic;
        }
        return Ok(l.clone());
    }
    let mut fresh = fresh;
    if fresh.status == Status::Working && !tutor.is_running(&fresh.id) {
        fresh.status = Status::Interrupted;
    }
    let id = fresh.id.clone();
    let shared = Arc::new(Mutex::new(fresh));
    lessons.insert(id, shared.clone());
    Ok(shared)
}

fn current_view(app: &AppHandle, l: &Shared) -> CmdResult<LessonView> {
    let l = l.lock().map_err(err)?;
    let running = app.state::<TutorState>().is_running(&l.id);
    Ok(view(&l, running, ""))
}

fn save_and_emit(app: &AppHandle, l: &Lesson, draft: &str) {
    if let Ok(v) = vault(app) {
        if let Err(e) = v.save_lesson(l) {
            let _ = app.emit("lesson-error", format!("The lesson couldn't be saved: {e}"));
        }
    }
    let running = app.state::<TutorState>().is_running(&l.id);
    let _ = app.emit("lesson-updated", view(l, running, draft));
}

/// The route for the tutor: its own model if one is chosen.
/// `which` is "fast", "smart", empty (the default tier) or a model's id.
fn tutor_route(ai: &AiSettings, which: &str, default: Tier) -> CmdResult<Route> {
    match which.trim() {
        "" => ai::route(ai, default),
        "fast" => ai::route(ai, Tier::Fast),
        "smart" => ai::route(ai, Tier::Smart),
        model => {
            let mut r = ai::route(ai, default)?;
            r.model = model.to_string();
            r.price = ai::price_for(ai, r.kind, &r.model);
            Ok(r)
        }
    }
}

fn options(v: &Vault, s: &Settings) -> RequestOptions {
    let t = &s.ai.tutor;
    RequestOptions {
        system: v.tutor_prompt(prompts::TUTOR),
        max_tokens: t.max_tokens.clamp(1024, 32_000),
        effort: t.effort,
        cache: t.cache,
        quiz_style: t.quiz_style.clone(),
    }
}

/// The most a request could cost: all its input at the cache-write rate.
fn worst_case(kind: ProviderKind, price: &Price, req: &ConvoRequest) -> u64 {
    let input = convo::input_estimate(req);
    let write = if kind == ProviderKind::Anthropic {
        input + input / 4
    } else {
        input
    };
    price.cost(write, kind.output_allowance(req.max_tokens))
}

fn fingerprint(id: &str, req: &ConvoRequest, attempt: u32) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    id.hash(&mut h);
    req.messages.len().hash(&mut h);
    serde_json::to_string(&req.messages.last())
        .unwrap_or_default()
        .hash(&mut h);
    attempt.hash(&mut h);
    h.finish()
}

enum CallError {
    /// Stopped by the learner.
    Stopped,
    Failed(String),
}

/// Sends one request with the guard, the record and retries. `on_text`
/// gets the visible text as it streams in.
#[allow(clippy::too_many_arguments)]
async fn call(
    app: &AppHandle,
    id: &str,
    task: &str,
    route: &Route,
    mut req: ConvoRequest,
    stop: &AtomicBool,
    mut on_text: impl FnMut(&str),
) -> Result<(ConvoResponse, u64), CallError> {
    let state = app.state::<AiState>();
    let ledger = ai::ledger(app).map_err(CallError::Failed)?;
    let price = route.price.ok_or_else(|| {
        CallError::Failed(format!(
            "StudyAid doesn't know what {} costs yet. Enter its price in Settings, so your spending cap can be enforced.",
            route.model
        ))
    })?;
    // Ollama streams well too, but some local servers don't.
    req.stream = req.stream && route.kind != ProviderKind::Ollama;
    let mut last_error = String::new();
    let mut too_fast = 0;
    let mut attempt = 0;
    while attempt <= MAX_RETRIES {
        if stop.load(Ordering::SeqCst) {
            return Err(CallError::Stopped);
        }
        let settings = Settings::load(app);
        let max_cost = worst_case(route.kind, &price, &req);
        let admitted = {
            let mut g = state
                .guard
                .lock()
                .map_err(|e| CallError::Failed(e.to_string()))?;
            g.admit(
                max_cost,
                fingerprint(id, &req, attempt),
                ledger.spent(ai::today()),
                ai::limits(&settings.ai),
                state.now_ms(),
            )
        };
        let ticket = match admitted {
            Ok(t) => t,
            Err(studyaid_core::ai::guard::Blocked::TooFast) if too_fast < TOO_FAST_TRIES => {
                too_fast += 1;
                ai::tokio_sleep(TOO_FAST_WAIT).await;
                continue;
            }
            Err(b) => return Err(CallError::Failed(b.to_string())),
        };

        let http_req = convo::build(route.kind, &route.base_url, &route.key, &route.model, &req);
        let outcome = send(
            &state.http,
            &http_req,
            route.kind,
            req.stream,
            stop,
            &mut on_text,
        )
        .await;

        // Record what was used before releasing the reservation.
        let used: Option<Usage> = match &outcome {
            Ok(r) => Some(r.usage),
            // Stopped part way: the provider may still bill for it, so
            // count the input and what had arrived.
            Err(Sent::Stopped { streamed }) => Some(Usage {
                input: convo::input_estimate(&req),
                output: estimate_tokens(streamed),
                ..Default::default()
            }),
            Err(_) => None,
        };
        let mut cost = 0;
        if let Some(u) = used {
            cost = u.cost(route.kind, &price);
            let record = UsageRecord {
                at: chrono::Local::now().fixed_offset(),
                provider: route.kind.id().into(),
                model: route.model.clone(),
                task: task.into(),
                input_tokens: u.total_input(),
                output_tokens: u.output,
                cost_micros: cost,
            };
            if let Err(e) = ledger.append(&record) {
                if let Ok(mut g) = state.guard.lock() {
                    g.pause(format!("the spending record couldn't be saved ({e})."));
                }
            }
        }
        if let Ok(mut g) = state.guard.lock() {
            g.finish(ticket);
        }
        match outcome {
            Ok(r) => return Ok((r, cost)),
            Err(Sent::Stopped { .. }) => return Err(CallError::Stopped),
            Err(Sent::Failed { error, retry }) => {
                last_error = error;
                if !retry {
                    break;
                }
            }
        }
        attempt += 1;
        if attempt <= MAX_RETRIES {
            ai::tokio_sleep(Duration::from_millis(1000 * (1 << attempt))).await;
        }
    }
    Err(CallError::Failed(last_error))
}

enum Sent {
    Stopped { streamed: String },
    Failed { error: String, retry: bool },
}

async fn send(
    http: &reqwest::Client,
    r: &studyaid_core::ai::provider::HttpRequest,
    kind: ProviderKind,
    stream: bool,
    stop: &AtomicBool,
    on_text: &mut impl FnMut(&str),
) -> Result<ConvoResponse, Sent> {
    let failed = |error: String, retry: bool| Sent::Failed { error, retry };
    let mut b = http.post(&r.url).timeout(Duration::from_secs(600));
    for (k, v) in &r.headers {
        b = b.header(k, v);
    }
    if let Some(body) = &r.body {
        b = b.json(body);
    }
    let mut resp = b.send().await.map_err(|e| {
        if e.is_timeout() {
            failed("The provider took too long to answer.".into(), true)
        } else if e.is_connect() {
            failed(
                "Couldn't reach the provider. Check your internet connection (or that Ollama is running).".into(),
                true,
            )
        } else {
            failed(format!("The request failed: {e}"), true)
        }
    })?;
    let status = resp.status().as_u16();
    if status != 200 {
        let body = resp.text().await.unwrap_or_default();
        return Err(failed(
            describe_error(kind, status, &body),
            is_retryable(status),
        ));
    }
    if !stream {
        let body = resp.text().await.map_err(|e| failed(e.to_string(), true))?;
        let v: serde_json::Value = serde_json::from_str(&body)
            .map_err(|_| failed("The provider's answer couldn't be read.".into(), true))?;
        let r = convo::parse(kind, &v).map_err(|e| failed(e, false))?;
        on_text(&r.text());
        return Ok(r);
    }
    let mut s = Stream::new(kind);
    let mut pending: Vec<u8> = Vec::new();
    let mut streamed = String::new();
    loop {
        if stop.load(Ordering::SeqCst) {
            return Err(Sent::Stopped { streamed });
        }
        let chunk = resp
            .chunk()
            .await
            .map_err(|e| failed(format!("The answer stopped arriving: {e}"), true))?;
        let Some(chunk) = chunk else { break };
        pending.extend_from_slice(&chunk);
        while let Some(i) = pending.iter().position(|&c| c == b'\n') {
            let line: Vec<u8> = pending.drain(..=i).collect();
            let line = String::from_utf8_lossy(&line);
            let text = s.feed(line.trim_end_matches('\n'));
            if !text.is_empty() {
                streamed.push_str(&text);
                on_text(&text);
            }
        }
    }
    if !pending.is_empty() {
        let line = String::from_utf8_lossy(&pending).to_string();
        let text = s.feed(&line);
        if !text.is_empty() {
            on_text(&text);
        }
    }
    s.finish().map_err(|e| failed(e, true))
}

/// Starts the runner for a lesson unless it's already running.
fn start(app: &AppHandle, shared: Shared) -> CmdResult<()> {
    let id = shared.lock().map_err(err)?.id.clone();
    let tutor = app.state::<TutorState>();
    let stop = {
        let mut running = tutor.running.lock().map_err(err)?;
        if running.contains_key(&id) {
            return Ok(());
        }
        if running.len() >= MAX_RUNNING {
            return Err(format!(
                "{MAX_RUNNING} lessons are already working. Wait for one to finish its turn."
            ));
        }
        let stop = Arc::new(AtomicBool::new(false));
        running.insert(id.clone(), stop.clone());
        stop
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        run(&app, &shared, &stop).await;
        if let Ok(mut r) = app.state::<TutorState>().running.lock() {
            r.remove(&id);
        }
        if let Ok(l) = shared.lock() {
            save_and_emit(&app, &l, "");
        }
    });
    Ok(())
}

/// Works on a lesson until it waits for the learner.
async fn run(app: &AppHandle, shared: &Shared, stop: &AtomicBool) {
    let fail = |error: String| {
        if let Ok(mut l) = shared.lock() {
            l.transcript.push(Entry::Error {
                text: error.clone(),
            });
            l.status = Status::Failed { error };
        }
    };
    loop {
        let Ok(v) = vault(app) else { return };
        let settings = Settings::load(app);
        let t = settings.ai.tutor.clone();
        let route = match tutor_route(&settings.ai, &t.model, Tier::Smart) {
            Ok(r) => r,
            Err(e) => return fail(e),
        };
        let limit = tutor::context_limit(&route.model);
        // Condense first when the lesson has grown long.
        let condense = {
            let Ok(l) = shared.lock() else { return };
            if stop.load(Ordering::SeqCst) {
                drop(l);
                if let Ok(mut l) = shared.lock() {
                    l.status = Status::Stopped;
                }
                return;
            }
            if !l.ready_to_send() {
                return;
            }
            let after = t
                .condense_after
                .clamp(8_000, limit.saturating_sub(16_000).max(8_000));
            if l.needs_condensing(after) {
                l.condense_request(&v.tutor_prompt(prompts::CONDENSE), 3_000)
            } else {
                None
            }
        };
        if let Some((req, cut)) = condense {
            let id = shared.lock().map(|l| l.id.clone()).unwrap_or_default();
            let side = tutor_route(&settings.ai, &t.side_model, Tier::Fast);
            let r = match side {
                Ok(r) => r,
                Err(e) => return fail(e),
            };
            match call(app, &id, "tutor", &r, req, stop, |_| {}).await {
                Ok((resp, cost)) => {
                    let Ok(mut l) = shared.lock() else { return };
                    l.count(&resp.usage, cost, tutor::context_limit(&r.model));
                    // Its size isn't the lesson's.
                    l.stats.calls -= 1;
                    let old = l.condense(cut, &resp.text());
                    let _ = v.archive_lesson_messages(&l.id, &old);
                    l.transcript.push(Entry::Activity {
                        text: "Condensed the earlier part of the lesson to keep it short".into(),
                    });
                    save_and_emit(app, &l, "");
                }
                Err(CallError::Stopped) => {
                    if let Ok(mut l) = shared.lock() {
                        l.status = Status::Stopped;
                    }
                    return;
                }
                // Not condensing is better than not going on.
                Err(CallError::Failed(_)) => {}
            }
        }

        let (id, req) = {
            let Ok(mut l) = shared.lock() else { return };
            l.status = Status::Working;
            save_and_emit(app, &l, "");
            (l.id.clone(), l.request(&options(&v, &settings)))
        };
        let mut draft = String::new();
        let result = call(app, &id, "tutor", &route, req, stop, |text| {
            draft.push_str(text);
            let _ = app.emit(
                "lesson-delta",
                Delta {
                    id: id.clone(),
                    text: text.to_string(),
                },
            );
        })
        .await;
        let next = {
            let Ok(mut l) = shared.lock() else { return };
            match result {
                Ok((resp, cost)) => {
                    l.count(&resp.usage, cost, limit);
                    let next = l.apply(&v, resp, ai::today());
                    save_and_emit(app, &l, "");
                    next
                }
                Err(CallError::Stopped) => {
                    if !draft.trim().is_empty() {
                        l.transcript.push(Entry::Tutor {
                            text: format!("{} *(stopped)*", draft.trim()),
                        });
                    }
                    l.status = Status::Stopped;
                    return;
                }
                Err(CallError::Failed(e)) => {
                    drop(l);
                    return fail(e);
                }
            }
        };
        if next != Next::Continue {
            return;
        }
    }
}

// ---- Commands -----------------------------------------------------------

#[tauri::command]
pub fn tutor_start(
    app: AppHandle,
    topic: String,
    goal: String,
    sources: Option<Vec<String>>,
) -> CmdResult<LessonView> {
    let v = vault(&app)?;
    let l = match sources {
        Some(s) => v.create_lesson_from(&topic, &goal, &s),
        None => v.create_lesson(&topic, &goal),
    }
    .map_err(err)?;
    let shared = open(&app, &l.note)?;
    // A new lesson waits for nothing.
    shared.lock().map_err(err)?.status = Status::Working;
    start(&app, shared.clone())?;
    current_view(&app, &shared)
}

/// What a topic has to teach from.
#[tauri::command]
pub fn tutor_material(
    state: State<AppState>,
    topic: String,
) -> CmdResult<Vec<studyaid_core::look::Material>> {
    crate::with_vault(&state, |v| Ok(v.material(&topic)))
}

#[tauri::command]
pub fn tutor_get(app: AppHandle, note: String) -> CmdResult<LessonView> {
    let shared = open(&app, &note)?;
    current_view(&app, &shared)
}

#[tauri::command]
pub fn tutor_list(state: State<AppState>, topic: String) -> CmdResult<Vec<LessonInfo>> {
    crate::with_vault(&state, |v| Ok(tutor::list_lessons(v, &topic)))
}

/// Applies a change from the learner, saves, and lets the tutor go on.
fn learner_turn(
    app: &AppHandle,
    note: &str,
    f: impl FnOnce(&mut Lesson) -> studyaid_core::Result<()>,
) -> CmdResult<LessonView> {
    let shared = open(app, note)?;
    let go = {
        let mut l = shared.lock().map_err(err)?;
        f(&mut l).map_err(err)?;
        save_and_emit(app, &l, "");
        l.status == Status::Working && l.ready_to_send()
    };
    if go {
        start(app, shared.clone())?;
    }
    current_view(app, &shared)
}

#[tauri::command]
pub fn tutor_answer(app: AppHandle, note: String, answer: Answer) -> CmdResult<LessonView> {
    learner_turn(&app, &note, |l| l.answer(answer))
}

#[tauri::command]
pub fn tutor_reply(app: AppHandle, note: String, text: String) -> CmdResult<LessonView> {
    learner_turn(&app, &note, |l| l.reply(&text))
}

#[tauri::command]
pub fn tutor_already_know(app: AppHandle, note: String, step: String) -> CmdResult<LessonView> {
    learner_turn(&app, &note, |l| l.already_know(&step))
}

/// Picks up a stopped, failed or interrupted lesson.
#[tauri::command]
pub fn tutor_resume(app: AppHandle, note: String) -> CmdResult<LessonView> {
    learner_turn(&app, &note, |l| {
        if l.ready_to_send() && l.status != Status::Question {
            l.status = Status::Working;
        }
        Ok(())
    })
}

#[tauri::command]
pub fn tutor_stop(app: AppHandle, note: String) -> CmdResult<LessonView> {
    let shared = open(&app, &note)?;
    let id = shared.lock().map_err(err)?.id.clone();
    if let Some(flag) = app
        .state::<TutorState>()
        .running
        .lock()
        .map_err(err)?
        .get(&id)
    {
        flag.store(true, Ordering::SeqCst);
    }
    current_view(&app, &shared)
}

/// A quick question about part of the lesson, answered on the side by the
/// cheaper model. The tutor hears about it with the next step.
#[tauri::command]
pub async fn tutor_side_question(
    app: AppHandle,
    note: String,
    quote: String,
    question: String,
) -> CmdResult<LessonView> {
    let question = question.trim().to_string();
    if question.is_empty() {
        return Err("Type your question first.".into());
    }
    let shared = open(&app, &note)?;
    let v = vault(&app)?;
    let settings = Settings::load(&app);
    let t = &settings.ai.tutor;
    let route = tutor_route(&settings.ai, &t.side_model, Tier::Fast)?;
    let (id, goal, topic) = {
        let l = shared.lock().map_err(err)?;
        (l.id.clone(), l.goal.clone(), l.topic.clone())
    };
    let req = ConvoRequest {
        system: v.tutor_prompt(prompts::SIDE),
        messages: vec![Message::user(format!(
            "Lesson: {goal} (topic {topic})\n\nThe part I selected:\n> {}\n\nMy question: {question}",
            quote.trim().replace('\n', "\n> ")
        ))],
        max_tokens: 1_200,
        ..Default::default()
    };
    let stop = AtomicBool::new(false);
    let (resp, cost) =
        match call(&app, &id, "tutor side question", &route, req, &stop, |_| {}).await {
            Ok(r) => r,
            Err(CallError::Failed(e)) => return Err(e),
            Err(CallError::Stopped) => return Err("Stopped.".into()),
        };
    {
        let mut l = shared.lock().map_err(err)?;
        let context = l.stats.context;
        let limit = l.stats.context_limit;
        l.count(&resp.usage, cost, limit);
        l.stats.context = context;
        l.side_questions.push(SideQuestion {
            quote: quote.trim().to_string(),
            question,
            answer: resp.text().trim().to_string(),
            told: false,
        });
        save_and_emit(&app, &l, "");
    }
    current_view(&app, &shared)
}

#[tauri::command]
pub fn tutor_delete(app: AppHandle, note: String) -> CmdResult<()> {
    let shared = open(&app, &note)?;
    let id = shared.lock().map_err(err)?.id.clone();
    let tutor = app.state::<TutorState>();
    if tutor.is_running(&id) {
        return Err("Stop the lesson before deleting it.".into());
    }
    tutor.lessons.lock().map_err(err)?.remove(&id);
    vault(&app)?.delete_lesson(&note).map_err(err)
}

#[tauri::command]
pub fn tutor_prompts(state: State<AppState>) -> CmdResult<Vec<prompts::PromptInfo>> {
    crate::with_vault(&state, |v| Ok(v.tutor_prompts()))
}

#[tauri::command]
pub fn tutor_save_prompt(state: State<AppState>, name: String, text: String) -> CmdResult<()> {
    crate::with_vault(&state, |v| v.save_tutor_prompt(&name, &text))
}

/// Forgets open lessons when the vault changes.
pub fn forget_all(app: &AppHandle) {
    let tutor = app.state::<TutorState>();
    if let Ok(running) = tutor.running.lock() {
        for flag in running.values() {
            flag.store(true, Ordering::SeqCst);
        }
    }
    let cleared = tutor.lessons.lock().map(|mut l| l.clear());
    drop(cleared);
}
