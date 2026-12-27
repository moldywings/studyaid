//! Sends AI requests for the UI. Every request goes through the same path:
//! work out the most it could cost, ask the spending guard, send it, record
//! what the provider says it actually used, and check the answer.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use studyaid_core::ai::annotate::{self, Annotations, PageText};
use studyaid_core::ai::assistant::{self, Step, Turn};
use studyaid_core::ai::chat_review::{self, ChatReview};
use studyaid_core::ai::concepts::{self, ConceptMap};
use studyaid_core::ai::projects::{self as project_tasks, ProjectAsk};
use studyaid_core::projects::{ProjectBrief, ProjectGrade, SpecCheck};
use studyaid_core::ai::sort_notes::{self, Placement, SortFile};
use studyaid_core::ai::guard::{Guard, Limits};
use studyaid_core::ai::ledger::{Ledger, Spent, UsageRecord};
use studyaid_core::ai::pricing::{
    builtin_price, dollars_to_micros, micros_to_dollars, Micros, Price,
};
use studyaid_core::ai::provider::{
    build_chat, build_list_models, describe_error, is_retryable, parse_chat, parse_models,
    ChatRequest, ChatResponse, Finish, HttpRequest, Image, ModelInfo, ProviderKind,
};
use studyaid_core::ai::tasks::{
    self, ExamPart, ExamQuestion, ExampleQuestion, ExplainStyle, GeneratedCard, GeneratedQuestion,
    PhotoGrade, TextbookProblem, Tier, WorksheetAnswer, WorksheetQuestion, WrittenAnswer,
};
use studyaid_core::questions::{Grade, QuestionKind};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::secrets::{self, KeyStorage};
use crate::settings::{AiSettings, Settings};

/// Automatic retries after the first attempt.
const MAX_RETRIES: usize = 2;
// Reading a long exam can take a few minutes.
const TIMEOUT: Duration = Duration::from_secs(300);
/// What `send` says when a request runs out of time. A request that took
/// this long isn't tried again: the student would wait minutes more for
/// what is most likely the same result.
const TIMED_OUT: &str = "The provider took more than 5 minutes to answer, so StudyAid stopped waiting. Try again, or try a smaller request or a faster model.";
/// What a job the student stopped ends with.
pub(crate) const STOPPED: &str = "Stopped.";
/// Assumed for a connection test when the model's price isn't known yet.
const UNKNOWN_TEST_PRICE: Price = Price::flat(30.0, 150.0);

pub struct AiState {
    pub(crate) guard: Mutex<Guard>,
    started: Instant,
    pub(crate) http: reqwest::Client,
    /// Jobs the UI can stop, by the id the UI gave them.
    jobs: Mutex<HashMap<u64, JobHandle>>,
}

/// A running job's stop switch.
struct JobHandle {
    cancelled: Arc<AtomicBool>,
    /// Ends the waiting command at once with `STOPPED`.
    stop: tokio::sync::mpsc::Sender<()>,
}

/// A job the UI is watching: it gets `ai-progress` events and can be
/// stopped.
pub(crate) struct Job {
    id: u64,
    cancelled: Arc<AtomicBool>,
}

impl Job {
    fn stopped(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
}

/// Sent as `ai-progress` when a job tries again, so the UI can say why.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    job: u64,
    /// The try about to start, from 1.
    attempt: usize,
    attempts: usize,
    /// Why the last try failed.
    error: String,
}

impl AiState {
    pub fn new() -> AiState {
        AiState {
            guard: Mutex::new(Guard::new()),
            started: Instant::now(),
            http: reqwest::Client::builder()
                .timeout(TIMEOUT)
                .connect_timeout(Duration::from_secs(20))
                .user_agent(concat!("StudyAid/", env!("CARGO_PKG_VERSION")))
                .build()
                .unwrap_or_default(),
            jobs: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn now_ms(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }
}

type CmdResult<T> = Result<T, String>;

pub(crate) fn ledger(app: &AppHandle) -> CmdResult<Ledger> {
    let dir: PathBuf = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(Ledger::new(dir.join("ai-usage.jsonl")))
}

pub(crate) fn today() -> chrono::NaiveDate {
    chrono::Local::now().date_naive()
}

pub(crate) fn price_for(ai: &AiSettings, kind: ProviderKind, model: &str) -> Option<Price> {
    if kind.is_free() {
        return Some(Price::FREE);
    }
    ai.prices
        .get(model)
        .copied()
        .filter(Price::is_valid)
        .or_else(|| builtin_price(model))
}

pub(crate) fn limits(ai: &AiSettings) -> Limits {
    Limits {
        monthly_cap: dollars_to_micros(ai.monthly_cap),
        daily_limit: ai.daily_limit.filter(|d| *d > 0.0).map(dollars_to_micros),
        pause_on_repeat: ai.pause_on_repeat,
    }
}

/// The provider, model and key a job would use, or why AI isn't ready.
pub(crate) struct Route {
    pub(crate) kind: ProviderKind,
    pub(crate) base_url: String,
    pub(crate) model: String,
    pub(crate) key: String,
    pub(crate) price: Option<Price>,
}

pub(crate) fn route(ai: &AiSettings, tier: Tier) -> CmdResult<Route> {
    let kind = ai
        .provider
        .ok_or("AI isn't set up yet. Connect a provider in Settings.")?;
    let model = match tier {
        Tier::Fast => &ai.fast_model,
        Tier::Smart if ai.smart_model.is_empty() => &ai.fast_model,
        Tier::Smart => &ai.smart_model,
    };
    if model.is_empty() {
        return Err("Choose a model in Settings first.".into());
    }
    let key = if kind.needs_key() {
        secrets::get(kind)
            .map(|(k, _)| k)
            .ok_or(format!("Add your {} API key in Settings.", kind.label()))?
    } else {
        String::new()
    };
    Ok(Route {
        kind,
        base_url: ai.base_url.clone(),
        model: model.clone(),
        key,
        price: price_for(ai, kind, model),
    })
}

async fn send(http: &reqwest::Client, r: &HttpRequest) -> Result<(u16, String), String> {
    let mut b = match r.method {
        "GET" => http.get(&r.url),
        _ => http.post(&r.url),
    };
    for (k, v) in &r.headers {
        b = b.header(k, v);
    }
    if let Some(body) = &r.body {
        b = b.json(body);
    }
    let resp = b.send().await.map_err(|e| {
        if e.is_timeout() {
            TIMED_OUT.to_string()
        } else if e.is_connect() {
            "Couldn't reach the provider. Check your internet connection (or that Ollama is running).".to_string()
        } else {
            format!("The request failed: {e}")
        }
    })?;
    let status = resp.status().as_u16();
    let text = resp.text().await.map_err(|e| {
        if e.is_timeout() {
            TIMED_OUT.to_string()
        } else {
            format!("The answer stopped arriving partway: {e}")
        }
    })?;
    Ok((status, text))
}

/// Runs one AI job with the guard, the ledger and up to two retries.
pub(crate) async fn run<T>(
    app: &AppHandle,
    state: &AiState,
    task: &str,
    tier: Tier,
    req: ChatRequest,
    price_override: Option<Price>,
    validate: impl Fn(&ChatResponse) -> Result<T, String>,
) -> CmdResult<(T, Micros)> {
    run_watched(app, state, task, tier, req, price_override, validate, None).await
}

/// Like `run`, but as job `id`, which `ai_cancel` can stop. Stopping answers
/// at once; a request already sent is left to finish in the background so
/// what it cost is still recorded, and no further tries are made.
pub(crate) async fn run_stoppable<T: Send + 'static>(
    app: &AppHandle,
    state: &AiState,
    id: u64,
    task: &'static str,
    tier: Tier,
    req: ChatRequest,
    validate: impl Fn(&ChatResponse) -> Result<T, String> + Send + 'static,
) -> CmdResult<(T, Micros)> {
    let cancelled = Arc::new(AtomicBool::new(false));
    let (stop, mut stopped) = tokio::sync::mpsc::channel::<()>(1);
    let (done, mut result) = tokio::sync::mpsc::channel::<CmdResult<(T, Micros)>>(1);
    state
        .jobs
        .lock()
        .map_err(|e| e.to_string())?
        .insert(id, JobHandle { cancelled: cancelled.clone(), stop });
    let job = Job { id, cancelled };
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = handle.state::<AiState>();
        let r = run_watched(&handle, &state, task, tier, req, None, validate, Some(&job)).await;
        let _ = done.send(r).await;
    });
    // Whichever comes first: the answer, or the student stopping it.
    let r = tokio::select! {
        r = result.recv() => r.unwrap_or_else(|| Err(STOPPED.to_string())),
        _ = stopped.recv() => Err(STOPPED.to_string()),
    };
    if let Ok(mut jobs) = state.jobs.lock() {
        jobs.remove(&id);
    }
    r
}

#[allow(clippy::too_many_arguments)]
async fn run_watched<T>(
    app: &AppHandle,
    state: &AiState,
    task: &str,
    tier: Tier,
    req: ChatRequest,
    price_override: Option<Price>,
    validate: impl Fn(&ChatResponse) -> Result<T, String>,
    job: Option<&Job>,
) -> CmdResult<(T, Micros)> {
    tasks::check_size(&req)?;
    let ledger = ledger(app)?;
    let mut total: Micros = 0;
    let mut last_error = String::new();

    for attempt in 0..=MAX_RETRIES {
        if attempt > 0 {
            if let Some(job) = job {
                let _ = app.emit(
                    "ai-progress",
                    Progress {
                        job: job.id,
                        attempt: attempt + 1,
                        attempts: MAX_RETRIES + 1,
                        error: last_error.clone(),
                    },
                );
            }
            tokio_sleep(Duration::from_millis(800 * (1 << attempt))).await;
        }
        if job.is_some_and(Job::stopped) {
            return Err(STOPPED.into());
        }
        let settings = Settings::load(app);
        let r = route(&settings.ai, tier)?;
        let price = r.price.or(price_override).ok_or(format!(
            "StudyAid doesn't know what {} costs yet. Enter its price in Settings, so your spending cap can be enforced.",
            r.model
        ))?;
        let max_cost = price.cost(
            tasks::input_estimate(&req),
            r.kind.output_allowance(req.max_tokens),
        );
        let fp = tasks::fingerprint(task, &r.model, &req).wrapping_add(attempt as u64);
        let ticket = {
            let mut guard = state.guard.lock().map_err(|e| e.to_string())?;
            guard
                .admit(
                    max_cost,
                    fp,
                    ledger.spent(today()),
                    limits(&settings.ai),
                    state.now_ms(),
                )
                .map_err(|b| b.to_string())?
        };

        let http_req = if settings.ai_follows_language {
            let mut localized = req.clone();
            localized.system = studyaid_core::ai::with_language(&req.system, &settings.language);
            build_chat(r.kind, &r.base_url, &r.key, &r.model, &localized)
        } else {
            build_chat(r.kind, &r.base_url, &r.key, &r.model, &req)
        };
        let sent = send(&state.http, &http_req).await;

        // Record what was used before releasing the reservation, so the
        // money is never uncounted in between.
        let parsed = match &sent {
            Ok((200, body)) => match serde_json::from_str(body) {
                Ok(v) => parse_chat(r.kind, &v),
                Err(_) => Err("The provider's answer couldn't be read.".to_string()),
            },
            _ => Err(String::new()),
        };
        if let Ok(resp) = &parsed {
            let cost = price.cost(resp.input_tokens, resp.output_tokens);
            total += cost;
            let record = UsageRecord {
                at: chrono::Local::now().fixed_offset(),
                provider: r.kind.id().into(),
                model: r.model.clone(),
                task: task.into(),
                input_tokens: resp.input_tokens,
                output_tokens: resp.output_tokens,
                cost_micros: cost,
            };
            if let Err(e) = ledger.append(&record) {
                // Without a record the cap can't be enforced: stop AI.
                if let Ok(mut g) = state.guard.lock() {
                    g.pause(format!("the spending record couldn't be saved ({e})."));
                }
            }
        }
        if let Ok(mut g) = state.guard.lock() {
            g.finish(ticket);
        }

        match sent {
            Err(e) => {
                if e == TIMED_OUT {
                    return Err(e);
                }
                last_error = e;
                continue;
            }
            Ok((status, body)) if status != 200 => {
                last_error = describe_error(r.kind, status, &body);
                if is_retryable(status) {
                    continue;
                }
                return Err(last_error);
            }
            Ok(_) => {}
        }
        let resp = parsed?;
        match resp.finish {
            Finish::Refused => return Err(format!("{} declined to answer this one.", r.kind.label())),
            Finish::Truncated => {
                return Err("The answer was cut off before it finished. Try a smaller selection or fewer cards.".into())
            }
            Finish::Done => {}
        }
        match validate(&resp) {
            Ok(v) => return Ok((v, total)),
            Err(e) => {
                last_error = format!("The model's answer didn't have the expected shape: {e}.")
            }
        }
    }
    Err(last_error)
}

pub(crate) async fn tokio_sleep(d: Duration) {
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(d)).await;
}

/// Stops a job started with a job id. Does nothing if it already ended.
#[tauri::command]
pub fn ai_cancel(state: State<'_, AiState>, job: u64) -> CmdResult<()> {
    let jobs = state.jobs.lock().map_err(|e| e.to_string())?;
    if let Some(h) = jobs.get(&job) {
        h.cancelled.store(true, Ordering::SeqCst);
        let _ = h.stop.try_send(());
    }
    Ok(())
}

// ---- Commands -----------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInfo {
    id: ProviderKind,
    label: &'static str,
    needs_key: bool,
    free: bool,
    default_base_url: &'static str,
    suggested_fast: Option<&'static str>,
    suggested_smart: Option<&'static str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiStatus {
    settings: AiSettings,
    /// Where the current provider's key is kept, if there is one.
    key_storage: Option<KeyStorage>,
    spent_month: f64,
    spent_today: f64,
    paused: Option<String>,
    /// Whether AI buttons work; when not, `problem` says why.
    ready: bool,
    problem: Option<String>,
    /// Price of the fast and smart models, when known.
    fast_price: Option<Price>,
    smart_price: Option<Price>,
    providers: Vec<ProviderInfo>,
    /// Whether the provider can turn speech into text.
    speech: bool,
}

#[tauri::command]
pub async fn ai_status(app: AppHandle, state: State<'_, AiState>) -> CmdResult<AiStatus> {
    let settings = Settings::load(&app).ai;
    let kind = settings.provider;
    let key_storage = match kind {
        Some(k) if k.needs_key() => {
            tauri::async_runtime::spawn_blocking(move || secrets::get(k).map(|(_, s)| s))
                .await
                .map_err(|e| e.to_string())?
        }
        _ => None,
    };
    let spent: Spent = ledger(&app)?.spent(today());
    let paused = state
        .guard
        .lock()
        .map_err(|e| e.to_string())?
        .paused()
        .map(str::to_string);
    let fast_price = kind.and_then(|k| price_for(&settings, k, &settings.fast_model));
    let smart_price = kind.and_then(|k| price_for(&settings, k, &settings.smart_model));
    let problem = match kind {
        None => Some("Connect an AI provider to use AI features.".to_string()),
        Some(k) if k.needs_key() && key_storage.is_none() => {
            Some(format!("Add your {} API key.", k.label()))
        }
        Some(_) if settings.fast_model.is_empty() => Some("Choose a model.".into()),
        Some(_) if fast_price.is_none() => {
            Some(format!("Enter the price of {}.", settings.fast_model))
        }
        Some(k) if !k.is_free() && settings.monthly_cap <= 0.0 => {
            Some("Set a monthly spending cap.".into())
        }
        _ => paused.as_ref().map(|p| format!("AI is paused: {p}")),
    };
    let speech = kind.is_some_and(studyaid_core::ai::speech::supported);
    Ok(AiStatus {
        speech,
        key_storage,
        spent_month: micros_to_dollars(spent.month),
        spent_today: micros_to_dollars(spent.today),
        paused,
        ready: problem.is_none(),
        problem,
        fast_price,
        smart_price,
        providers: ProviderKind::ALL
            .iter()
            .map(|&k| ProviderInfo {
                id: k,
                label: k.label(),
                needs_key: k.needs_key(),
                free: k.is_free(),
                default_base_url: k.default_base_url(),
                suggested_fast: k.suggested_models().map(|m| m.0),
                suggested_smart: k.suggested_models().map(|m| m.1),
            })
            .collect(),
        settings,
    })
}

#[tauri::command]
pub fn ai_save_settings(
    app: AppHandle,
    state: State<'_, AiState>,
    ai: AiSettings,
) -> CmdResult<()> {
    if !ai.pause_on_repeat {
        state
            .guard
            .lock()
            .map_err(|e| e.to_string())?
            .lift_repeat_pause();
    }
    let mut settings = Settings::load(&app);
    settings.ai = AiSettings {
        monthly_cap: if ai.monthly_cap.is_finite() {
            ai.monthly_cap.max(0.0)
        } else {
            0.0
        },
        daily_limit: ai.daily_limit.filter(|d| d.is_finite() && *d > 0.0),
        prices: ai
            .prices
            .into_iter()
            .filter(|(_, p)| p.is_valid())
            .collect(),
        ..ai
    };
    settings.save(&app).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn ai_set_key(provider: ProviderKind, key: String) -> CmdResult<KeyStorage> {
    let key = key.trim().to_string();
    if key.is_empty() {
        return Err("Paste a key first.".into());
    }
    tauri::async_runtime::spawn_blocking(move || secrets::set(provider, &key))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn ai_clear_key(provider: ProviderKind) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || secrets::delete(provider))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn ai_list_models(
    state: State<'_, AiState>,
    provider: ProviderKind,
    base_url: String,
) -> CmdResult<Vec<ModelInfo>> {
    let key = if provider.needs_key() {
        let k =
            tauri::async_runtime::spawn_blocking(move || secrets::get(provider).map(|(k, _)| k))
                .await
                .map_err(|e| e.to_string())?;
        match (k, provider) {
            (Some(k), _) => k,
            // OpenRouter's model list is public.
            (None, ProviderKind::OpenRouter) => String::new(),
            (None, _) => return Err(format!("Add your {} API key first.", provider.label())),
        }
    } else {
        String::new()
    };
    let (status, body) = send(&state.http, &build_list_models(provider, &base_url, &key)).await?;
    if status != 200 {
        return Err(describe_error(provider, status, &body));
    }
    let v: serde_json::Value =
        serde_json::from_str(&body).map_err(|_| "The model list couldn't be read.")?;
    Ok(parse_models(provider, &v))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    reply: String,
    cost_usd: f64,
}

/// Sends a tiny request to the saved provider's fast model.
#[tauri::command]
pub async fn ai_test(app: AppHandle, state: State<'_, AiState>) -> CmdResult<TestResult> {
    let (reply, cost) = run(
        &app,
        &state,
        "test",
        Tier::Fast,
        tasks::test_request(),
        Some(UNKNOWN_TEST_PRICE),
        |r| Ok(r.text.trim().chars().take(80).collect::<String>()),
    )
    .await?;
    Ok(TestResult {
        reply,
        cost_usd: micros_to_dollars(cost),
    })
}

#[tauri::command]
pub fn ai_resume(state: State<'_, AiState>) -> CmdResult<()> {
    state.guard.lock().map_err(|e| e.to_string())?.resume();
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Estimate {
    /// The most this could cost; the real cost is usually far lower.
    max_cost_usd: f64,
    /// What's left of the month's cap (and today's limit, if lower).
    remaining_usd: Option<f64>,
}

#[tauri::command]
pub fn ai_estimate_cards(
    app: AppHandle,
    material: String,
    topic: String,
    count: u32,
) -> CmdResult<Estimate> {
    estimate(
        &app,
        &tasks::cards_request(&material, &topic, count),
        Tier::Fast,
    )
}

#[tauri::command]
pub fn ai_estimate_questions(
    app: AppHandle,
    material: String,
    topic: String,
    count: u32,
    kinds: Vec<QuestionKind>,
) -> CmdResult<Estimate> {
    estimate(
        &app,
        &tasks::questions_request(&material, &topic, count, &kinds),
        Tier::Fast,
    )
}

/// The most a request could cost, and what's left to spend.
fn estimate(app: &AppHandle, req: &ChatRequest, tier: Tier) -> CmdResult<Estimate> {
    let ai = Settings::load(app).ai;
    tasks::check_size(req)?;
    let r = route(&ai, tier)?;
    let price = r
        .price
        .ok_or(format!("Enter the price of {} in Settings first.", r.model))?;
    let max = price.cost(
        tasks::input_estimate(req),
        r.kind.output_allowance(req.max_tokens),
    );
    let spent = ledger(app)?.spent(today());
    let l = limits(&ai);
    let mut remaining = l.monthly_cap.saturating_sub(spent.month);
    if let Some(d) = l.daily_limit {
        remaining = remaining.min(d.saturating_sub(spent.today));
    }
    Ok(Estimate {
        max_cost_usd: micros_to_dollars(max),
        remaining_usd: (!r.kind.is_free()).then(|| micros_to_dollars(remaining)),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardsResult {
    cards: Vec<GeneratedCard>,
    cost_usd: f64,
}

#[tauri::command]
pub async fn ai_generate_cards(
    app: AppHandle,
    state: State<'_, AiState>,
    material: String,
    topic: String,
    count: u32,
) -> CmdResult<CardsResult> {
    let req = tasks::cards_request(&material, &topic, count);
    let (cards, cost) = run(&app, &state, "cards", Tier::Fast, req, None, |r| {
        tasks::parse_cards(&r.text, count)
    })
    .await?;
    Ok(CardsResult {
        cards,
        cost_usd: micros_to_dollars(cost),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplainResult {
    text: String,
    cost_usd: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transcript {
    text: String,
    cost_usd: f64,
}

/// Speech to text with the provider, for providers that take audio. `wav`
/// is a base64 WAV clip `seconds` long.
#[tauri::command]
pub async fn ai_transcribe(
    app: AppHandle,
    state: State<'_, AiState>,
    wav: String,
    seconds: f64,
) -> CmdResult<Transcript> {
    use studyaid_core::ai::speech;
    if !(seconds > 0.0 && seconds <= speech::MAX_SECONDS) {
        return Err("Recordings can be up to five minutes long.".into());
    }
    let settings = Settings::load(&app);
    let r = route(&settings.ai, Tier::Fast)?;
    if !speech::supported(r.kind) {
        return Err(format!("{} can't turn speech into text.", r.kind.label()));
    }
    let max_cost = speech::max_cost(r.kind, r.price.as_ref(), seconds).ok_or(format!(
        "StudyAid doesn't know what {} costs yet. Enter its price in Settings.",
        r.model
    ))?;
    let ledger = ledger(&app)?;
    let fp = {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        wav.hash(&mut h);
        h.finish()
    };
    let ticket = {
        let mut guard = state.guard.lock().map_err(|e| e.to_string())?;
        guard
            .admit(
                max_cost,
                fp,
                ledger.spent(today()),
                limits(&settings.ai),
                state.now_ms(),
            )
            .map_err(|b| b.to_string())?
    };
    let req = speech::build(r.kind, &r.base_url, &r.key, &r.model, &wav)
        .ok_or("The recording couldn't be read.".to_string());
    let sent = match &req {
        Ok(req) => {
            let mut b = state.http.post(&req.url);
            for (k, v) in &req.headers {
                b = b.header(k, v);
            }
            match b.body(req.body.clone()).send().await {
                Ok(resp) => {
                    let status = resp.status().as_u16();
                    resp.text()
                        .await
                        .map(|t| (status, t))
                        .map_err(|e| e.to_string())
                }
                Err(e) => Err(format!("The request failed: {e}")),
            }
        }
        Err(e) => Err(e.clone()),
    };
    let parsed: Option<serde_json::Value> = match &sent {
        Ok((200, body)) => serde_json::from_str(body).ok(),
        _ => None,
    };
    let mut cost = 0;
    if let Some(v) = &parsed {
        cost = speech::cost(r.kind, r.price.as_ref(), seconds, v);
        let model = if r.kind == ProviderKind::OpenAi {
            speech::OPENAI_MODEL.to_string()
        } else {
            r.model.clone()
        };
        let record = UsageRecord {
            at: chrono::Local::now().fixed_offset(),
            provider: r.kind.id().into(),
            model,
            task: "speech to text".into(),
            input_tokens: 0,
            output_tokens: 0,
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
    let (status, body) = sent?;
    if status != 200 {
        return Err(describe_error(r.kind, status, &body));
    }
    let v = parsed.ok_or("The provider's answer couldn't be read.")?;
    Ok(Transcript {
        text: speech::parse(r.kind, &v)?,
        cost_usd: micros_to_dollars(cost),
    })
}

#[tauri::command]
pub async fn ai_explain(
    app: AppHandle,
    state: State<'_, AiState>,
    passage: String,
    context: String,
    style: ExplainStyle,
) -> CmdResult<ExplainResult> {
    let req = tasks::explain_request(&passage, &context, style);
    let (text, cost) = run(&app, &state, "explain", Tier::Fast, req, None, |r| {
        let t = r.text.trim();
        if t.is_empty() {
            Err("it was empty".into())
        } else {
            Ok(t.to_string())
        }
    })
    .await?;
    Ok(ExplainResult {
        text,
        cost_usd: micros_to_dollars(cost),
    })
}

/// A diagram for a note, drawn from the student's description.
#[tauri::command]
pub async fn ai_diagram(
    app: AppHandle,
    state: State<'_, AiState>,
    description: String,
    current: String,
    context: String,
) -> CmdResult<ExplainResult> {
    let req = tasks::diagram_request(&description, &current, &context);
    let (text, cost) = run(&app, &state, "diagram", Tier::Fast, req, None, |r| {
        tasks::parse_diagram(&r.text)
    })
    .await?;
    Ok(ExplainResult {
        text,
        cost_usd: micros_to_dollars(cost),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionsResult {
    questions: Vec<GeneratedQuestion>,
    cost_usd: f64,
}

#[tauri::command]
pub async fn ai_generate_questions(
    app: AppHandle,
    state: State<'_, AiState>,
    material: String,
    topic: String,
    count: u32,
    kinds: Vec<QuestionKind>,
) -> CmdResult<QuestionsResult> {
    let req = tasks::questions_request(&material, &topic, count, &kinds);
    let (questions, cost) = run(&app, &state, "questions", Tier::Fast, req, None, |r| {
        tasks::parse_questions(&r.text, count)
    })
    .await?;
    Ok(QuestionsResult {
        questions,
        cost_usd: micros_to_dollars(cost),
    })
}

/// Written answers per grading request; more are sent in several requests.
const GRADE_BATCH: usize = 10;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GradesResult {
    grades: Vec<Grade>,
    cost_usd: f64,
}

/// Grades written answers with the stronger model, a batch at a time.
#[tauri::command]
pub async fn ai_grade_written(
    app: AppHandle,
    state: State<'_, AiState>,
    answers: Vec<WrittenAnswer>,
) -> CmdResult<GradesResult> {
    let grading = Settings::load(&app).ai.grading;
    let mut grades = Vec::with_capacity(answers.len());
    let mut total = 0;
    for chunk in answers.chunks(GRADE_BATCH) {
        let req = tasks::grade_request(chunk, grading);
        let n = chunk.len();
        let (g, cost) = run(&app, &state, "grade", Tier::Smart, req, None, |r| {
            tasks::parse_grades(&r.text, n)
        })
        .await?;
        grades.extend(g);
        total += cost;
    }
    Ok(GradesResult {
        grades,
        cost_usd: micros_to_dollars(total),
    })
}

/// Photos of working for one answer.
const PHOTOS_PER_ANSWER: usize = 4;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoInput {
    media_type: String,
    /// Base64, without a `data:` prefix.
    data: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoResult {
    #[serde(flatten)]
    grade: PhotoGrade,
    cost_usd: f64,
}

/// Grades handwritten working from photos with the stronger model.
#[tauri::command]
pub async fn ai_grade_photo(
    app: AppHandle,
    state: State<'_, AiState>,
    question: String,
    expected: String,
    photos: Vec<PhotoInput>,
) -> CmdResult<PhotoResult> {
    if photos.is_empty() {
        return Err("Add a photo of your working first.".into());
    }
    if photos.len() > PHOTOS_PER_ANSWER {
        return Err(format!(
            "Add at most {PHOTOS_PER_ANSWER} photos for one answer."
        ));
    }
    let images = photos
        .into_iter()
        .map(|p| {
            let ok = ["image/jpeg", "image/png", "image/webp", "image/gif"]
                .contains(&p.media_type.as_str());
            if ok {
                Ok(Image {
                    media_type: p.media_type,
                    data: p.data,
                })
            } else {
                Err("Use a JPEG, PNG or WebP photo.".to_string())
            }
        })
        .collect::<CmdResult<Vec<_>>>()?;
    let req = tasks::photo_grade_request(&question, &expected, images, Settings::load(&app).ai.grading);
    let (grade, cost) = run(&app, &state, "photo-grade", Tier::Smart, req, None, |r| {
        tasks::parse_photo_grade(&r.text)
    })
    .await?;
    Ok(PhotoResult {
        grade,
        cost_usd: micros_to_dollars(cost),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExamReadResult {
    questions: Vec<ExamQuestion>,
    cost_usd: f64,
}

fn check_pages(parts: &[&ExamPart]) -> CmdResult<()> {
    for p in parts {
        for i in &p.images {
            if !["image/jpeg", "image/png", "image/webp", "image/gif"]
                .contains(&i.media_type.as_str())
            {
                return Err("Pages must be JPEG, PNG or WebP pictures.".into());
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn ai_estimate_exam(
    app: AppHandle,
    owner: String,
    topics: Vec<String>,
    paper: ExamPart,
    key: Option<ExamPart>,
    graded: Option<bool>,
    existing: Option<Vec<tasks::KeyQuestion>>,
) -> CmdResult<Estimate> {
    estimate(
        &app,
        &tasks::exam_request(
            &owner,
            &topics,
            paper,
            key,
            graded.unwrap_or(false),
            &existing.unwrap_or_default(),
        ),
        Tier::Smart,
    )
}

/// Reads an uploaded exam and its answer key into questions to review,
/// with the stronger model.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn ai_read_exam(
    app: AppHandle,
    state: State<'_, AiState>,
    owner: String,
    topics: Vec<String>,
    paper: ExamPart,
    key: Option<ExamPart>,
    graded: Option<bool>,
    existing: Option<Vec<tasks::KeyQuestion>>,
) -> CmdResult<ExamReadResult> {
    let existing = existing.unwrap_or_default();
    check_pages(
        &[Some(&paper), key.as_ref()]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>(),
    )?;
    let req = tasks::exam_request(
        &owner,
        &topics,
        paper,
        key,
        graded.unwrap_or(false),
        &existing,
    );
    let (questions, cost) = run(&app, &state, "read-exam", Tier::Smart, req, None, |r| {
        tasks::parse_exam_questions(&r.text, &topics, &existing)
    })
    .await?;
    Ok(ExamReadResult {
        questions,
        cost_usd: micros_to_dollars(cost),
    })
}

#[tauri::command]
pub fn ai_estimate_assistant(
    app: AppHandle,
    turns: Vec<Turn>,
    library: String,
    open: String,
    looked: Option<String>,
) -> CmdResult<Estimate> {
    estimate(
        &app,
        &assistant::request(&turns, &library, &open, looked.as_deref().unwrap_or("")),
        Tier::Smart,
    )
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistantResult {
    reply: String,
    steps: Vec<Step>,
    cost_usd: f64,
}

/// One message to the assistant. It only proposes steps; the app carries
/// them out after the student approves.
#[tauri::command]
pub async fn ai_assistant(
    app: AppHandle,
    state: State<'_, AiState>,
    turns: Vec<Turn>,
    library: String,
    open: String,
    looked: Option<String>,
    job: Option<u64>,
) -> CmdResult<AssistantResult> {
    let req = assistant::request(&turns, &library, &open, looked.as_deref().unwrap_or(""));
    let validate = |r: &ChatResponse| assistant::parse(&r.text);
    let (answer, cost) = match job {
        Some(id) => run_stoppable(&app, &state, id, "assistant", Tier::Smart, req, validate).await?,
        None => run(&app, &state, "assistant", Tier::Smart, req, None, validate).await?,
    };
    Ok(AssistantResult {
        reply: answer.reply,
        steps: answer.steps,
        cost_usd: micros_to_dollars(cost),
    })
}

#[tauri::command]
pub fn ai_estimate_annotate(
    app: AppHandle,
    title: String,
    pages: Vec<PageText>,
    highlights: bool,
    summaries: bool,
) -> CmdResult<Estimate> {
    estimate(
        &app,
        &annotate::request(&title, &pages, highlights, summaries),
        Tier::Fast,
    )
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotateResult {
    #[serde(flatten)]
    annotations: Annotations,
    cost_usd: f64,
}

/// Highlights and section summaries for some pages of a PDF. The app finds
/// the quotes on the pages and saves them in the PDF.
#[tauri::command]
pub async fn ai_annotate(
    app: AppHandle,
    state: State<'_, AiState>,
    title: String,
    pages: Vec<PageText>,
    highlights: bool,
    summaries: bool,
) -> CmdResult<AnnotateResult> {
    let req = annotate::request(&title, &pages, highlights, summaries);
    let (annotations, cost) = run(&app, &state, "annotate", Tier::Fast, req, None, |r| {
        annotate::parse(&r.text, &pages)
    })
    .await?;
    Ok(AnnotateResult {
        annotations,
        cost_usd: micros_to_dollars(cost),
    })
}

#[tauri::command]
pub fn ai_estimate_review_chat(
    app: AppHandle,
    chat: String,
    library: String,
    topic: String,
    part: usize,
    of: usize,
) -> CmdResult<Estimate> {
    estimate(
        &app,
        &chat_review::request(&chat, &library, &topic, part, of),
        Tier::Smart,
    )
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatReviewResult {
    #[serde(flatten)]
    review: ChatReview,
    cost_usd: f64,
}

/// What a study chat with another AI shows about the student: the points
/// they struggled with or got right, filed under their topics.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn ai_review_chat(
    app: AppHandle,
    state: State<'_, AiState>,
    chat: String,
    library: String,
    topics: Vec<String>,
    topic: String,
    part: usize,
    of: usize,
) -> CmdResult<ChatReviewResult> {
    let req = chat_review::request(&chat, &library, &topic, part, of);
    let (review, cost) = run(&app, &state, "review-chat", Tier::Smart, req, None, |r| {
        chat_review::parse(&r.text, &topics, &topic)
    })
    .await?;
    Ok(ChatReviewResult {
        review,
        cost_usd: micros_to_dollars(cost),
    })
}

/// Most files sorted in one request.
const SORT_FILES_PER_REQUEST: usize = 30;

fn check_sort_files(files: &[SortFile]) -> CmdResult<()> {
    if files.is_empty() {
        return Err("Pick some files to sort first.".into());
    }
    if files.len() > SORT_FILES_PER_REQUEST {
        return Err(format!("Sort at most {SORT_FILES_PER_REQUEST} files at a time."));
    }
    for f in files {
        if let Some(i) = &f.image {
            if !["image/jpeg", "image/png", "image/webp", "image/gif"].contains(&i.media_type.as_str()) {
                return Err("Use a JPEG, PNG or WebP picture.".into());
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn ai_estimate_sort_notes(
    app: AppHandle,
    files: Vec<SortFile>,
    library: String,
    scopes: Vec<String>,
    allow_new: bool,
) -> CmdResult<Estimate> {
    check_sort_files(&files)?;
    estimate(
        &app,
        &sort_notes::request(&files, &library, &scopes, allow_new),
        Tier::Fast,
    )
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SortResult {
    placements: Vec<Placement>,
    cost_usd: f64,
}

/// Where each of some uploaded files belongs: a topic (maybe a new one)
/// and what kind of material it is.
#[tauri::command]
pub async fn ai_sort_notes(
    app: AppHandle,
    state: State<'_, AiState>,
    files: Vec<SortFile>,
    library: String,
    topics: Vec<String>,
    scopes: Vec<String>,
    allow_new: bool,
) -> CmdResult<SortResult> {
    check_sort_files(&files)?;
    let req = sort_notes::request(&files, &library, &scopes, allow_new);
    let (placements, cost) = run(&app, &state, "sort-notes", Tier::Fast, req, None, |r| {
        sort_notes::parse(&r.text, &files, &topics, &scopes, allow_new)
    })
    .await?;
    Ok(SortResult {
        placements,
        cost_usd: micros_to_dollars(cost),
    })
}

#[tauri::command]
pub fn ai_estimate_concepts(
    app: AppHandle,
    topic: String,
    material: String,
) -> CmdResult<Estimate> {
    estimate(&app, &concepts::request(&topic, &material), Tier::Fast)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptsResult {
    #[serde(flatten)]
    map: ConceptMap,
    cost_usd: f64,
}

/// A map of a topic's key ideas and how they connect, from its material.
#[tauri::command]
pub async fn ai_concepts(
    app: AppHandle,
    state: State<'_, AiState>,
    topic: String,
    material: String,
) -> CmdResult<ConceptsResult> {
    let req = concepts::request(&topic, &material);
    let (map, cost) = run(&app, &state, "key-ideas", Tier::Fast, req, None, |r| {
        concepts::parse(&r.text)
    })
    .await?;
    Ok(ConceptsResult {
        map,
        cost_usd: micros_to_dollars(cost),
    })
}

#[tauri::command]
pub fn ai_estimate_modeled(
    app: AppHandle,
    examples: Vec<ExampleQuestion>,
    topics: Vec<String>,
    count: u32,
) -> CmdResult<Estimate> {
    estimate(
        &app,
        &tasks::modeled_request(&examples, &topics, count),
        Tier::Smart,
    )
}

/// New problems for an exam, modeled on the student's past and uploaded
/// exam problems. Each comes back with the number of the example it's based on.
#[tauri::command]
pub async fn ai_modeled_questions(
    app: AppHandle,
    state: State<'_, AiState>,
    examples: Vec<ExampleQuestion>,
    topics: Vec<String>,
    count: u32,
) -> CmdResult<ExamReadResult> {
    let req = tasks::modeled_request(&examples, &topics, count);
    let n = examples.len();
    let (questions, cost) = run(&app, &state, "modeled", Tier::Smart, req, None, |r| {
        tasks::parse_modeled(&r.text, &topics, n, count)
    })
    .await?;
    Ok(ExamReadResult {
        questions,
        cost_usd: micros_to_dollars(cost),
    })
}

// ---- Worksheets and textbook problems ---------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorksheetGradeResult {
    answers: Vec<WorksheetAnswer>,
    cost_usd: f64,
}

#[tauri::command]
pub fn ai_estimate_worksheet(
    app: AppHandle,
    questions: Vec<WorksheetQuestion>,
    work: ExamPart,
) -> CmdResult<Estimate> {
    estimate(&app, &tasks::worksheet_grade_request(&questions, work, Settings::load(&app).ai.grading), Tier::Smart)
}

/// Grades a solved worksheet from pictures of its pages, with the stronger model.
#[tauri::command]
pub async fn ai_grade_worksheet(
    app: AppHandle,
    state: State<'_, AiState>,
    questions: Vec<WorksheetQuestion>,
    work: ExamPart,
) -> CmdResult<WorksheetGradeResult> {
    if work.images.is_empty() && work.text.trim().is_empty() {
        return Err("Upload your solved worksheet first.".into());
    }
    check_pages(&[&work])?;
    let req = tasks::worksheet_grade_request(&questions, work, Settings::load(&app).ai.grading);
    let (answers, cost) = run(&app, &state, "worksheet-grade", Tier::Smart, req, None, |r| {
        tasks::parse_worksheet_grades(&r.text, &questions)
    })
    .await?;
    Ok(WorksheetGradeResult {
        answers,
        cost_usd: micros_to_dollars(cost),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextbookResult {
    problems: Vec<TextbookProblem>,
    cost_usd: f64,
}

#[tauri::command]
pub fn ai_estimate_textbook(
    app: AppHandle,
    book: String,
    topics: Vec<String>,
    pages: ExamPart,
    count: u32,
) -> CmdResult<Estimate> {
    estimate(&app, &tasks::textbook_request(&book, &topics, pages, count), Tier::Smart)
}

/// Copies practice problems printed in a textbook's pages.
#[tauri::command]
pub async fn ai_textbook_problems(
    app: AppHandle,
    state: State<'_, AiState>,
    book: String,
    topics: Vec<String>,
    pages: ExamPart,
    count: u32,
) -> CmdResult<TextbookResult> {
    check_pages(&[&pages])?;
    let req = tasks::textbook_request(&book, &topics, pages, count);
    let (problems, cost) = run(&app, &state, "textbook", Tier::Smart, req, None, |r| {
        tasks::parse_textbook(&r.text, &topics, count)
    })
    .await?;
    Ok(TextbookResult {
        problems,
        cost_usd: micros_to_dollars(cost),
    })
}

// ---- Projects ---------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWriteResult {
    brief: ProjectBrief,
    cost_usd: f64,
}

#[tauri::command]
pub fn ai_estimate_project(app: AppHandle, ask: ProjectAsk) -> CmdResult<Estimate> {
    estimate(&app, &project_tasks::project_request(&ask), Tier::Smart)
}

/// Writes a project for a topic: brief, rubric, and starter files, tests or
/// a drawing as asked.
#[tauri::command]
pub async fn ai_write_project(app: AppHandle, state: State<'_, AiState>, ask: ProjectAsk) -> CmdResult<ProjectWriteResult> {
    let req = project_tasks::project_request(&ask);
    let (brief, cost) = run(&app, &state, "project-write", Tier::Smart, req, None, |r| project_tasks::parse_project(&r.text)).await?;
    Ok(ProjectWriteResult { brief, cost_usd: micros_to_dollars(cost) })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGradeResult {
    grade: ProjectGrade,
    cost_usd: f64,
}

#[tauri::command]
pub fn ai_estimate_project_grade(
    app: AppHandle,
    brief: ProjectBrief,
    work: ExamPart,
    measured: Vec<SpecCheck>,
    measured_text: String,
    unread: Vec<String>,
) -> CmdResult<Estimate> {
    estimate(&app, &project_tasks::project_grade_request(&brief, work, &measured, &measured_text, &unread), Tier::Smart)
}

/// Grades a handed-in project against its rubric, with the stronger model.
#[tauri::command]
pub async fn ai_grade_project(
    app: AppHandle,
    state: State<'_, AiState>,
    brief: ProjectBrief,
    work: ExamPart,
    measured: Vec<SpecCheck>,
    measured_text: String,
    unread: Vec<String>,
) -> CmdResult<ProjectGradeResult> {
    if work.images.is_empty() && work.text.trim().is_empty() && measured.is_empty() && measured_text.trim().is_empty() {
        return Err("None of these files can be read. Add your source files, an exported STEP or STL, or screenshots.".into());
    }
    check_pages(&[&work])?;
    let req = project_tasks::project_grade_request(&brief, work, &measured, &measured_text, &unread);
    let (grade, cost) = run(&app, &state, "project-grade", Tier::Smart, req, None, |r| {
        project_tasks::parse_project_grade(&r.text, &brief, &measured)
    })
    .await?;
    Ok(ProjectGradeResult { grade, cost_usd: micros_to_dollars(cost) })
}
