//! Fetching web pages and videos' details for saving into the library. The
//! window can't fetch other sites itself (browsers block it), so it asks
//! here. Only http and https, only when the student adds a link, and with a
//! size limit.

use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};

type CmdResult<T> = Result<T, String>;

/// Biggest page or picture fetched.
const MAX_BYTES: usize = 25 * 1024 * 1024;

/// Sites serve readable pages to browsers, so ask like one.
const BROWSER: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(45))
            .connect_timeout(Duration::from_secs(15))
            .user_agent(BROWSER)
            .build()
            .unwrap_or_default()
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebRequest {
    url: String,
    /// GET when left out.
    #[serde(default)]
    method: Option<String>,
    #[serde(default)]
    headers: HashMap<String, String>,
    #[serde(default)]
    body: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebText {
    status: u16,
    /// Where it ended up, after redirects.
    url: String,
    content_type: String,
    text: String,
}

fn check_url(url: &str) -> CmdResult<reqwest::Url> {
    let u = reqwest::Url::parse(url.trim()).map_err(|_| "That isn't a web address.".to_string())?;
    match u.scheme() {
        "http" | "https" => Ok(u),
        _ => Err("Only web addresses (http or https) can be saved.".into()),
    }
}

fn friendly(e: reqwest::Error) -> String {
    if e.is_timeout() {
        "The site took too long to answer.".into()
    } else if e.is_connect() {
        "Couldn't reach the site. Check your internet connection.".into()
    } else {
        format!("Couldn't load it ({e}).")
    }
}

async fn send(req: &WebRequest) -> CmdResult<(reqwest::Response, Vec<u8>)> {
    let url = check_url(&req.url)?;
    let method = match req.method.as_deref().unwrap_or("GET") {
        "POST" => reqwest::Method::POST,
        _ => reqwest::Method::GET,
    };
    let mut r = client().request(method, url);
    for (k, v) in &req.headers {
        r = r.header(k, v);
    }
    if let Some(b) = &req.body {
        r = r.body(b.clone());
    }
    let mut res = r.send().await.map_err(friendly)?;
    if res.content_length().is_some_and(|n| n as usize > MAX_BYTES) {
        return Err("That's too big to save (over 25 MB).".into());
    }
    let mut data = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(friendly)? {
        data.extend_from_slice(&chunk);
        if data.len() > MAX_BYTES {
            return Err("That's too big to save (over 25 MB).".into());
        }
    }
    Ok((res, data))
}

/// A page (or an API answer) as text.
#[tauri::command]
pub async fn web_fetch(request: WebRequest) -> CmdResult<WebText> {
    let (res, data) = send(&request).await?;
    let content_type = res
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    // Pages say their encoding in the header or the page; UTF-8 is by far
    // the most common, and the rest read well enough as Latin-1.
    let text = match String::from_utf8(data) {
        Ok(t) => t,
        Err(e) => e.into_bytes().iter().map(|&b| b as char).collect(),
    };
    Ok(WebText {
        status: res.status().as_u16(),
        url: res.url().to_string(),
        content_type,
        text,
    })
}

/// A file (a picture or a PDF) as bytes. Fails unless the site says OK.
#[tauri::command]
pub async fn web_fetch_bytes(url: String) -> CmdResult<tauri::ipc::Response> {
    let (res, data) = send(&WebRequest {
        url,
        method: None,
        headers: HashMap::new(),
        body: None,
    })
    .await?;
    if !res.status().is_success() {
        return Err(format!("The site answered {}.", res.status()));
    }
    Ok(tauri::ipc::Response::new(data))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_web_addresses() {
        assert!(check_url("https://example.com/a").is_ok());
        assert!(check_url(" http://example.com ").is_ok());
        assert!(check_url("file:///etc/passwd").is_err());
        assert!(check_url("javascript:alert(1)").is_err());
        assert!(check_url("not a url").is_err());
    }
}
