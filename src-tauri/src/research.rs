//! Tools the tutor uses on the internet: web search (Tavily, Brave or Exa,
//! with the learner's own key) and reading a page. Both are off until turned
//! on in Settings → Tutor. Searches are billed by the search service, not
//! counted toward StudyAid's AI spending cap.

use std::sync::OnceLock;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use studyaid_core::tutor::{tools, OutsideCall, OutsideReply};
use tauri::AppHandle;

use crate::secrets::{self, KeyStorage};
use crate::settings::Settings;

type CmdResult<T> = Result<T, String>;

/// The most page text the tutor gets at once.
const PAGE_CHARS: usize = 30_000;
const MAX_BYTES: usize = 8 * 1024 * 1024;
const RESULTS: usize = 6;

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(10))
            .user_agent("Mozilla/5.0 (compatible; StudyAid tutor)")
            .build()
            .unwrap_or_default()
    })
}

/// Whether the tutor is offered web tools: turned on, with a key for the
/// chosen search service.
pub(crate) fn available(s: &Settings) -> bool {
    s.ai.tutor.research && secrets::get_named(search_service(s)).is_some()
}

fn search_service(s: &Settings) -> &'static str {
    match s.ai.tutor.search.as_str() {
        "brave" => "brave",
        "exa" => "exa",
        _ => "tavily",
    }
}

pub(crate) async fn run(app: &AppHandle, c: &OutsideCall) -> OutsideReply {
    let s = Settings::load(app);
    let result = if !s.ai.tutor.research {
        Err("Web research is turned off in Settings → Tutor.".to_string())
    } else {
        match c.name.as_str() {
            tools::WEB_SEARCH => {
                let q = c.input["query"].as_str().unwrap_or("").trim().to_string();
                if q.is_empty() {
                    Err("Give a query.".into())
                } else {
                    search(search_service(&s), &q).await
                }
            }
            tools::FETCH_PAGE => fetch_page(c.input["url"].as_str().unwrap_or("")).await,
            other => Err(format!("There's no tool called {other}.")),
        }
    };
    let (content, is_error) = match result {
        Ok(t) => (t, false),
        Err(e) => (e, true),
    };
    OutsideReply {
        id: c.id.clone(),
        content,
        is_error,
        png: None,
    }
}

struct Hit {
    title: String,
    url: String,
    snippet: String,
}

async fn search(service: &str, query: &str) -> CmdResult<String> {
    let (key, _) = secrets::get_named(service)
        .ok_or_else(|| format!("There's no {} key in Settings → Tutor.", label(service)))?;
    let req = match service {
        "brave" => client()
            .get(
                reqwest::Url::parse_with_params(
                    "https://api.search.brave.com/res/v1/web/search",
                    &[("q", query), ("count", &RESULTS.to_string())],
                )
                .map_err(|e| e.to_string())?,
            )
            .header("X-Subscription-Token", key)
            .header("Accept", "application/json"),
        "exa" => client()
            .post("https://api.exa.ai/search")
            .header("x-api-key", key)
            .json(&json!({"query": query, "numResults": RESULTS, "contents": {"text": {"maxCharacters": 600}}})),
        _ => client()
            .post("https://api.tavily.com/search")
            .bearer_auth(key)
            .json(&json!({"query": query, "max_results": RESULTS})),
    };
    let res = req.send().await.map_err(friendly)?;
    let status = res.status();
    let body: Value = res.json().await.map_err(friendly)?;
    if !status.is_success() {
        let msg = body["error"]["message"]
            .as_str()
            .or(body["error"].as_str())
            .or(body["detail"]["error"].as_str())
            .or(body["message"].as_str())
            .unwrap_or("");
        return Err(match status.as_u16() {
            401 | 403 => format!(
                "{} didn't accept the key in Settings → Tutor.",
                label(service)
            ),
            429 => format!(
                "{} says too many searches; try again later.",
                label(service)
            ),
            _ => format!("{} answered {status}. {msg}", label(service)),
        });
    }
    let hits = parse_hits(service, &body);
    if hits.is_empty() {
        return Ok(format!("No results for \"{query}\"."));
    }
    Ok(hits
        .iter()
        .map(|h| format!("- {} ({})\n  {}", h.title, h.url, h.snippet))
        .collect::<Vec<_>>()
        .join("\n"))
}

fn parse_hits(service: &str, body: &Value) -> Vec<Hit> {
    let (list, snippet) = match service {
        "brave" => (&body["web"]["results"], "description"),
        "exa" => (&body["results"], "text"),
        _ => (&body["results"], "content"),
    };
    list.as_array()
        .map(|a| {
            a.iter()
                .filter_map(|r| {
                    Some(Hit {
                        title: r["title"].as_str().unwrap_or("").trim().to_string(),
                        url: r["url"].as_str()?.to_string(),
                        snippet: short(&html_to_text(r[snippet].as_str().unwrap_or("")), 500),
                    })
                })
                .take(RESULTS)
                .collect()
        })
        .unwrap_or_default()
}

async fn fetch_page(url: &str) -> CmdResult<String> {
    let u = reqwest::Url::parse(url.trim()).map_err(|_| "That isn't a web address.".to_string())?;
    if !matches!(u.scheme(), "http" | "https") {
        return Err("Only http and https pages can be read.".into());
    }
    let mut res = client().get(u).send().await.map_err(friendly)?;
    if !res.status().is_success() {
        return Err(format!("The site answered {}.", res.status()));
    }
    let kind = res
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_lowercase();
    if kind.contains("pdf") {
        return Err("That's a PDF; ask the learner to save it into their library (Add link) so you can read it with look.".into());
    }
    let mut data = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(friendly)? {
        data.extend_from_slice(&chunk);
        if data.len() > MAX_BYTES {
            break;
        }
    }
    let raw = String::from_utf8_lossy(&data);
    let text = if kind.contains("html") || raw.trim_start().starts_with('<') {
        page_text(&raw)
    } else {
        raw.to_string()
    };
    let text = text.trim();
    if text.is_empty() {
        return Err("The page has no readable text (it may need JavaScript).".into());
    }
    let mut out = format!("{}\n\n", res.url());
    out.push_str(&short(text, PAGE_CHARS));
    Ok(out)
}

fn short(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        return s.to_string();
    }
    let t: String = s.chars().take(n).collect();
    format!("{t}…")
}

fn friendly(e: reqwest::Error) -> String {
    if e.is_timeout() {
        "The site took too long to answer.".into()
    } else if e.is_connect() {
        "Couldn't reach the site. Check the internet connection.".into()
    } else {
        format!("The request failed ({e}).")
    }
}

fn label(service: &str) -> &'static str {
    match service {
        "brave" => "Brave Search",
        "exa" => "Exa",
        "deepgram" => "Deepgram",
        _ => "Tavily",
    }
}

/// A page's readable text: the article (or main part) when there is one,
/// without scripts, styles, menus and footers.
pub(crate) fn page_text(html: &str) -> String {
    let lower = html.to_lowercase();
    let body = ["<article", "<main"]
        .iter()
        .find_map(|tag| {
            let start = lower.find(tag)?;
            let close = format!("</{}", &tag[1..]);
            let end = lower[start..].find(&close).map(|e| start + e)?;
            Some(&html[start..end])
        })
        .unwrap_or(html);
    html_to_text(body)
}

/// Tags taken out with everything inside them.
const DROP: &[&str] = &[
    "script", "style", "noscript", "svg", "nav", "header", "footer", "aside", "form", "head",
    "template", "iframe",
];
const BLOCK: &[&str] = &[
    "p",
    "div",
    "br",
    "li",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "tr",
    "section",
    "article",
    "blockquote",
    "pre",
    "table",
    "ul",
    "ol",
    "dd",
    "dt",
    "figcaption",
];

pub(crate) fn html_to_text(html: &str) -> String {
    let mut out = String::with_capacity(html.len() / 3);
    let mut rest = html;
    let mut skip: Option<String> = None;
    while let Some(lt) = rest.find('<') {
        if skip.is_none() {
            out.push_str(&decode(&rest[..lt]));
        }
        let after = &rest[lt + 1..];
        if after.starts_with("!--") {
            rest = after.find("-->").map(|e| &after[e + 3..]).unwrap_or("");
            continue;
        }
        let Some(gt) = after.find('>') else {
            rest = "";
            break;
        };
        let tag = &after[..gt];
        rest = &after[gt + 1..];
        let closing = tag.starts_with('/');
        let name: String = tag
            .trim_start_matches('/')
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect::<String>()
            .to_lowercase();
        if let Some(s) = &skip {
            if closing && *s == name {
                skip = None;
            }
            continue;
        }
        if !closing && DROP.contains(&name.as_str()) && !tag.ends_with('/') {
            skip = Some(name);
            continue;
        }
        if BLOCK.contains(&name.as_str()) {
            out.push('\n');
            if name == "li" && !closing {
                out.push_str("- ");
            }
        } else if name == "td" || name == "th" {
            out.push(' ');
        }
    }
    if skip.is_none() {
        out.push_str(&decode(rest));
    }
    // Tidy the spacing: single spaces, at most one blank line.
    let mut tidy = String::with_capacity(out.len());
    let mut blank = 0;
    for line in out.lines() {
        let line = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if line.is_empty() || line == "-" {
            blank += 1;
            if blank == 1 && !tidy.is_empty() {
                tidy.push('\n');
            }
            continue;
        }
        blank = 0;
        tidy.push_str(&line);
        tidy.push('\n');
    }
    tidy.trim().to_string()
}

fn decode(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        let Some(semi) = after.find(';').filter(|&i| i <= 10) else {
            out.push('&');
            rest = after;
            continue;
        };
        let ent = &after[..semi];
        let ch = match ent {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" | "#39" => Some('\''),
            "nbsp" => Some(' '),
            "ndash" => Some('–'),
            "mdash" => Some('—'),
            "hellip" => Some('…'),
            "rsquo" | "lsquo" => Some('\''),
            "rdquo" | "ldquo" => Some('"'),
            e if e.starts_with("#x") || e.starts_with("#X") => u32::from_str_radix(&e[2..], 16)
                .ok()
                .and_then(char::from_u32),
            e if e.starts_with('#') => e[1..].parse().ok().and_then(char::from_u32),
            _ => None,
        };
        match ch {
            Some(c) => {
                out.push(c);
                rest = &after[semi + 1..];
            }
            None => {
                out.push('&');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

// ---- Keys for search and dictation ---------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceKey {
    name: String,
    label: String,
    storage: Option<KeyStorage>,
}

/// Which services have a key saved (never the keys themselves).
#[tauri::command]
pub fn service_keys() -> Vec<ServiceKey> {
    secrets::SERVICES
        .iter()
        .map(|n| ServiceKey {
            name: n.to_string(),
            label: label(n).to_string(),
            storage: secrets::get_named(n).map(|(_, s)| s),
        })
        .collect()
}

#[tauri::command]
pub fn service_key_set(name: String, key: String) -> CmdResult<KeyStorage> {
    if !secrets::SERVICES.contains(&name.as_str()) {
        return Err(format!("There's no service called {name}."));
    }
    let key = key.trim();
    if key.len() < 8 || key.contains(char::is_whitespace) {
        return Err("That doesn't look like a key. Paste the whole key.".into());
    }
    Ok(secrets::set_named(&name, key))
}

#[tauri::command]
pub fn service_key_delete(name: String) -> CmdResult<()> {
    if !secrets::SERVICES.contains(&name.as_str()) {
        return Err(format!("There's no service called {name}."));
    }
    secrets::delete_named(&name);
    Ok(())
}

// ---- Dictation with Deepgram ---------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Dictated {
    text: String,
}

/// Speech to text with Deepgram. `wav` is a base64 WAV clip `seconds` long.
/// Billed by Deepgram on the learner's account.
#[tauri::command]
pub async fn dictate_deepgram(wav: String, seconds: f64) -> CmdResult<Dictated> {
    use studyaid_core::ai::speech;
    if !(seconds > 0.0 && seconds <= speech::MAX_SECONDS) {
        return Err("Recordings can be up to five minutes long.".into());
    }
    let (key, _) =
        secrets::get_named("deepgram").ok_or("There's no Deepgram key in Settings → Tutor.")?;
    let audio = speech::decode_base64(&wav).ok_or("The recording couldn't be read.")?;
    let res = client()
        .post("https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true&punctuate=true")
        .header("Authorization", format!("Token {key}"))
        .header("Content-Type", "audio/wav")
        .timeout(Duration::from_secs(120))
        .body(audio)
        .send()
        .await
        .map_err(friendly)?;
    let status = res.status();
    let body: Value = res.json().await.map_err(friendly)?;
    if !status.is_success() {
        return Err(match status.as_u16() {
            401 | 403 => "Deepgram didn't accept the key in Settings → Tutor.".into(),
            402 => "Deepgram says the account is out of credit.".into(),
            _ => format!(
                "Deepgram answered {status}. {}",
                body["err_msg"].as_str().unwrap_or("")
            ),
        });
    }
    Ok(Dictated {
        text: transcript(&body),
    })
}

fn transcript(body: &Value) -> String {
    body["results"]["channels"][0]["alternatives"][0]["transcript"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pages_read_as_text() {
        let html = r#"<html><head><title>T</title><style>p{}</style></head><body>
            <nav><a href="/">Home</a></nav>
            <article><h1>Speed &amp; velocity</h1><p>Speed is <b>distance</b> over&nbsp;time.</p>
            <script>alert(1)</script><ul><li>One</li><li>Two &#8211; three</li></ul></article>
            <footer>© 2026</footer></body></html>"#;
        let t = page_text(html);
        assert!(t.starts_with("Speed & velocity"), "{t}");
        assert!(t.contains("Speed is distance over time."));
        assert!(t.contains("- One") && t.contains("- Two – three"));
        assert!(!t.contains("alert") && !t.contains("Home") && !t.contains("2026"));
    }

    #[test]
    fn search_results_are_read_for_each_service() {
        let tavily = json!({"results": [{"title": "Speed", "url": "https://a.example", "content": "Speed is <b>fast</b>"}]});
        let brave = json!({"web": {"results": [{"title": "V", "url": "https://b.example", "description": "Velocity"}]}});
        let exa =
            json!({"results": [{"title": "E", "url": "https://c.example", "text": "Exa text"}]});
        assert_eq!(parse_hits("tavily", &tavily)[0].snippet, "Speed is fast");
        assert_eq!(parse_hits("brave", &brave)[0].url, "https://b.example");
        assert_eq!(parse_hits("exa", &exa)[0].snippet, "Exa text");
        assert!(parse_hits("exa", &json!({})).is_empty());
    }

    #[test]
    fn deepgram_transcripts_are_read() {
        let b =
            json!({"results": {"channels": [{"alternatives": [{"transcript": " hello there "}]}]}});
        assert_eq!(transcript(&b), "hello there");
        assert_eq!(transcript(&json!({})), "");
    }
}
