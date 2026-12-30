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
use studyaid_core::knowledge;
use studyaid_core::review;
use studyaid_core::srs::Rating;
use studyaid_core::tutor::{
    self, prompts, tools, Answer, Entry, Lesson, LessonInfo, LessonStats, Next, OutsideCall,
    OutsideReply, Phase, PlanStep, RequestOptions, SideQuestion, Status,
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

/// Where a rendered PDF page (or why it failed) is sent back to.
type RenderReply = tokio::sync::oneshot::Sender<Result<Vec<u8>, String>>;

#[derive(Default)]
pub struct TutorState {
    /// Open lessons by id.
    lessons: Mutex<HashMap<String, Shared>>,
    /// Lessons being worked on, with their stop flags.
    running: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// Pages the window was asked to render, by request id.
    renders: Mutex<HashMap<String, RenderReply>>,
    /// Lessons whose ideas are being taken now.
    extracting: Mutex<std::collections::HashSet<String>>,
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
    practice: bool,
    /// A review session: how many things it goes over, and how many are
    /// still to get right.
    review_total: usize,
    review_left: usize,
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
        if let Entry::Problem(p) = e {
            if p.verdict.is_none() {
                p.solution.clear();
                p.reviews.clear();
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
        practice: l.practice,
        review_total: l.review.len(),
        review_left: l.review_left().len(),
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
    let mut extras = Vec::new();
    if t.chemistry {
        extras.push("A \"smiles\" code block draws a molecule from its SMILES string (one molecule per block).");
    }
    if t.music {
        extras
            .push("An \"abc\" code block shows music written in ABC notation, with a play button.");
    }
    if t.tikz {
        extras.push("A \"tikz\" code block is drawn with LaTeX: write a tikzpicture environment (TikZ, CircuiTikZ and PGFPlots are loaded).");
    }
    RequestOptions {
        system: v.tutor_prompt(prompts::TUTOR),
        practice: v.tutor_prompt(prompts::PRACTICE),
        research: crate::research::available(s),
        max_tokens: t.max_tokens.clamp(1024, 32_000),
        effort: t.effort,
        cache: t.cache,
        quiz_style: t.quiz_style.clone(),
        extras: extras.join("\n"),
        grading: s.ai.grading,
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RenderRequest {
    request: String,
    path: String,
    page: usize,
    region: Option<tutor::visual::Region>,
}

/// Has the window render a PDF page (or part of it) as a PNG.
async fn render_page(app: &AppHandle, input: &serde_json::Value) -> Result<Vec<u8>, String> {
    let path = input["path"].as_str().unwrap_or("").to_string();
    let page = input["page"]
        .as_u64()
        .ok_or("show_image needs page for a PDF.")? as usize;
    let request = uuid_like();
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.state::<TutorState>()
        .renders
        .lock()
        .map_err(err)?
        .insert(request.clone(), tx);
    let _ = app.emit(
        "lesson-render-page",
        RenderRequest {
            request: request.clone(),
            path,
            page,
            region: tutor::visual::Region::from_value(&input["region"]),
        },
    );
    let out = match tokio::time::timeout(Duration::from_secs(60), rx).await {
        Ok(Ok(r)) => r,
        _ => Err("The page couldn't be rendered (is StudyAid's window open?).".into()),
    };
    if let Ok(mut r) = app.state::<TutorState>().renders.lock() {
        r.remove(&request);
    }
    out
}

fn uuid_like() -> String {
    format!(
        "{:x}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    )
}

/// Carries out tool calls that need the window or the network.
async fn outside(app: &AppHandle, calls: Vec<OutsideCall>) -> Vec<OutsideReply> {
    let mut out = Vec::new();
    for c in calls {
        let reply = match c.name.as_str() {
            tools::SHOW_IMAGE => match render_page(app, &c.input).await {
                Ok(png) => OutsideReply {
                    id: c.id.clone(),
                    png: Some(png),
                    ..Default::default()
                },
                Err(e) => OutsideReply {
                    id: c.id.clone(),
                    content: e,
                    is_error: true,
                    png: None,
                },
            },
            _ => crate::research::run(app, &c).await,
        };
        out.push(reply);
    }
    out
}

/// Takes the ideas from the lesson's new teaching into the graph, in the
/// background, once there's enough of it (or the lesson is over).
fn maybe_extract(app: &AppHandle, shared: &Shared) {
    let settings = Settings::load(app);
    if !settings.ai.tutor.extract_ideas {
        return;
    }
    let (id, note, topic, text, total) = {
        let Ok(l) = shared.lock() else { return };
        // A review goes over ideas already recorded, maybe from other topics.
        if !l.review.is_empty() {
            return;
        }
        let (text, total) = l.unextracted();
        let enough = text.len() >= knowledge::EXTRACT_AFTER_CHARS
            || (l.phase == Phase::Done && text.trim().len() > 300);
        if !enough {
            return;
        }
        (l.id.clone(), l.note.clone(), l.topic.clone(), text, total)
    };
    let tutor = app.state::<TutorState>();
    {
        let Ok(mut busy) = tutor.extracting.lock() else {
            return;
        };
        if !busy.insert(id.clone()) {
            return;
        }
    }
    let app = app.clone();
    let shared = shared.clone();
    tauri::async_runtime::spawn(async move {
        let result = extract(&app, &topic, &text, &note, "lesson").await;
        if let Ok(mut busy) = app.state::<TutorState>().extracting.lock() {
            busy.remove(&id);
        }
        match result {
            Ok(added) => {
                if let Ok(mut l) = shared.lock() {
                    l.extracted_chars = total;
                    if added.propositions + added.chains > 0 {
                        l.transcript.push(Entry::Activity {
                            text: format!(
                                "Added {} idea{} and {} chain{} to your graph",
                                added.propositions,
                                if added.propositions == 1 { "" } else { "s" },
                                added.chains,
                                if added.chains == 1 { "" } else { "s" }
                            ),
                        });
                    }
                    save_and_emit(&app, &l, "");
                }
                let _ = app.emit("knowledge-updated", &topic);
            }
            Err(e) => {
                let _ = app.emit(
                    "lesson-error",
                    format!("Ideas couldn't be taken from the lesson: {e}"),
                );
            }
        }
    });
}

/// Takes ideas from some text into the knowledge graph.
pub(crate) async fn extract(
    app: &AppHandle,
    topic: &str,
    text: &str,
    source: &str,
    kind: &str,
) -> CmdResult<knowledge::Added> {
    let v = vault(app)?;
    let req = knowledge::request(&v.knowledge(), topic, text);
    let state = app.state::<AiState>();
    let (found, _cost) = ai::run(app, &state, "graph ideas", Tier::Fast, req, None, |r| {
        knowledge::parse(&r.text)
    })
    .await?;
    v.add_knowledge(
        topic,
        found,
        &knowledge::Source {
            path: source.to_string(),
            kind: kind.to_string(),
            quote: String::new(),
        },
    )
    .map_err(err)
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

        let http_req = if settings.ai_follows_language {
            let mut localized = req.clone();
            localized.system = studyaid_core::ai::with_language(&req.system, &settings.language);
            convo::build(route.kind, &route.base_url, &route.key, &route.model, &localized)
        } else {
            convo::build(route.kind, &route.base_url, &route.key, &route.model, &req)
        };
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
        // Outside calls first; then condense when the lesson has grown long.
        let condense_ready = {
            let Ok(l) = shared.lock() else { return };
            if stop.load(Ordering::SeqCst) {
                drop(l);
                if let Ok(mut l) = shared.lock() {
                    l.status = Status::Stopped;
                }
                return;
            }
            if !l.outside.is_empty() {
                None
            } else if !l.ready_to_send() {
                return;
            } else {
                Some(())
            }
        };
        if condense_ready.is_none() {
            let calls = shared.lock().map(|l| l.outside.clone()).unwrap_or_default();
            let replies = outside(app, calls).await;
            let next = {
                let Ok(mut l) = shared.lock() else { return };
                if stop.load(Ordering::SeqCst) {
                    // Keep the calls to carry out when continued.
                    l.status = Status::Stopped;
                    return;
                }
                let next = l.finish_outside(&v, replies);
                save_and_emit(app, &l, "");
                next
            };
            if next != Next::Continue {
                maybe_extract(app, shared);
                return;
            }
            continue;
        }
        let condense = {
            let Ok(l) = shared.lock() else { return };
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
        if next != Next::Continue && next != Next::Outside {
            maybe_extract(app, shared);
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
    focus: Option<Vec<String>>,
) -> CmdResult<LessonView> {
    let v = vault(&app)?;
    let mut l = match sources {
        Some(s) => v.create_lesson_from(&topic, &goal, &s),
        None => v.create_lesson(&topic, &goal),
    }
    .map_err(err)?;
    if let Some(f) = focus.filter(|f| !f.is_empty()) {
        l.add_focus(&f);
        v.save_lesson(&l).map_err(err)?;
    }
    let shared = open(&app, &l.note)?;
    // A new lesson waits for nothing.
    shared.lock().map_err(err)?.status = Status::Working;
    start(&app, shared.clone())?;
    current_view(&app, &shared)
}

/// Starts a practice session: problems on `about` (the weakest ideas when
/// empty), starting from `focus` when given.
#[tauri::command]
pub fn tutor_practice(
    app: AppHandle,
    topic: String,
    about: String,
    focus: Option<Vec<String>>,
) -> CmdResult<LessonView> {
    let v = vault(&app)?;
    let l = v
        .create_practice(&topic, &about, &focus.unwrap_or_default())
        .map_err(err)?;
    let shared = open(&app, &l.note)?;
    shared.lock().map_err(err)?.status = Status::Working;
    start(&app, shared.clone())?;
    current_view(&app, &shared)
}

/// What's waiting to be reviewed, by topic, over the whole library.
#[tauri::command]
pub fn review_overview(state: State<AppState>) -> CmdResult<Vec<review::TopicReview>> {
    crate::with_vault(&state, |v| Ok(v.review_overview(ai::today())))
}

/// The review session a choice of topics gives.
#[tauri::command]
pub fn review_plan(
    state: State<AppState>,
    choice: review::ReviewChoice,
) -> CmdResult<review::ReviewPlan> {
    crate::with_vault(&state, |v| v.review_plan(&choice, ai::today()))
}

/// Starts a review session over the items with these ids.
#[tauri::command]
pub fn tutor_review(app: AppHandle, topic: String, items: Vec<String>) -> CmdResult<LessonView> {
    let v = vault(&app)?;
    let l = v
        .create_review(&topic, &items, ai::today())
        .map_err(err)?;
    let shared = open(&app, &l.note)?;
    shared.lock().map_err(err)?.status = Status::Working;
    start(&app, shared.clone())?;
    current_view(&app, &shared)
}

/// Changes how well something a problem tested was remembered.
#[tauri::command]
pub fn tutor_rate(
    app: AppHandle,
    note: String,
    problem: String,
    item: String,
    rating: Rating,
) -> CmdResult<LessonView> {
    let shared = open(&app, &note)?;
    let v = vault(&app)?;
    {
        let mut l = shared.lock().map_err(err)?;
        l.rate(&v, &problem, &item, rating, ai::today())
            .map_err(err)?;
        save_and_emit(&app, &l, "");
    }
    current_view(&app, &shared)
}

#[tauri::command]
pub fn tutor_hint(app: AppHandle, note: String) -> CmdResult<LessonView> {
    learner_turn(&app, &note, |l| l.hint())
}

/// Work handed in on the open problem; `drawing` is a base64 PNG.
#[tauri::command]
pub fn tutor_submit_work(
    app: AppHandle,
    note: String,
    work: tutor::Work,
    drawing: Option<String>,
    pictures: Option<Vec<String>>,
) -> CmdResult<LessonView> {
    let pictures = decode_pictures(pictures)?;
    let png = match drawing.filter(|d| !d.is_empty()) {
        Some(d) => Some(
            studyaid_core::ai::speech::decode_base64(d.trim())
                .ok_or_else(|| "The drawing couldn't be read.".to_string())?,
        ),
        None => None,
    };
    if png.as_ref().is_some_and(|p| p.len() > 8_000_000) {
        return Err("The drawing is too big to send.".into());
    }
    let v = vault(&app)?;
    learner_turn(&app, &note, |l| {
        l.submit_work_with(&v, work, png.as_deref(), &pictures)
    })
}

/// Most pictures sent with one answer.
const MAX_PICTURES: usize = 6;

/// Photos or PDF pages of the learner's work, sent as base64 JPEG or PNG.
fn decode_pictures(pictures: Option<Vec<String>>) -> CmdResult<Vec<Vec<u8>>> {
    let pictures: Vec<String> = pictures
        .unwrap_or_default()
        .into_iter()
        .filter(|p| !p.trim().is_empty())
        .collect();
    if pictures.len() > MAX_PICTURES {
        return Err(format!(
            "Attach at most {MAX_PICTURES} pictures (or PDF pages) at a time."
        ));
    }
    pictures
        .iter()
        .map(|p| {
            let bytes = studyaid_core::ai::speech::decode_base64(p.trim())
                .ok_or_else(|| "A picture couldn't be read.".to_string())?;
            if bytes.len() > 8_000_000 {
                return Err("A picture is too big to send.".to_string());
            }
            Ok(bytes)
        })
        .collect()
}

/// What a topic has to teach from.
#[tauri::command]
pub fn tutor_material(
    state: State<AppState>,
    topic: String,
) -> CmdResult<Vec<studyaid_core::look::Material>> {
    crate::with_vault(&state, |v| Ok(v.teach_choices(&topic)))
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
        l.status == Status::Working && l.can_go()
    };
    if go {
        start(app, shared.clone())?;
    }
    current_view(app, &shared)
}

#[tauri::command]
pub fn tutor_answer(
    app: AppHandle,
    note: String,
    answer: Answer,
    pictures: Option<Vec<String>>,
) -> CmdResult<LessonView> {
    let pictures = decode_pictures(pictures)?;
    let v = vault(&app)?;
    learner_turn(&app, &note, |l| l.answer_with(Some(&v), answer, &pictures))
}

/// Leaves a lesson part-way through. With `keep`, it ends there and what
/// the learner got right and wrong is saved (and its ideas taken); without,
/// the lesson is thrown away as if it never happened.
#[tauri::command]
pub async fn tutor_exit(app: AppHandle, note: String, keep: bool) -> CmdResult<Option<LessonView>> {
    let shared = open(&app, &note)?;
    let id = shared.lock().map_err(err)?.id.clone();
    // Stop the tutor if it's working, and wait for it to let go.
    if let Some(flag) = app
        .state::<TutorState>()
        .running
        .lock()
        .map_err(err)?
        .get(&id)
    {
        flag.store(true, Ordering::SeqCst);
    }
    for _ in 0..100 {
        if !app.state::<TutorState>().is_running(&id) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    if app.state::<TutorState>().is_running(&id) {
        return Err("The tutor is still finishing a step. Try again in a moment.".into());
    }
    let v = vault(&app)?;
    if keep {
        {
            let mut l = shared.lock().map_err(err)?;
            if l.status != Status::Done {
                l.end_early().map_err(err)?;
            }
            v.log_lesson(&l, ai::today()).map_err(err)?;
            save_and_emit(&app, &l, "");
        }
        maybe_extract(&app, &shared);
        return current_view(&app, &shared).map(Some);
    }
    // Ideas being taken from it now would land after it's gone.
    let extracting = |app: &AppHandle| {
        app.state::<TutorState>()
            .extracting
            .lock()
            .map(|e| e.contains(&id))
            .unwrap_or(false)
    };
    for _ in 0..300 {
        if !extracting(&app) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    if extracting(&app) {
        return Err("The tutor is still adding this lesson's ideas to your graph. Try again in a moment.".into());
    }
    let note = shared.lock().map_err(err)?.note.clone();
    app.state::<TutorState>().lessons.lock().map_err(err)?.remove(&id);
    v.scrap_lesson(&note).map_err(err)?;
    let mut k = v.knowledge();
    if k.remove_source(&note) > 0 {
        v.save_knowledge(&k).map_err(err)?;
        let _ = app.emit("knowledge-updated", "");
    }
    Ok(None)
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
        if l.can_go() && l.status != Status::Question {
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

/// The window's rendering of a PDF page the tutor asked to show.
#[tauri::command]
pub fn tutor_rendered(
    app: AppHandle,
    request: String,
    png: Option<String>,
    error: Option<String>,
) -> CmdResult<()> {
    let tx = app
        .state::<TutorState>()
        .renders
        .lock()
        .map_err(err)?
        .remove(&request);
    if let Some(tx) = tx {
        let result = match (png, error) {
            (Some(p), _) => studyaid_core::ai::speech::decode_base64(&p)
                .ok_or_else(|| "The rendered page couldn't be read.".to_string()),
            (None, e) => Err(e.unwrap_or_else(|| "The page couldn't be rendered.".into())),
        };
        let _ = tx.send(result);
    }
    Ok(())
}

/// A demo failed when it ran in the window.
#[tauri::command]
pub fn tutor_demo_problem(
    app: AppHandle,
    note: String,
    id: String,
    problem: String,
) -> CmdResult<LessonView> {
    let shared = open(&app, &note)?;
    {
        let mut l = shared.lock().map_err(err)?;
        if l.demo_problem(&id, &problem) {
            save_and_emit(&app, &l, "");
        }
    }
    current_view(&app, &shared)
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

// ---- Ideas (the knowledge layer of the graph) --------------------------

/// The ideas recorded for a topic (and its subtopics), or all of them.
#[tauri::command]
pub fn knowledge_get(
    state: State<AppState>,
    topic: Option<String>,
) -> CmdResult<knowledge::Knowledge> {
    crate::with_vault(&state, |v| {
        let mut k = v.knowledge();
        if let Some(t) = topic.filter(|t| !t.is_empty()) {
            k.propositions
                .retain(|p| studyaid_core::links::within(&p.topic, &t));
            let ids: std::collections::HashSet<String> =
                k.propositions.iter().map(|p| p.id.clone()).collect();
            k.chains.retain(|c| c.steps.iter().any(|s| ids.contains(s)));
        }
        Ok(k)
    })
}

/// Takes the ideas from a topic's notes and PDFs into the graph.
#[tauri::command]
pub async fn knowledge_extract_topic(app: AppHandle, topic: String) -> CmdResult<knowledge::Added> {
    let v = vault(&app)?;
    let text = v.extract_material(&topic);
    if text.trim().is_empty() {
        return Err("This topic has no notes or PDF text to take ideas from yet.".into());
    }
    let note = Vault::topic_note(&topic);
    let added = extract(&app, &topic, &text, &note, "note").await?;
    let _ = app.emit("knowledge-updated", &topic);
    Ok(added)
}

/// Deletes an idea or a chain.
#[tauri::command]
pub fn knowledge_delete(app: AppHandle, id: String) -> CmdResult<()> {
    let v = vault(&app)?;
    let mut k = v.knowledge();
    if k.remove(&id) {
        v.save_knowledge(&k).map_err(err)?;
    }
    let _ = app.emit("knowledge-updated", "");
    Ok(())
}

/// Forgets the ideas a lesson or note gave, keeping those other sources
/// support. Returns how many ideas went.
#[tauri::command]
pub fn knowledge_forget_source(app: AppHandle, path: String) -> CmdResult<usize> {
    let v = vault(&app)?;
    let mut k = v.knowledge();
    let n = k.remove_source(&path);
    v.save_knowledge(&k).map_err(err)?;
    let _ = app.emit("knowledge-updated", "");
    Ok(n)
}

// ---- Demos ---------------------------------------------------------------

/// The scheme demos are served from: their own origin, with a policy that
/// lets their inline code run but loads nothing and reaches nothing.
pub const DEMO_SCHEME: &str = "studyaid-demo";

const DEMO_POLICY: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";

/// The page around a demo: reports errors (and that it ran) to the lesson.
pub fn demo_page(id: &str, html: &str) -> String {
    let id = serde_json::to_string(id).unwrap_or_default();
    format!(
        r#"<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="{DEMO_POLICY}"><meta name="viewport" content="width=device-width"><style>html,body{{margin:0;font-family:system-ui,sans-serif;background:#fff;color:#222}}</style><script>
(function(){{var id={id};var sent=false;function tell(m){{try{{parent.postMessage(Object.assign({{studyaidDemo:id}},m),"*")}}catch(e){{}}}}
window.addEventListener("error",function(e){{if(!sent){{sent=true;tell({{error:String(e.message||e)+(e.lineno?" (line "+e.lineno+")":"")}})}}}});
window.addEventListener("unhandledrejection",function(e){{if(!sent){{sent=true;tell({{error:"Unhandled: "+String(e.reason)}})}}}});
window.addEventListener("load",function(){{setTimeout(function(){{tell({{ok:true,height:document.documentElement.scrollHeight}})}},800)}});}})();
</script></head><body>{html}</body></html>"#
    )
}

/// The page learners' code runs in (also loaded by the browser preview).
const RUNNER_PAGE: &str = include_str!("../../src/lib/runner.html");
/// Like a demo's, plus running code given at run time in a worker.
const RUNNER_POLICY: &str = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:; style-src 'unsafe-inline'";

pub fn serve_demo(app: &AppHandle, path: &str) -> tauri::http::Response<Vec<u8>> {
    let path = percent_decode(path);
    if path.trim_matches('/') == "runner" {
        return tauri::http::Response::builder()
            .status(200)
            .header("Content-Type", "text/html; charset=utf-8")
            .header("Content-Security-Policy", RUNNER_POLICY)
            .header("Cache-Control", "no-store")
            .body(RUNNER_PAGE.as_bytes().to_vec())
            .unwrap_or_default();
    }
    let mut parts = path.trim_start_matches('/').splitn(2, '/');
    let lesson = parts.next().unwrap_or("").to_string();
    let demo = parts.next().unwrap_or("").to_string();
    let html = app
        .state::<TutorState>()
        .lessons
        .lock()
        .ok()
        .and_then(|m| m.get(&lesson).cloned())
        .and_then(|l| {
            l.lock().ok().and_then(|l| {
                l.transcript.iter().find_map(|e| match e {
                    Entry::Demo { id, html, .. } if *id == demo => Some(demo_page(id, html)),
                    _ => None,
                })
            })
        });
    let (status, body) = match html {
        Some(h) => (200, h),
        None => (
            404,
            "<p>This demo isn't available. Open its lesson again.</p>".to_string(),
        ),
    };
    tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Content-Security-Policy", DEMO_POLICY)
        .header("Cache-Control", "no-store")
        .body(body.into_bytes())
        .unwrap_or_default()
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}
