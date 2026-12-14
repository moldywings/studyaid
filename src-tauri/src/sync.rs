//! Syncing the library through the learner's own Google Drive.
//!
//! Signing in uses Google's flow for desktop apps: the browser opens Google's
//! sign-in page, and Google hands the result back to a one-time listener on
//! this computer (127.0.0.1). The app asks only for its own hidden app-data
//! folder in Drive (`drive.appdata`), so it can't see any of the learner's
//! other files. The sign-in is kept in the system's password storage.
//!
//! Each library is one folder in that app-data space; each file of the
//! library is one Drive file in it, named by its path in the library. The
//! merging itself happens in `studyaid_core::sync`.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::Engine;
use reqwest::blocking::{Client, RequestBuilder, Response};
use reqwest::{StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use studyaid_core::sync::{self as core_sync, Remote, RemoteFile, SyncReport, Syncer};
use studyaid_core::Vault;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;

use crate::settings::Settings;
use crate::{err, secrets, AppState, CmdResult};

const AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const SCOPE: &str = "https://www.googleapis.com/auth/drive.appdata";
const FILES: &str = "https://www.googleapis.com/drive/v3/files";
const UPLOAD: &str = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER_MIME: &str = "application/vnd.google-apps.folder";
const FILE_FIELDS: &str = "id,name,md5Checksum,modifiedTime,size";
/// Where the sign-in is kept in the system's password storage.
const TOKEN_KEY: &str = "google-drive-sync";
/// Files larger than this go up in a resumable upload.
const SIMPLE_LIMIT: usize = 4 * 1024 * 1024;
/// How long the sign-in page may take.
const SIGN_IN_WAIT: Duration = Duration::from_secs(300);
/// Minutes between automatic syncs.
const AUTO_EVERY: Duration = Duration::from_secs(10 * 60);

static RUNNING: AtomicBool = AtomicBool::new(false);
static CANCEL_SIGN_IN: AtomicBool = AtomicBool::new(false);
/// The vault the schedule last synced, and when.
static LAST_AUTO: Mutex<Option<(PathBuf, Instant)>> = Mutex::new(None);

/// The Google sign-in client this build of StudyAid uses. Release builds get
/// it from the build's secrets; anyone building StudyAid themselves can set
/// the same variables when running it.
fn client() -> Option<(String, String)> {
    let pick = |run: Option<String>, built: Option<&str>| {
        run.filter(|s| !s.trim().is_empty())
            .or_else(|| built.filter(|s| !s.trim().is_empty()).map(str::to_string))
    };
    let id = pick(
        std::env::var("STUDYAID_GOOGLE_CLIENT_ID").ok(),
        option_env!("STUDYAID_GOOGLE_CLIENT_ID"),
    )?;
    // Google issues a "secret" for desktop clients too, though it can't be
    // kept secret in an installed app; Google expects it to be shipped.
    let secret = pick(
        std::env::var("STUDYAID_GOOGLE_CLIENT_SECRET").ok(),
        option_env!("STUDYAID_GOOGLE_CLIENT_SECRET"),
    )
    .unwrap_or_default();
    Some((id, secret))
}

fn http() -> Client {
    Client::builder()
        .timeout(Duration::from_secs(120))
        .user_agent(concat!("StudyAid/", env!("CARGO_PKG_VERSION")))
        .build()
        .unwrap_or_default()
}

fn form(pairs: &[(&str, &str)]) -> String {
    let mut u = Url::parse("http://x/").expect("static url");
    {
        let mut q = u.query_pairs_mut();
        for (k, v) in pairs {
            q.append_pair(k, v);
        }
    }
    u.query().unwrap_or_default().to_string()
}

fn url(base: &str, pairs: &[(&str, &str)]) -> String {
    let mut u = Url::parse(base).expect("static url");
    {
        let mut q = u.query_pairs_mut();
        for (k, v) in pairs {
            q.append_pair(k, v);
        }
    }
    u.to_string()
}

/// Sends a request, trying again when Google says it's busy.
fn send(make: impl Fn() -> RequestBuilder) -> Result<Response, String> {
    let mut wait = Duration::from_millis(500);
    for attempt in 0..5 {
        match make().send() {
            Ok(r)
                if r.status() == StatusCode::TOO_MANY_REQUESTS || r.status().is_server_error() =>
            {
                if attempt == 4 {
                    return Err(problem(r));
                }
            }
            Ok(r) if r.status() == StatusCode::FORBIDDEN => {
                // Rate limits come back as 403 with a reason.
                let text = r.text().unwrap_or_default();
                if !(text.contains("rateLimitExceeded") || text.contains("userRateLimitExceeded"))
                    || attempt == 4
                {
                    return Err(google_message(&text, "Google Drive refused the request."));
                }
            }
            Ok(r) => return Ok(r),
            Err(e) if attempt == 4 => return Err(format!("Couldn't reach Google Drive: {e}")),
            Err(_) => {}
        }
        std::thread::sleep(wait);
        wait *= 2;
    }
    Err("Google Drive is busy. Try again in a minute.".into())
}

fn google_message(body: &str, fallback: &str) -> String {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            v["error"]["message"]
                .as_str()
                .or(v["error_description"].as_str())
                .map(str::to_string)
        })
        .unwrap_or_else(|| fallback.to_string())
}

fn problem(r: Response) -> String {
    let status = r.status();
    let text = r.text().unwrap_or_default();
    google_message(&text, &format!("Google Drive answered {status}."))
}

fn ok(r: Response) -> Result<Response, String> {
    if r.status().is_success() {
        Ok(r)
    } else {
        Err(problem(r))
    }
}

// ---- Where things are kept on this computer ------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    email: String,
}

/// Which cloud library each vault on this computer syncs with.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Link {
    /// The library's folder in Drive.
    id: String,
    name: String,
}

fn sync_dir(app: &AppHandle) -> CmdResult<PathBuf> {
    Ok(app.path().app_data_dir().map_err(err)?.join("sync"))
}

fn read_json<T: for<'de> Deserialize<'de> + Default>(p: PathBuf) -> T {
    std::fs::read_to_string(p)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn write_json<T: Serialize>(p: PathBuf, v: &T) -> CmdResult<()> {
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d).map_err(err)?;
    }
    std::fs::write(p, serde_json::to_vec_pretty(v).map_err(err)?).map_err(err)
}

fn links(app: &AppHandle) -> CmdResult<HashMap<String, Link>> {
    Ok(read_json(sync_dir(app)?.join("links.json")))
}

fn vault_key(v: &Vault) -> String {
    v.root().to_string_lossy().into_owned()
}

fn link_of(app: &AppHandle, v: &Vault) -> Option<Link> {
    links(app).ok()?.remove(&vault_key(v))
}

fn set_link(app: &AppHandle, v: &Vault, link: Option<Link>) -> CmdResult<()> {
    let mut all = links(app)?;
    match link {
        Some(l) => all.insert(vault_key(v), l),
        None => all.remove(&vault_key(v)),
    };
    write_json(sync_dir(app)?.join("links.json"), &all)
}

fn account(app: &AppHandle) -> Option<Account> {
    secrets::get_named(TOKEN_KEY)?;
    let a: Account = read_json(sync_dir(app).ok()?.join("account.json"));
    Some(a)
}

fn state_dir(app: &AppHandle, v: &Vault, link: &Link) -> CmdResult<PathBuf> {
    let base = app.path().app_data_dir().map_err(err)?;
    Ok(core_sync::state_dir(
        &base,
        &format!("{}-{}", link.id, crate::backups::path_tag(v.root())),
    ))
}

fn current_vault(state: &State<AppState>) -> CmdResult<Vault> {
    state
        .vault
        .lock()
        .map_err(err)?
        .clone()
        .ok_or_else(|| "No library is open.".to_string())
}

// ---- Signing in ----------------------------------------------------------

fn b64(data: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(data)
}

/// Waits for Google to send the browser back with the sign-in code.
fn wait_for_code(listener: TcpListener, expect_state: &str) -> CmdResult<String> {
    listener.set_nonblocking(true).map_err(err)?;
    let started = Instant::now();
    loop {
        if CANCEL_SIGN_IN.load(Ordering::SeqCst) {
            return Err("Sign-in canceled.".into());
        }
        if started.elapsed() > SIGN_IN_WAIT {
            return Err("Sign-in took too long. Try again.".into());
        }
        let (mut stream, _) = match listener.accept() {
            Ok(s) => s,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(150));
                continue;
            }
            Err(e) => return Err(err(e)),
        };
        let _ = stream.set_nonblocking(false);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let mut buf = Vec::new();
        let mut chunk = [0u8; 2048];
        while !buf.windows(4).any(|w| w == b"\r\n\r\n") && buf.len() < 16 * 1024 {
            match stream.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
            }
        }
        let head = String::from_utf8_lossy(&buf);
        let target = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .unwrap_or("/");
        let Ok(u) = Url::parse(&format!("http://127.0.0.1{target}")) else {
            continue;
        };
        let q: HashMap<String, String> = u.query_pairs().into_owned().collect();
        if !q.contains_key("code") && !q.contains_key("error") {
            // The browser asking for a favicon or similar.
            let _ = stream.write_all(
                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
            continue;
        }
        let good =
            q.get("state").map(String::as_str) == Some(expect_state) && q.contains_key("code");
        let page = if good {
            "<h2>Signed in</h2><p>You can close this tab and go back to StudyAid.</p>"
        } else {
            "<h2>Sign-in didn't finish</h2><p>Go back to StudyAid and try again.</p>"
        };
        let body = format!(
            "<!doctype html><meta charset=utf-8><title>StudyAid</title><body style=\"font-family:system-ui;padding:40px\">{page}</body>"
        );
        let _ = stream.write_all(
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .as_bytes(),
        );
        if let Some(e) = q.get("error") {
            return Err(if e == "access_denied" {
                "Sign-in was canceled in the browser.".into()
            } else {
                format!("Google sign-in failed: {e}")
            });
        }
        if !good {
            return Err("Sign-in didn't match. Try again.".into());
        }
        return Ok(q["code"].clone());
    }
}

fn sign_in_blocking(app: &AppHandle) -> CmdResult<String> {
    let (id, secret) = client()
        .ok_or("Sync isn't set up in this build of StudyAid (it has no Google sign-in client).")?;
    CANCEL_SIGN_IN.store(false, Ordering::SeqCst);
    let listener = TcpListener::bind("127.0.0.1:0").map_err(err)?;
    let redirect = format!(
        "http://127.0.0.1:{}",
        listener.local_addr().map_err(err)?.port()
    );
    let verifier = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let challenge = b64(&Sha256::digest(verifier.as_bytes()));
    let st = uuid::Uuid::new_v4().simple().to_string();
    let auth = url(
        AUTH_URL,
        &[
            ("client_id", &id),
            ("redirect_uri", &redirect),
            ("response_type", "code"),
            ("scope", SCOPE),
            ("code_challenge", &challenge),
            ("code_challenge_method", "S256"),
            ("state", &st),
            ("access_type", "offline"),
            ("prompt", "consent"),
        ],
    );
    app.opener()
        .open_url(&auth, None::<&str>)
        .map_err(|e| format!("Couldn't open the browser: {e}"))?;
    let code = wait_for_code(listener, &st)?;

    let body = form(&[
        ("code", &code),
        ("client_id", &id),
        ("client_secret", &secret),
        ("redirect_uri", &redirect),
        ("grant_type", "authorization_code"),
        ("code_verifier", &verifier),
    ]);
    let http = http();
    let r = send(|| {
        http.post(TOKEN_URL)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .body(body.clone())
    })?;
    let v: Value = ok(r)?.json().map_err(err)?;
    let refresh = v["refresh_token"]
        .as_str()
        .ok_or("Google didn't return a lasting sign-in. Try again.")?;
    let access = v["access_token"].as_str().unwrap_or_default().to_string();
    secrets::set_named(TOKEN_KEY, refresh);

    let email = http
        .get(url(
            "https://www.googleapis.com/drive/v3/about",
            &[("fields", "user(emailAddress)")],
        ))
        .bearer_auth(&access)
        .send()
        .ok()
        .and_then(|r| r.json::<Value>().ok())
        .and_then(|v| v["user"]["emailAddress"].as_str().map(str::to_string))
        .unwrap_or_default();
    write_json(
        sync_dir(app)?.join("account.json"),
        &Account {
            email: email.clone(),
        },
    )?;
    Ok(email)
}

/// A fresh access token from the kept sign-in.
fn access_token(http: &Client) -> CmdResult<String> {
    let (id, secret) = client().ok_or("Sync isn't set up in this build of StudyAid.")?;
    let (refresh, _) = secrets::get_named(TOKEN_KEY).ok_or("Sign in to Google Drive first.")?;
    let body = form(&[
        ("client_id", &id),
        ("client_secret", &secret),
        ("refresh_token", &refresh),
        ("grant_type", "refresh_token"),
    ]);
    let r = send(|| {
        http.post(TOKEN_URL)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .body(body.clone())
    })?;
    if r.status() == StatusCode::BAD_REQUEST || r.status() == StatusCode::UNAUTHORIZED {
        let text = r.text().unwrap_or_default();
        if text.contains("invalid_grant") {
            secrets::delete_named(TOKEN_KEY);
            return Err(
                "Your Google sign-in has expired or was removed. Sign in again in Settings, Sync."
                    .into(),
            );
        }
        return Err(google_message(&text, "Google refused the sign-in."));
    }
    let v: Value = ok(r)?.json().map_err(err)?;
    v["access_token"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| "Google didn't return an access token.".into())
}

// ---- Drive ---------------------------------------------------------------

struct Drive {
    http: Client,
    token: String,
}

/// One library's folder in Drive.
struct DriveLibrary<'a> {
    drive: &'a Drive,
    folder: String,
}

fn ms(rfc3339: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(rfc3339)
        .map(|d| d.timestamp_millis())
        .unwrap_or(0)
}

fn rfc3339(ms: i64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)
        .unwrap_or_else(chrono::Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn remote_file(v: &Value) -> Option<RemoteFile> {
    Some(RemoteFile {
        id: v["id"].as_str()?.to_string(),
        path: v["name"].as_str()?.to_string(),
        md5: v["md5Checksum"].as_str().unwrap_or_default().to_string(),
        modified_ms: ms(v["modifiedTime"].as_str().unwrap_or_default()),
        size: v["size"].as_str().and_then(|s| s.parse().ok()).unwrap_or(0),
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CloudLibrary {
    id: String,
    name: String,
    modified: String,
}

impl Drive {
    fn connect() -> CmdResult<Drive> {
        let http = http();
        let token = access_token(&http)?;
        Ok(Drive { http, token })
    }

    /// Every file matching `q` in the app-data space, all pages.
    fn query(&self, q: &str, fields: &str) -> CmdResult<Vec<Value>> {
        let mut out = Vec::new();
        let mut page = String::new();
        loop {
            let mut params = vec![("spaces", "appDataFolder"), ("q", q), ("pageSize", "1000")];
            let f = format!("nextPageToken,files({fields})");
            params.push(("fields", &f));
            if !page.is_empty() {
                params.push(("pageToken", &page));
            }
            let u = url(FILES, &params);
            let r = ok(send(|| self.http.get(&u).bearer_auth(&self.token))?)?;
            let v: Value = r.json().map_err(err)?;
            if let Some(files) = v["files"].as_array() {
                out.extend(files.iter().cloned());
            }
            match v["nextPageToken"].as_str() {
                Some(t) => page = t.to_string(),
                None => return Ok(out),
            }
        }
    }

    fn libraries(&self) -> CmdResult<Vec<CloudLibrary>> {
        let q = format!(
            "'appDataFolder' in parents and mimeType = '{FOLDER_MIME}' and trashed = false"
        );
        let mut out: Vec<CloudLibrary> = self
            .query(&q, "id,name,modifiedTime")?
            .iter()
            .filter_map(|v| {
                Some(CloudLibrary {
                    id: v["id"].as_str()?.to_string(),
                    name: v["name"].as_str()?.to_string(),
                    modified: v["modifiedTime"].as_str().unwrap_or_default().to_string(),
                })
            })
            .collect();
        out.sort_by_key(|l| l.name.to_lowercase());
        Ok(out)
    }

    fn create_library(&self, name: &str) -> CmdResult<CloudLibrary> {
        let meta = json!({ "name": name, "mimeType": FOLDER_MIME, "parents": ["appDataFolder"] });
        let u = url(FILES, &[("fields", "id,name,modifiedTime")]);
        let r = ok(send(|| {
            self.http.post(&u).bearer_auth(&self.token).json(&meta)
        })?)?;
        let v: Value = r.json().map_err(err)?;
        Ok(CloudLibrary {
            id: v["id"].as_str().unwrap_or_default().to_string(),
            name: name.to_string(),
            modified: v["modifiedTime"].as_str().unwrap_or_default().to_string(),
        })
    }

    fn touch(&self, id: &str) {
        let u = format!("{FILES}/{id}");
        let meta = json!({ "modifiedTime": rfc3339(chrono::Utc::now().timestamp_millis()) });
        let _ = send(|| self.http.patch(&u).bearer_auth(&self.token).json(&meta));
    }
}

fn core_err(e: String) -> studyaid_core::Error {
    studyaid_core::Error::Refused(e)
}

impl Remote for DriveLibrary<'_> {
    fn list(&self) -> studyaid_core::Result<Vec<RemoteFile>> {
        let q = format!("'{}' in parents and trashed = false", self.folder);
        Ok(self
            .drive
            .query(&q, FILE_FIELDS)
            .map_err(core_err)?
            .iter()
            .filter_map(remote_file)
            .collect())
    }

    fn download(&self, file: &RemoteFile) -> studyaid_core::Result<Vec<u8>> {
        let u = url(&format!("{FILES}/{}", file.id), &[("alt", "media")]);
        let r = send(|| self.drive.http.get(&u).bearer_auth(&self.drive.token))
            .and_then(ok)
            .map_err(core_err)?;
        Ok(r.bytes().map_err(|e| core_err(e.to_string()))?.to_vec())
    }

    fn upload(
        &self,
        path: &str,
        existing: Option<&str>,
        data: &[u8],
        modified_ms: i64,
    ) -> studyaid_core::Result<RemoteFile> {
        let d = self.drive;
        let mut meta = json!({ "modifiedTime": rfc3339(modified_ms) });
        if existing.is_none() {
            meta["name"] = json!(path);
            meta["parents"] = json!([self.folder]);
        }
        let target = match existing {
            Some(id) => format!("{UPLOAD}/{id}"),
            None => UPLOAD.to_string(),
        };
        let start = |kind: &str| {
            let u = url(&target, &[("uploadType", kind), ("fields", FILE_FIELDS)]);
            match existing {
                Some(_) => d.http.patch(u),
                None => d.http.post(u),
            }
            .bearer_auth(&d.token)
        };
        let r = if data.len() <= SIMPLE_LIMIT {
            let boundary = format!("studyaid-{}", uuid::Uuid::new_v4().simple());
            let mut body = Vec::with_capacity(data.len() + 512);
            body.extend_from_slice(
                format!(
                    "--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n--{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n"
                )
                .as_bytes(),
            );
            body.extend_from_slice(data);
            body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
            send(|| {
                start("multipart")
                    .header("Content-Type", format!("multipart/related; boundary={boundary}"))
                    .body(body.clone())
            })
        } else {
            send(|| {
                start("resumable")
                    .header("X-Upload-Content-Type", "application/octet-stream")
                    .header("X-Upload-Content-Length", data.len().to_string())
                    .json(&meta)
            })
            .and_then(ok)
            .and_then(|r| {
                let session = r
                    .headers()
                    .get("location")
                    .and_then(|h| h.to_str().ok())
                    .ok_or("Google Drive didn't start the upload.")?
                    .to_string();
                let body = data.to_vec();
                send(|| d.http.put(&session).bearer_auth(&d.token).body(body.clone()))
            })
        }
        .and_then(ok)
        .map_err(core_err)?;
        let v: Value = r.json().map_err(|e| core_err(e.to_string()))?;
        remote_file(&v)
            .ok_or_else(|| core_err("Google Drive gave an odd answer to an upload.".into()))
    }

    fn delete(&self, id: &str) -> studyaid_core::Result<()> {
        let u = format!("{FILES}/{id}");
        let r =
            send(|| self.drive.http.delete(&u).bearer_auth(&self.drive.token)).map_err(core_err)?;
        if r.status().is_success() || r.status() == StatusCode::NOT_FOUND {
            Ok(())
        } else {
            Err(core_err(problem(r)))
        }
    }
}

// ---- Running a sync ------------------------------------------------------

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProgressEvent {
    done: usize,
    total: usize,
}

/// Syncs `v` now. Only one sync runs at a time.
fn run_blocking(app: &AppHandle, v: &Vault) -> CmdResult<SyncReport> {
    if RUNNING.swap(true, Ordering::SeqCst) {
        return Err("A sync is already running.".into());
    }
    struct Done;
    impl Drop for Done {
        fn drop(&mut self) {
            RUNNING.store(false, Ordering::SeqCst);
        }
    }
    let _done = Done;
    let link = link_of(app, v).ok_or("This library isn't linked to Google Drive yet.")?;
    let drive = Drive::connect()?;
    let lib = DriveLibrary {
        drive: &drive,
        folder: link.id.clone(),
    };
    let dir = state_dir(app, v, &link)?;
    let _ = app.emit("sync-started", ());
    let app2 = app.clone();
    let progress = move |done: usize, total: usize| {
        let _ = app2.emit("sync-progress", ProgressEvent { done, total });
    };
    let result = Syncer::new(v, dir).sync(&lib, &progress);
    match &result {
        Ok(report) => {
            if report.uploaded + report.removed_there + report.merged > 0 {
                drive.touch(&link.id);
            }
            let _ = app.emit("sync-done", report.clone());
        }
        Err(e) => {
            let _ = app.emit("sync-failed", e.to_string());
        }
    }
    result.map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SyncStatus {
    /// This build can sign in to Google.
    available: bool,
    /// The Google account signed in, if any ("" when Google didn't say).
    account: Option<String>,
    /// The cloud library this one syncs with.
    linked: Option<String>,
    last: Option<SyncReport>,
    running: bool,
}

#[tauri::command]
pub(crate) fn sync_status(app: AppHandle, state: State<AppState>) -> CmdResult<SyncStatus> {
    let v = state.vault.lock().map_err(err)?.clone();
    let link = v.as_ref().and_then(|v| link_of(&app, v));
    let last = match (&v, &link) {
        (Some(v), Some(l)) => state_dir(&app, v, l)
            .ok()
            .and_then(|d| Syncer::new(v, d).last_report()),
        _ => None,
    };
    Ok(SyncStatus {
        available: client().is_some(),
        account: account(&app).map(|a| a.email),
        linked: link.map(|l| l.name),
        last,
        running: RUNNING.load(Ordering::SeqCst),
    })
}

#[tauri::command]
pub(crate) async fn sync_sign_in(app: AppHandle) -> CmdResult<String> {
    tauri::async_runtime::spawn_blocking(move || sign_in_blocking(&app))
        .await
        .map_err(err)?
}

#[tauri::command]
pub(crate) fn sync_cancel_sign_in() {
    CANCEL_SIGN_IN.store(true, Ordering::SeqCst);
}

/// Forgets the Google sign-in on this computer. Libraries stay linked, so
/// signing in again carries on where syncing left off.
#[tauri::command]
pub(crate) async fn sync_sign_out(app: AppHandle) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some((refresh, _)) = secrets::get_named(TOKEN_KEY) {
            let body = form(&[("token", &refresh)]);
            let _ = http()
                .post("https://oauth2.googleapis.com/revoke")
                .header("Content-Type", "application/x-www-form-urlencoded")
                .body(body)
                .send();
        }
        secrets::delete_named(TOKEN_KEY);
        let _ = std::fs::remove_file(sync_dir(&app)?.join("account.json"));
        Ok(())
    })
    .await
    .map_err(err)?
}

/// The libraries already in the learner's Google Drive.
#[tauri::command]
pub(crate) async fn sync_libraries() -> CmdResult<Vec<CloudLibrary>> {
    tauri::async_runtime::spawn_blocking(|| Drive::connect()?.libraries())
        .await
        .map_err(err)?
}

/// Links the open library with a library in Drive (`library`), or with a
/// new one named after it.
#[tauri::command]
pub(crate) async fn sync_link(
    app: AppHandle,
    state: State<'_, AppState>,
    library: Option<String>,
) -> CmdResult<String> {
    let v = current_vault(&state)?;
    let name = v.name();
    let lib = tauri::async_runtime::spawn_blocking(move || -> CmdResult<CloudLibrary> {
        let drive = Drive::connect()?;
        match library {
            Some(id) => drive
                .libraries()?
                .into_iter()
                .find(|l| l.id == id)
                .ok_or_else(|| "That library is no longer in Google Drive.".to_string()),
            None => drive.create_library(&name),
        }
    })
    .await
    .map_err(err)??;
    let link = Link {
        id: lib.id,
        name: lib.name.clone(),
    };
    // Start from scratch: the first sync keeps everything from both sides.
    Syncer::new(&v, state_dir(&app, &v, &link)?)
        .reset()
        .map_err(err)?;
    set_link(&app, &v, Some(link))?;
    Ok(lib.name)
}

/// Stops syncing the open library. Nothing is deleted on either side.
#[tauri::command]
pub(crate) fn sync_unlink(app: AppHandle, state: State<AppState>) -> CmdResult<()> {
    let v = current_vault(&state)?;
    if let Some(link) = link_of(&app, &v) {
        let _ = Syncer::new(&v, state_dir(&app, &v, &link)?).reset();
    }
    set_link(&app, &v, None)
}

#[tauri::command]
pub(crate) async fn sync_now(app: AppHandle, state: State<'_, AppState>) -> CmdResult<SyncReport> {
    let v = current_vault(&state)?;
    let report = tauri::async_runtime::spawn_blocking(move || {
        let r = run_blocking(&app, &v);
        if r.is_ok() {
            if let Ok(mut last) = LAST_AUTO.lock() {
                *last = Some((v.root().to_path_buf(), Instant::now()));
            }
        }
        r
    })
    .await
    .map_err(err)??;
    Ok(report)
}

/// Syncs the open library in the background: soon after it's opened, then
/// every ten minutes, when the setting is on and the library is linked.
pub(crate) fn start_schedule(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(5));
        loop {
            run_if_due(&app);
            std::thread::sleep(Duration::from_secs(20));
        }
    });
}

fn run_if_due(app: &AppHandle) {
    if !Settings::load(app).sync_auto || client().is_none() || account(app).is_none() {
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
    if link_of(app, &v).is_none() {
        return;
    }
    let due = match LAST_AUTO.lock().ok().and_then(|l| l.clone()) {
        Some((path, at)) => path != v.root() || at.elapsed() >= AUTO_EVERY,
        None => true,
    };
    if !due || RUNNING.load(Ordering::SeqCst) {
        return;
    }
    if let Ok(mut last) = LAST_AUTO.lock() {
        *last = Some((v.root().to_path_buf(), Instant::now()));
    }
    // Failures are reported through the "sync-failed" event.
    let _ = run_blocking(app, &v);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn form_encodes() {
        assert_eq!(form(&[("a", "b c"), ("d", "e&f")]), "a=b+c&d=e%26f");
    }

    #[test]
    fn reads_drive_files() {
        let v = json!({
            "id": "x1",
            "name": "Bio/Cards/c 1.md",
            "md5Checksum": "abc",
            "modifiedTime": "2026-12-14T08:00:00.000Z",
            "size": "12"
        });
        let f = remote_file(&v).unwrap();
        assert_eq!(f.path, "Bio/Cards/c 1.md");
        assert_eq!(f.size, 12);
        assert_eq!(rfc3339(f.modified_ms), "2026-12-14T08:00:00.000Z");
    }
}
