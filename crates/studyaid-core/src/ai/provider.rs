//! How to talk to each AI provider: building the HTTP request and reading the
//! answer and token usage back. Nothing here touches the network, so the
//! shapes can be tested; the desktop shell sends the requests.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::pricing::Price;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderKind {
    Anthropic,
    OpenAi,
    Gemini,
    OpenRouter,
    Ollama,
}

impl ProviderKind {
    pub const ALL: [ProviderKind; 5] = [
        ProviderKind::Anthropic,
        ProviderKind::OpenAi,
        ProviderKind::Gemini,
        ProviderKind::OpenRouter,
        ProviderKind::Ollama,
    ];

    pub fn id(self) -> &'static str {
        match self {
            ProviderKind::Anthropic => "anthropic",
            ProviderKind::OpenAi => "openai",
            ProviderKind::Gemini => "gemini",
            ProviderKind::OpenRouter => "openrouter",
            ProviderKind::Ollama => "ollama",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            ProviderKind::Anthropic => "Claude",
            ProviderKind::OpenAi => "OpenAI",
            ProviderKind::Gemini => "Gemini",
            ProviderKind::OpenRouter => "OpenRouter",
            ProviderKind::Ollama => "Ollama",
        }
    }

    pub fn needs_key(self) -> bool {
        self != ProviderKind::Ollama
    }

    /// Local models cost nothing and don't count toward the cap.
    pub fn is_free(self) -> bool {
        self == ProviderKind::Ollama
    }

    pub fn default_base_url(self) -> &'static str {
        match self {
            ProviderKind::Anthropic => "https://api.anthropic.com/v1",
            ProviderKind::OpenAi => "https://api.openai.com/v1",
            ProviderKind::Gemini => "https://generativelanguage.googleapis.com/v1beta",
            ProviderKind::OpenRouter => "https://openrouter.ai/api/v1",
            ProviderKind::Ollama => "http://localhost:11434/v1",
        }
    }

    /// Suggested (cheap, strong) models, where the provider's names are
    /// stable enough to suggest. Otherwise the user picks from the list the
    /// provider returns.
    pub fn suggested_models(self) -> Option<(&'static str, &'static str)> {
        match self {
            ProviderKind::Anthropic => Some(("claude-haiku-5-5", "claude-opus-5-5")),
            _ => None,
        }
    }

    /// Thinking models can spend more than the visible answer. For most
    /// providers the output limit covers thinking too; Gemini's may not, so
    /// the worst case allows double.
    pub fn output_allowance(self, max_tokens: u32) -> u64 {
        match self {
            ProviderKind::Gemini => max_tokens as u64 * 2,
            _ => max_tokens as u64,
        }
    }
}

/// One question to a model: instructions, the material, and the limits.
#[derive(Debug, Clone, Default)]
pub struct ChatRequest {
    pub system: String,
    pub user: String,
    pub max_tokens: u32,
    /// When set, the answer must be JSON matching this schema.
    pub json_schema: Option<Value>,
    /// Ask for a quick answer where the model supports it.
    pub quick: bool,
    /// Pictures sent along with the text (for photo grading). Only models
    /// that can read images accept them.
    pub images: Vec<Image>,
}

/// A picture, base64-encoded.
#[derive(Debug, Clone, PartialEq, Eq, Hash, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Image {
    /// `image/jpeg`, `image/png`, `image/webp` or `image/gif`.
    pub media_type: String,
    pub data: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct HttpRequest {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Finish {
    Done,
    /// The answer hit the output limit and is cut off.
    Truncated,
    /// The model or the provider's safety filter declined.
    Refused,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ChatResponse {
    pub text: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub finish: Finish,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    /// Whether it can read images; `None` when the provider doesn't say.
    pub vision: Option<bool>,
    /// Known price, from the provider's list or the built-in table.
    pub price: Option<Price>,
}

fn base(kind: ProviderKind, base_url: &str) -> String {
    let b = base_url.trim();
    let b = if b.is_empty() {
        kind.default_base_url()
    } else {
        b
    };
    b.trim_end_matches('/').to_string()
}

fn anthropic_headers(key: &str) -> Vec<(String, String)> {
    vec![
        ("x-api-key".into(), key.into()),
        ("anthropic-version".into(), "2026-10-21".into()),
        ("content-type".into(), "application/json".into()),
    ]
}

fn bearer(key: &str) -> Vec<(String, String)> {
    let mut h = vec![("content-type".into(), "application/json".into())];
    if !key.is_empty() {
        h.push(("authorization".into(), format!("Bearer {key}")));
    }
    h
}

/// Claude 4.x and earlier don't all take the effort setting.
fn anthropic_supports_effort(model: &str) -> bool {
    model.starts_with("claude-") && !model.contains("-4-") && !model.contains("-3-")
}

fn anthropic_content(req: &ChatRequest) -> Value {
    if req.images.is_empty() {
        return json!(req.user);
    }
    let mut parts: Vec<Value> = req
        .images
        .iter()
        .map(|i| json!({"type": "image", "source": {"type": "base64", "media_type": i.media_type, "data": i.data}}))
        .collect();
    parts.push(json!({"type": "text", "text": req.user}));
    Value::Array(parts)
}

fn openai_content(req: &ChatRequest) -> Value {
    if req.images.is_empty() {
        return json!(req.user);
    }
    let mut parts = vec![json!({"type": "text", "text": req.user})];
    parts.extend(req.images.iter().map(|i| {
        json!({"type": "image_url", "image_url": {"url": format!("data:{};base64,{}", i.media_type, i.data)}})
    }));
    Value::Array(parts)
}

fn gemini_parts(req: &ChatRequest) -> Value {
    let mut parts: Vec<Value> = req
        .images
        .iter()
        .map(|i| json!({"inlineData": {"mimeType": i.media_type, "data": i.data}}))
        .collect();
    parts.push(json!({"text": req.user}));
    Value::Array(parts)
}

pub fn build_chat(
    kind: ProviderKind,
    base_url: &str,
    key: &str,
    model: &str,
    req: &ChatRequest,
) -> HttpRequest {
    let base = base(kind, base_url);
    match kind {
        ProviderKind::Anthropic => {
            let mut body = json!({
                "model": model,
                "max_tokens": req.max_tokens,
                "system": req.system,
                "messages": [{"role": "user", "content": anthropic_content(req)}],
            });
            let mut output_config = serde_json::Map::new();
            if req.quick && anthropic_supports_effort(model) {
                output_config.insert("effort".into(), json!("low"));
            }
            if let Some(schema) = &req.json_schema {
                output_config.insert(
                    "format".into(),
                    json!({"type": "json_schema", "schema": schema}),
                );
            }
            if !output_config.is_empty() {
                body["output_config"] = Value::Object(output_config);
            }
            HttpRequest {
                method: "POST",
                url: format!("{base}/messages"),
                headers: anthropic_headers(key),
                body: Some(body),
            }
        }
        ProviderKind::OpenAi | ProviderKind::OpenRouter | ProviderKind::Ollama => {
            let limit_field = if kind == ProviderKind::OpenAi {
                "max_completion_tokens"
            } else {
                "max_tokens"
            };
            let mut body = json!({
                "model": model,
                "messages": [
                    {"role": "system", "content": req.system},
                    {"role": "user", "content": openai_content(req)},
                ],
            });
            body[limit_field] = json!(req.max_tokens);
            if let Some(schema) = &req.json_schema {
                body["response_format"] = json!({
                    "type": "json_schema",
                    "json_schema": {"name": "result", "strict": true, "schema": schema},
                });
            }
            HttpRequest {
                method: "POST",
                url: format!("{base}/chat/completions"),
                headers: bearer(key),
                body: Some(body),
            }
        }
        ProviderKind::Gemini => {
            let model = model.trim_start_matches("models/");
            let mut config = json!({"maxOutputTokens": req.max_tokens});
            if req.json_schema.is_some() {
                // The schema itself is spelled out in the instructions and
                // the answer is checked, which works on every Gemini model.
                config["responseMimeType"] = json!("application/json");
            }
            let body = json!({
                "systemInstruction": {"parts": [{"text": req.system}]},
                "contents": [{"role": "user", "parts": gemini_parts(req)}],
                "generationConfig": config,
            });
            HttpRequest {
                method: "POST",
                url: format!("{base}/models/{model}:generateContent"),
                headers: vec![
                    ("x-goog-api-key".into(), key.into()),
                    ("content-type".into(), "application/json".into()),
                ],
                body: Some(body),
            }
        }
    }
}

fn u(v: &Value) -> u64 {
    v.as_u64().unwrap_or(0)
}

pub fn parse_chat(kind: ProviderKind, body: &Value) -> Result<ChatResponse, String> {
    match kind {
        ProviderKind::Anthropic => {
            let content = body
                .get("content")
                .and_then(Value::as_array)
                .ok_or("The answer had no content.")?;
            let text: String = content
                .iter()
                .filter(|b| b["type"] == "text")
                .filter_map(|b| b["text"].as_str())
                .collect::<Vec<_>>()
                .join("");
            let usage = &body["usage"];
            let finish = match body["stop_reason"].as_str() {
                Some("max_tokens") => Finish::Truncated,
                Some("refusal") => Finish::Refused,
                _ => Finish::Done,
            };
            Ok(ChatResponse {
                text,
                // Cache writes cost more than plain input; counting them at
                // the input price would undercount, so count them 1.25x.
                input_tokens: u(&usage["input_tokens"])
                    + u(&usage["cache_read_input_tokens"])
                    + (u(&usage["cache_creation_input_tokens"]) * 5).div_ceil(4),
                output_tokens: u(&usage["output_tokens"]),
                finish,
            })
        }
        ProviderKind::OpenAi | ProviderKind::OpenRouter | ProviderKind::Ollama => {
            let choice = body
                .get("choices")
                .and_then(|c| c.get(0))
                .ok_or("The answer had no content.")?;
            let msg = &choice["message"];
            let refused = msg.get("refusal").is_some_and(|r| !r.is_null());
            let finish = match choice["finish_reason"].as_str() {
                _ if refused => Finish::Refused,
                Some("length") => Finish::Truncated,
                Some("content_filter") => Finish::Refused,
                _ => Finish::Done,
            };
            let usage = &body["usage"];
            Ok(ChatResponse {
                text: msg["content"].as_str().unwrap_or_default().to_string(),
                input_tokens: u(&usage["prompt_tokens"]),
                output_tokens: u(&usage["completion_tokens"]),
                finish,
            })
        }
        ProviderKind::Gemini => {
            let usage = &body["usageMetadata"];
            let input_tokens = u(&usage["promptTokenCount"]);
            let output_tokens = u(&usage["candidatesTokenCount"]) + u(&usage["thoughtsTokenCount"]);
            if body["promptFeedback"]["blockReason"].is_string() {
                return Ok(ChatResponse {
                    text: String::new(),
                    input_tokens,
                    output_tokens,
                    finish: Finish::Refused,
                });
            }
            let cand = body
                .get("candidates")
                .and_then(|c| c.get(0))
                .ok_or("The answer had no content.")?;
            let text: String = cand["content"]["parts"]
                .as_array()
                .map(|parts| {
                    parts
                        .iter()
                        .filter(|p| p["thought"] != true)
                        .filter_map(|p| p["text"].as_str())
                        .collect::<Vec<_>>()
                        .join("")
                })
                .unwrap_or_default();
            let finish = match cand["finishReason"].as_str() {
                Some("MAX_TOKENS") => Finish::Truncated,
                Some("SAFETY" | "RECITATION" | "PROHIBITED_CONTENT" | "BLOCKLIST" | "SPII") => {
                    Finish::Refused
                }
                _ => Finish::Done,
            };
            Ok(ChatResponse {
                text,
                input_tokens,
                output_tokens,
                finish,
            })
        }
    }
}

pub fn build_list_models(kind: ProviderKind, base_url: &str, key: &str) -> HttpRequest {
    let base = base(kind, base_url);
    let (url, headers) = match kind {
        ProviderKind::Anthropic => (format!("{base}/models?limit=100"), anthropic_headers(key)),
        ProviderKind::Gemini => (
            format!("{base}/models?pageSize=200"),
            vec![("x-goog-api-key".into(), key.into())],
        ),
        _ => (format!("{base}/models"), bearer(key)),
    };
    HttpRequest {
        method: "GET",
        url,
        headers,
        body: None,
    }
}

fn per_token_to_per_million(v: &Value) -> Option<f64> {
    let n = match v {
        Value::String(s) => s.parse::<f64>().ok()?,
        Value::Number(n) => n.as_f64()?,
        _ => return None,
    };
    (n >= 0.0).then(|| (n * 1_000_000.0 * 1e6).round() / 1e6)
}

pub fn parse_models(kind: ProviderKind, body: &Value) -> Vec<ModelInfo> {
    let list = match kind {
        ProviderKind::Gemini => body["models"].as_array(),
        _ => body["data"].as_array(),
    };
    let Some(list) = list else { return Vec::new() };
    let mut out: Vec<ModelInfo> = list
        .iter()
        .filter_map(|m| match kind {
            ProviderKind::Anthropic => {
                let id = m["id"].as_str()?.to_string();
                Some(ModelInfo {
                    name: m["display_name"].as_str().unwrap_or(&id).to_string(),
                    price: super::pricing::builtin_price(&id),
                    vision: Some(true),
                    id,
                })
            }
            ProviderKind::Gemini => {
                let methods = m["supportedGenerationMethods"].as_array()?;
                if !methods.iter().any(|x| x == "generateContent") {
                    return None;
                }
                let id = m["name"]
                    .as_str()?
                    .trim_start_matches("models/")
                    .to_string();
                if id.contains("embedding") || id.contains("aqa") {
                    return None;
                }
                Some(ModelInfo {
                    name: m["displayName"].as_str().unwrap_or(&id).to_string(),
                    vision: Some(true),
                    price: None,
                    id,
                })
            }
            ProviderKind::OpenRouter => {
                let id = m["id"].as_str()?.to_string();
                let modalities = m["architecture"]["input_modalities"].as_array();
                let price = match (
                    per_token_to_per_million(&m["pricing"]["prompt"]),
                    per_token_to_per_million(&m["pricing"]["completion"]),
                ) {
                    (Some(i), Some(o)) => Some(Price::flat(i, o)),
                    _ => None,
                };
                Some(ModelInfo {
                    name: m["name"].as_str().unwrap_or(&id).to_string(),
                    vision: modalities.map(|ms| ms.iter().any(|x| x == "image")),
                    price,
                    id,
                })
            }
            ProviderKind::OpenAi | ProviderKind::Ollama => {
                let id = m["id"].as_str()?.to_string();
                if kind == ProviderKind::OpenAi && !looks_like_chat_model(&id) {
                    return None;
                }
                Some(ModelInfo {
                    name: id.clone(),
                    vision: None,
                    price: if kind == ProviderKind::Ollama {
                        Some(Price::FREE)
                    } else {
                        None
                    },
                    id,
                })
            }
        })
        .collect();
    out.sort_by_key(|m| m.name.to_lowercase());
    out
}

/// OpenAI's model list also has image, audio, embedding and moderation
/// models that can't answer a chat request.
fn looks_like_chat_model(id: &str) -> bool {
    const SKIP: [&str; 10] = [
        "embedding",
        "whisper",
        "tts",
        "dall-e",
        "moderation",
        "image",
        "audio",
        "realtime",
        "transcribe",
        "search",
    ];
    !SKIP.iter().any(|s| id.contains(s))
        && (id.starts_with("gpt") || id.starts_with('o') || id.starts_with("chatgpt"))
}

/// A short explanation of a failed request.
pub fn describe_error(kind: ProviderKind, status: u16, body: &str) -> String {
    let detail = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            v["error"]["message"]
                .as_str()
                .map(str::to_string)
                .or_else(|| v["message"].as_str().map(str::to_string))
        })
        .unwrap_or_default();
    let name = kind.label();
    let what = match status {
        400 => format!("{name} couldn't handle the request."),
        401 | 403 => format!(
            "{name} didn't accept the API key. Check that it's copied in full and still active."
        ),
        402 => format!("Your {name} account is out of credits."),
        404 => format!("{name} doesn't know that model. Pick another one in Settings."),
        408 | 504 => format!("{name} took too long to answer."),
        429 => format!(
            "{name} is limiting requests right now, or your account has run out of credits."
        ),
        500..=599 => format!("{name} is having trouble right now. Try again in a little while."),
        _ => format!("{name} returned an error ({status})."),
    };
    if detail.is_empty() {
        what
    } else {
        format!("{what} ({})", detail.chars().take(300).collect::<String>())
    }
}

/// Errors worth one automatic retry: rate limits, overload and server errors.
pub fn is_retryable(status: u16) -> bool {
    matches!(status, 408 | 409 | 429 | 500..=599)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(schema: bool) -> ChatRequest {
        ChatRequest {
            system: "sys".into(),
            user: "hello".into(),
            max_tokens: 100,
            json_schema: schema.then(|| json!({"type": "object"})),
            quick: true,
            images: vec![],
        }
    }

    #[test]
    fn images_go_with_the_text_for_every_provider() {
        let mut r = req(false);
        r.images = vec![Image {
            media_type: "image/jpeg".into(),
            data: "QUJD".into(),
        }];
        let a = build_chat(ProviderKind::Anthropic, "", "k", "claude-sonnet-5-5", &r)
            .body
            .unwrap();
        let content = &a["messages"][0]["content"];
        assert_eq!(content[0]["source"]["data"], "QUJD");
        assert_eq!(content[0]["source"]["media_type"], "image/jpeg");
        assert_eq!(content[1]["text"], "hello");
        for kind in [
            ProviderKind::OpenAi,
            ProviderKind::OpenRouter,
            ProviderKind::Ollama,
        ] {
            let o = build_chat(kind, "", "k", "m", &r).body.unwrap();
            let content = &o["messages"][1]["content"];
            assert_eq!(content[0]["text"], "hello");
            assert_eq!(
                content[1]["image_url"]["url"],
                "data:image/jpeg;base64,QUJD"
            );
        }
        let g = build_chat(ProviderKind::Gemini, "", "k", "gemini-x", &r)
            .body
            .unwrap();
        let parts = &g["contents"][0]["parts"];
        assert_eq!(parts[0]["inlineData"]["data"], "QUJD");
        assert_eq!(parts[1]["text"], "hello");
        // Without images the content stays a plain string.
        let plain = build_chat(ProviderKind::OpenAi, "", "k", "m", &req(false))
            .body
            .unwrap();
        assert_eq!(plain["messages"][1]["content"], "hello");
    }

    #[test]
    fn anthropic_request_shape() {
        let r = build_chat(
            ProviderKind::Anthropic,
            "",
            "k",
            "claude-haiku-5-5",
            &req(true),
        );
        assert_eq!(r.url, "https://api.anthropic.com/v1/messages");
        assert!(r.headers.contains(&("x-api-key".into(), "k".into())));
        let b = r.body.unwrap();
        assert_eq!(b["max_tokens"], 100);
        assert_eq!(b["system"], "sys");
        assert_eq!(b["output_config"]["effort"], "low");
        assert_eq!(b["output_config"]["format"]["type"], "json_schema");

        let r = build_chat(
            ProviderKind::Anthropic,
            "",
            "k",
            "claude-haiku-4-5",
            &req(false),
        );
        assert!(r.body.unwrap().get("output_config").is_none());
    }

    #[test]
    fn openai_style_request_shapes() {
        let r = build_chat(ProviderKind::OpenAi, "", "k", "gpt-x", &req(true));
        assert_eq!(r.url, "https://api.openai.com/v1/chat/completions");
        let b = r.body.unwrap();
        assert_eq!(b["max_completion_tokens"], 100);
        assert_eq!(b["response_format"]["json_schema"]["strict"], true);
        assert_eq!(b["messages"][0]["role"], "system");

        let r = build_chat(
            ProviderKind::Ollama,
            "http://localhost:11434/v1/",
            "",
            "llama",
            &req(false),
        );
        assert_eq!(r.url, "http://localhost:11434/v1/chat/completions");
        assert!(!r.headers.iter().any(|(k, _)| k == "authorization"));
        assert_eq!(r.body.unwrap()["max_tokens"], 100);
    }

    #[test]
    fn gemini_request_shape() {
        let r = build_chat(ProviderKind::Gemini, "", "k", "models/gemini-x", &req(true));
        assert_eq!(
            r.url,
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent"
        );
        let b = r.body.unwrap();
        assert_eq!(b["generationConfig"]["maxOutputTokens"], 100);
        assert_eq!(
            b["generationConfig"]["responseMimeType"],
            "application/json"
        );
    }

    #[test]
    fn parses_anthropic_answer_and_usage() {
        let body = json!({
            "content": [{"type": "thinking", "thinking": ""}, {"type": "text", "text": "Hi"}, {"type": "text", "text": "!"}],
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 10, "output_tokens": 5, "cache_read_input_tokens": 2, "cache_creation_input_tokens": 4}
        });
        let r = parse_chat(ProviderKind::Anthropic, &body).unwrap();
        assert_eq!(r.text, "Hi!");
        assert_eq!(r.input_tokens, 17);
        assert_eq!(r.output_tokens, 5);
        assert_eq!(r.finish, Finish::Done);
        let cut = json!({"content": [], "stop_reason": "max_tokens", "usage": {}});
        assert_eq!(
            parse_chat(ProviderKind::Anthropic, &cut).unwrap().finish,
            Finish::Truncated
        );
    }

    #[test]
    fn parses_openai_answer() {
        let body = json!({
            "choices": [{"message": {"content": "{}", "refusal": null}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 8, "completion_tokens": 3}
        });
        let r = parse_chat(ProviderKind::OpenAi, &body).unwrap();
        assert_eq!(
            (r.text.as_str(), r.input_tokens, r.output_tokens, r.finish),
            ("{}", 8, 3, Finish::Done)
        );
        let refused = json!({"choices": [{"message": {"content": null, "refusal": "no"}, "finish_reason": "stop"}]});
        assert_eq!(
            parse_chat(ProviderKind::OpenAi, &refused).unwrap().finish,
            Finish::Refused
        );
    }

    #[test]
    fn parses_gemini_answer_and_counts_thinking() {
        let body = json!({
            "candidates": [{"content": {"parts": [{"text": "plan", "thought": true}, {"text": "answer"}]}, "finishReason": "STOP"}],
            "usageMetadata": {"promptTokenCount": 9, "candidatesTokenCount": 4, "thoughtsTokenCount": 6}
        });
        let r = parse_chat(ProviderKind::Gemini, &body).unwrap();
        assert_eq!(
            (r.text.as_str(), r.input_tokens, r.output_tokens),
            ("answer", 9, 10)
        );
        let blocked = json!({"promptFeedback": {"blockReason": "SAFETY"}, "usageMetadata": {"promptTokenCount": 9}});
        assert_eq!(
            parse_chat(ProviderKind::Gemini, &blocked).unwrap().finish,
            Finish::Refused
        );
    }

    #[test]
    fn parses_model_lists() {
        let or = json!({"data": [{"id": "a/b", "name": "B", "pricing": {"prompt": "0.000002", "completion": "0.00001"},
            "architecture": {"input_modalities": ["text", "image"]}}]});
        let m = parse_models(ProviderKind::OpenRouter, &or);
        assert_eq!(m[0].price, Some(Price::flat(2.0, 10.0)));
        assert_eq!(m[0].vision, Some(true));

        let oa =
            json!({"data": [{"id": "gpt-x"}, {"id": "text-embedding-3"}, {"id": "whisper-1"}]});
        assert_eq!(parse_models(ProviderKind::OpenAi, &oa).len(), 1);

        let g = json!({"models": [{"name": "models/gemini-x", "displayName": "Gemini X", "supportedGenerationMethods": ["generateContent"]},
            {"name": "models/text-embedding", "supportedGenerationMethods": ["embedContent"]}]});
        let m = parse_models(ProviderKind::Gemini, &g);
        assert_eq!(m.len(), 1);
        assert_eq!(m[0].id, "gemini-x");

        let a = json!({"data": [{"id": "claude-opus-5-5", "display_name": "Claude Opus 5.5"}]});
        assert_eq!(
            parse_models(ProviderKind::Anthropic, &a)[0].price,
            Some(Price::flat(4.0, 20.0))
        );
    }

    #[test]
    fn friendly_errors() {
        let msg = describe_error(
            ProviderKind::Anthropic,
            401,
            r#"{"error":{"message":"invalid x-api-key"}}"#,
        );
        assert!(msg.starts_with("Claude didn't accept the API key"));
        assert!(msg.contains("invalid x-api-key"));
        assert!(is_retryable(529));
        assert!(!is_retryable(400));
    }
}
