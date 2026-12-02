//! Conversations with tools: one message format for every provider, turned
//! into each provider's own request, and their answers (whole or streamed)
//! read back into it.
//!
//! The tutor uses this; the one-shot jobs in [`super::tasks`] keep using
//! [`super::provider::build_chat`]. Like the rest of this module, nothing
//! here touches the network.
//!
//! Requests are built so the start of the prompt stays the same from one
//! call to the next (instructions, then tools, then the conversation so
//! far), which is what lets providers reuse their cache of it.

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::pricing::{estimate_tokens, Price};
use super::provider::{HttpRequest, ProviderKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
}

/// A picture sent to the model, base64-encoded.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Picture {
    pub media_type: String,
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Block {
    Text {
        text: String,
    },
    ToolUse {
        id: String,
        name: String,
        input: Value,
        /// Gemini's thought signature, which must be sent back with the call.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        signature: Option<String>,
    },
    ToolResult {
        id: String,
        /// The tool's name (Gemini matches results by name).
        name: String,
        content: String,
        #[serde(default)]
        is_error: bool,
    },
    Picture(Picture),
    /// Something only one provider understands (such as Claude's thinking
    /// blocks), kept so it can be sent back to that provider unchanged and
    /// left out for any other.
    Opaque {
        provider: ProviderKind,
        value: Value,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Message {
    pub role: Role,
    pub blocks: Vec<Block>,
}

impl Message {
    pub fn user(text: impl Into<String>) -> Message {
        Message {
            role: Role::User,
            blocks: vec![Block::Text { text: text.into() }],
        }
    }

    pub fn assistant(text: impl Into<String>) -> Message {
        Message {
            role: Role::Assistant,
            blocks: vec![Block::Text { text: text.into() }],
        }
    }

    /// The message's plain text, tool calls and results left out.
    pub fn text(&self) -> String {
        self.blocks
            .iter()
            .filter_map(|b| match b {
                Block::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("")
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Tool {
    pub name: String,
    pub description: String,
    /// JSON Schema for the input object.
    pub schema: Value,
}

/// How long a provider should keep the cached start of the prompt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CacheRetention {
    /// Don't ask for caching.
    None,
    /// About five minutes: cheap to write, right for an active lesson.
    #[default]
    Short,
    /// About an hour: costs more to write, pays off with long pauses.
    Long,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Effort {
    Low,
    #[default]
    Medium,
    High,
}

impl Effort {
    fn id(self) -> &'static str {
        match self {
            Effort::Low => "low",
            Effort::Medium => "medium",
            Effort::High => "high",
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct ConvoRequest {
    pub system: String,
    pub tools: Vec<Tool>,
    pub messages: Vec<Message>,
    pub max_tokens: u32,
    pub effort: Option<Effort>,
    pub cache: CacheRetention,
    /// Groups requests that share a prefix (the lesson id), for providers
    /// that route by it.
    pub cache_key: Option<String>,
    pub stream: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    /// Input tokens read at the full price.
    pub input: u64,
    /// Input tokens read from the cache.
    pub cache_read: u64,
    /// Input tokens written to the cache.
    pub cache_write: u64,
    pub output: u64,
}

impl Usage {
    pub fn total_input(&self) -> u64 {
        self.input + self.cache_read + self.cache_write
    }

    pub fn add(&mut self, o: &Usage) {
        self.input += o.input;
        self.cache_read += o.cache_read;
        self.cache_write += o.cache_write;
        self.output += o.output;
    }

    /// What it cost. Cached input is cheaper and cache writes dearer; the
    /// rates are each provider's published ones, rounded up where they vary.
    pub fn cost(&self, kind: ProviderKind, price: &Price) -> u64 {
        let (read, write) = match kind {
            ProviderKind::Anthropic => (0.1, 1.25),
            ProviderKind::Gemini => (0.25, 1.0),
            _ => (0.5, 1.0),
        };
        let input =
            self.input as f64 + self.cache_read as f64 * read + self.cache_write as f64 * write;
        // Price the size bracket by the whole prompt, as providers do.
        let (i, o) = price.rates(self.total_input());
        (input * i + self.output as f64 * o).ceil() as u64
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Stop {
    /// The model finished what it had to say.
    EndTurn,
    /// The model is waiting for tool results.
    ToolUse,
    /// It hit the output limit.
    MaxTokens,
    Refused,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ConvoResponse {
    /// The assistant message's blocks, in order.
    pub blocks: Vec<Block>,
    pub usage: Usage,
    pub stop: Stop,
}

impl ConvoResponse {
    pub fn text(&self) -> String {
        Message {
            role: Role::Assistant,
            blocks: self.blocks.clone(),
        }
        .text()
    }
}

/// A rough count of what a request sends, on the high side, for the
/// spending guard's worst case.
pub fn input_estimate(req: &ConvoRequest) -> u64 {
    let mut n = estimate_tokens(&req.system);
    for t in &req.tools {
        n += estimate_tokens(&t.description) + estimate_tokens(&t.schema.to_string());
    }
    for m in &req.messages {
        for b in &m.blocks {
            n += match b {
                Block::Text { text } => estimate_tokens(text),
                Block::ToolUse { input, .. } => estimate_tokens(&input.to_string()),
                Block::ToolResult { content, .. } => estimate_tokens(content),
                Block::Picture(_) => 5_000,
                Block::Opaque { value, .. } => estimate_tokens(&value.to_string()),
            };
        }
    }
    n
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

fn bearer(key: &str) -> Vec<(String, String)> {
    let mut h = vec![("content-type".into(), "application/json".into())];
    if !key.is_empty() {
        h.push(("authorization".into(), format!("Bearer {key}")));
    }
    h
}

// ---- Claude -----------------------------------------------------------------

fn cache_mark(c: CacheRetention) -> Option<Value> {
    match c {
        CacheRetention::None => None,
        CacheRetention::Short => Some(json!({"type": "ephemeral"})),
        CacheRetention::Long => Some(json!({"type": "ephemeral", "ttl": "1h"})),
    }
}

fn anthropic_blocks(m: &Message) -> Vec<Value> {
    m.blocks
        .iter()
        .filter_map(|b| match b {
            Block::Text { text } if !text.is_empty() => Some(json!({"type": "text", "text": text})),
            Block::Text { .. } => None,
            Block::ToolUse { id, name, input, .. } => {
                Some(json!({"type": "tool_use", "id": id, "name": name, "input": input}))
            }
            Block::ToolResult {
                id,
                content,
                is_error,
                ..
            } => Some(json!({"type": "tool_result", "tool_use_id": id, "content": content, "is_error": is_error})),
            Block::Picture(p) => Some(json!({
                "type": "image",
                "source": {"type": "base64", "media_type": p.media_type, "data": p.data},
            })),
            Block::Opaque {
                provider: ProviderKind::Anthropic,
                value,
            } => Some(value.clone()),
            Block::Opaque { .. } => None,
        })
        .collect()
}

fn build_anthropic(base: &str, key: &str, model: &str, req: &ConvoRequest) -> HttpRequest {
    let mark = cache_mark(req.cache);
    let mut system = json!({"type": "text", "text": req.system});
    let mut tools: Vec<Value> = req
        .tools
        .iter()
        .map(|t| json!({"name": t.name, "description": t.description, "input_schema": t.schema}))
        .collect();
    let mut messages: Vec<Value> = req
        .messages
        .iter()
        .map(|m| {
            json!({
                "role": if m.role == Role::User { "user" } else { "assistant" },
                "content": anthropic_blocks(m),
            })
        })
        .filter(|m| m["content"].as_array().is_some_and(|c| !c.is_empty()))
        .collect();
    if let Some(mark) = mark {
        // Breakpoints: the instructions, the tools, and the newest message,
        // so each call reads everything before its own new part from cache.
        system["cache_control"] = mark.clone();
        if let Some(last) = tools.last_mut() {
            last["cache_control"] = mark.clone();
        }
        if let Some(block) = messages
            .last_mut()
            .and_then(|m| m["content"].as_array_mut())
            .and_then(|c| c.last_mut())
        {
            block["cache_control"] = mark;
        }
    }
    let mut body = json!({
        "model": model,
        "max_tokens": req.max_tokens,
        "system": [system],
        "messages": messages,
    });
    if !tools.is_empty() {
        body["tools"] = Value::Array(tools);
    }
    if let Some(e) = req.effort {
        if model.starts_with("claude-") && !model.contains("-4-") && !model.contains("-3-") {
            body["output_config"] = json!({"effort": e.id()});
        }
    }
    if req.stream {
        body["stream"] = json!(true);
    }
    HttpRequest {
        method: "POST",
        url: format!("{base}/messages"),
        headers: vec![
            ("x-api-key".into(), key.into()),
            ("anthropic-version".into(), "2026-10-21".into()),
            ("content-type".into(), "application/json".into()),
        ],
        body: Some(body),
    }
}

fn anthropic_usage(u: &Value) -> Usage {
    Usage {
        input: u["input_tokens"].as_u64().unwrap_or(0),
        cache_read: u["cache_read_input_tokens"].as_u64().unwrap_or(0),
        cache_write: u["cache_creation_input_tokens"].as_u64().unwrap_or(0),
        output: u["output_tokens"].as_u64().unwrap_or(0),
    }
}

fn anthropic_stop(s: Option<&str>) -> Stop {
    match s {
        Some("tool_use") => Stop::ToolUse,
        Some("max_tokens") => Stop::MaxTokens,
        Some("refusal") => Stop::Refused,
        _ => Stop::EndTurn,
    }
}

fn anthropic_block(b: &Value) -> Option<Block> {
    match b["type"].as_str()? {
        "text" => Some(Block::Text {
            text: b["text"].as_str().unwrap_or_default().to_string(),
        }),
        "tool_use" => Some(Block::ToolUse {
            id: b["id"].as_str()?.to_string(),
            name: b["name"].as_str()?.to_string(),
            input: b.get("input").cloned().unwrap_or(json!({})),
            signature: None,
        }),
        // Thinking blocks go back to Claude as they came.
        _ => Some(Block::Opaque {
            provider: ProviderKind::Anthropic,
            value: b.clone(),
        }),
    }
}

// ---- OpenAI-style (OpenAI, OpenRouter, Ollama) ------------------------------

fn openai_messages(req: &ConvoRequest) -> Vec<Value> {
    let mut out = vec![json!({"role": "system", "content": req.system})];
    for m in &req.messages {
        match m.role {
            Role::Assistant => {
                let text = m.text();
                let calls: Vec<Value> = m
                    .blocks
                    .iter()
                    .filter_map(|b| match b {
                        Block::ToolUse {
                            id, name, input, ..
                        } => Some(json!({
                            "id": id,
                            "type": "function",
                            "function": {"name": name, "arguments": input.to_string()},
                        })),
                        _ => None,
                    })
                    .collect();
                let mut msg = json!({"role": "assistant", "content": if text.is_empty() { Value::Null } else { json!(text) }});
                if !calls.is_empty() {
                    msg["tool_calls"] = Value::Array(calls);
                }
                out.push(msg);
            }
            Role::User => {
                // Tool results are messages of their own, before any text.
                let mut parts = Vec::new();
                for b in &m.blocks {
                    match b {
                        Block::ToolResult { id, content, .. } => {
                            out.push(json!({"role": "tool", "tool_call_id": id, "content": content}))
                        }
                        Block::Text { text } if !text.is_empty() => {
                            parts.push(json!({"type": "text", "text": text}))
                        }
                        Block::Picture(p) => parts.push(json!({
                            "type": "image_url",
                            "image_url": {"url": format!("data:{};base64,{}", p.media_type, p.data)},
                        })),
                        _ => {}
                    }
                }
                if parts.len() == 1 && parts[0]["type"] == "text" {
                    out.push(json!({"role": "user", "content": parts[0]["text"]}));
                } else if !parts.is_empty() {
                    out.push(json!({"role": "user", "content": parts}));
                }
            }
        }
    }
    out
}

fn build_openai(
    kind: ProviderKind,
    base: &str,
    key: &str,
    model: &str,
    req: &ConvoRequest,
) -> HttpRequest {
    let mut body = json!({"model": model, "messages": openai_messages(req)});
    let limit = if kind == ProviderKind::OpenAi {
        "max_completion_tokens"
    } else {
        "max_tokens"
    };
    body[limit] = json!(req.max_tokens);
    if !req.tools.is_empty() {
        body["tools"] = Value::Array(
            req.tools
                .iter()
                .map(|t| json!({"type": "function", "function": {"name": t.name, "description": t.description, "parameters": t.schema}}))
                .collect(),
        );
    }
    if kind != ProviderKind::Ollama && req.cache != CacheRetention::None {
        if let Some(k) = &req.cache_key {
            body["prompt_cache_key"] = json!(k);
        }
        if kind == ProviderKind::OpenAi && req.cache == CacheRetention::Long {
            body["prompt_cache_retention"] = json!("24h");
        }
    }
    if req.stream {
        body["stream"] = json!(true);
        if kind != ProviderKind::Ollama {
            body["stream_options"] = json!({"include_usage": true});
        }
    }
    HttpRequest {
        method: "POST",
        url: format!("{base}/chat/completions"),
        headers: bearer(key),
        body: Some(body),
    }
}

/// OpenAI's reasoning models take an effort setting; others reject it.
/// New model families are reasoning models, so only the older chat models
/// are left out.
fn openai_reasons(model: &str) -> bool {
    let m = model.to_lowercase();
    let m = m.rsplit('/').next().unwrap_or(&m);
    !(m.starts_with("gpt-3")
        || m.starts_with("gpt-4")
        || m.starts_with("chatgpt")
        || m.contains("-chat")
        || m.contains("audio")
        || m.contains("realtime"))
}

fn openai_usage(u: &Value) -> Usage {
    let prompt = u["prompt_tokens"].as_u64().unwrap_or(0);
    let cached = u["prompt_tokens_details"]["cached_tokens"]
        .as_u64()
        .unwrap_or(0)
        .min(prompt);
    Usage {
        input: prompt - cached,
        cache_read: cached,
        cache_write: 0,
        output: u["completion_tokens"].as_u64().unwrap_or(0),
    }
}

fn openai_stop(s: Option<&str>) -> Stop {
    match s {
        Some("tool_calls") | Some("function_call") => Stop::ToolUse,
        Some("length") => Stop::MaxTokens,
        Some("content_filter") => Stop::Refused,
        _ => Stop::EndTurn,
    }
}

fn parse_arguments(s: &str) -> Value {
    if s.trim().is_empty() {
        return json!({});
    }
    serde_json::from_str(s).unwrap_or_else(|_| json!({"_unreadable": s}))
}

// ---- OpenAI Responses API ---------------------------------------------------
//
// OpenAI itself gets the Responses API: its reasoning models refuse function
// tools together with reasoning on Chat Completions. Requests are stateless
// (`store: false`), so the model's encrypted reasoning comes back as opaque
// blocks and is sent with the next request, keeping its thinking across
// tool calls.

fn responses_input(req: &ConvoRequest, reasons: bool) -> Vec<Value> {
    let mut out = Vec::new();
    for m in &req.messages {
        match m.role {
            Role::Assistant => {
                let mut text = String::new();
                let flush = |text: &mut String, out: &mut Vec<Value>| {
                    if !text.is_empty() {
                        out.push(json!({"role": "assistant", "content": std::mem::take(text)}));
                    }
                };
                for b in &m.blocks {
                    match b {
                        Block::Text { text: t } => text.push_str(t),
                        Block::ToolUse {
                            id, name, input, ..
                        } => {
                            flush(&mut text, &mut out);
                            out.push(json!({
                                "type": "function_call",
                                "call_id": id,
                                "name": name,
                                "arguments": input.to_string(),
                            }));
                        }
                        Block::Opaque {
                            provider: ProviderKind::OpenAi,
                            value,
                        } if reasons && value["type"] == "reasoning" => {
                            flush(&mut text, &mut out);
                            out.push(value.clone());
                        }
                        _ => {}
                    }
                }
                flush(&mut text, &mut out);
            }
            Role::User => {
                let mut parts = Vec::new();
                for b in &m.blocks {
                    match b {
                        Block::ToolResult { id, content, .. } => out.push(json!({
                            "type": "function_call_output",
                            "call_id": id,
                            "output": content,
                        })),
                        Block::Text { text } if !text.is_empty() => {
                            parts.push(json!({"type": "input_text", "text": text}))
                        }
                        Block::Picture(p) => parts.push(json!({
                            "type": "input_image",
                            "image_url": format!("data:{};base64,{}", p.media_type, p.data),
                            "detail": "auto",
                        })),
                        _ => {}
                    }
                }
                if !parts.is_empty() {
                    out.push(json!({"role": "user", "content": parts}));
                }
            }
        }
    }
    out
}

fn build_responses(base: &str, key: &str, model: &str, req: &ConvoRequest) -> HttpRequest {
    let reasons = openai_reasons(model);
    let mut body = json!({
        "model": model,
        "instructions": req.system,
        "input": responses_input(req, reasons),
        "max_output_tokens": req.max_tokens,
        "store": false,
    });
    if !req.tools.is_empty() {
        body["tools"] = Value::Array(
            req.tools
                .iter()
                .map(|t| json!({"type": "function", "name": t.name, "description": t.description, "parameters": t.schema, "strict": false}))
                .collect(),
        );
    }
    if req.cache != CacheRetention::None {
        if let Some(k) = &req.cache_key {
            body["prompt_cache_key"] = json!(k);
        }
        if req.cache == CacheRetention::Long {
            body["prompt_cache_retention"] = json!("24h");
        }
    }
    if reasons {
        if let Some(e) = req.effort {
            body["reasoning"] = json!({"effort": e.id()});
        }
        body["include"] = json!(["reasoning.encrypted_content"]);
    }
    if req.stream {
        body["stream"] = json!(true);
    }
    HttpRequest {
        method: "POST",
        url: format!("{base}/responses"),
        headers: bearer(key),
        body: Some(body),
    }
}

fn responses_usage(u: &Value) -> Usage {
    let input = u["input_tokens"].as_u64().unwrap_or(0);
    let cached = u["input_tokens_details"]["cached_tokens"]
        .as_u64()
        .unwrap_or(0)
        .min(input);
    Usage {
        input: input - cached,
        cache_read: cached,
        cache_write: 0,
        output: u["output_tokens"].as_u64().unwrap_or(0),
    }
}

/// How a finished (or cut short) response ended, before tool calls are
/// taken into account.
fn responses_stop(r: &Value) -> Stop {
    match r["status"].as_str() {
        Some("incomplete") => match r["incomplete_details"]["reason"].as_str() {
            Some("content_filter") => Stop::Refused,
            _ => Stop::MaxTokens,
        },
        _ => Stop::EndTurn,
    }
}

/// One output item as blocks. Returns true if it was a refusal.
fn responses_item(item: &Value, blocks: &mut Vec<Block>, with_text: bool) -> bool {
    let mut refused = false;
    match item["type"].as_str().unwrap_or("") {
        "message" => {
            for c in item["content"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
                match c["type"].as_str().unwrap_or("") {
                    "output_text" if with_text => {
                        let t = c["text"].as_str().unwrap_or_default();
                        if !t.is_empty() {
                            blocks.push(Block::Text {
                                text: t.to_string(),
                            });
                        }
                    }
                    "refusal" => refused = true,
                    _ => {}
                }
            }
        }
        "function_call" => blocks.push(Block::ToolUse {
            id: item["call_id"].as_str().unwrap_or_default().to_string(),
            name: item["name"].as_str().unwrap_or_default().to_string(),
            input: parse_arguments(item["arguments"].as_str().unwrap_or("")),
            signature: None,
        }),
        // Only worth keeping if it can be sent back.
        "reasoning" if item["encrypted_content"].is_string() => {
            let mut v = item.clone();
            if let Some(o) = v.as_object_mut() {
                o.remove("status");
            }
            blocks.push(Block::Opaque {
                provider: ProviderKind::OpenAi,
                value: v,
            });
        }
        _ => {}
    }
    refused
}

fn parse_responses(body: &Value) -> Result<ConvoResponse, String> {
    if let Some(m) = body["error"]["message"].as_str() {
        return Err(m.to_string());
    }
    let output = body["output"]
        .as_array()
        .ok_or("The answer had no content.")?;
    let mut blocks = Vec::new();
    let mut refused = false;
    for item in output {
        refused |= responses_item(item, &mut blocks, true);
    }
    let mut stop = if refused {
        Stop::Refused
    } else {
        responses_stop(body)
    };
    if stop == Stop::EndTurn && blocks.iter().any(|b| matches!(b, Block::ToolUse { .. })) {
        stop = Stop::ToolUse;
    }
    Ok(ConvoResponse {
        blocks,
        usage: responses_usage(&body["usage"]),
        stop,
    })
}

// ---- Gemini -----------------------------------------------------------------

fn gemini_contents(req: &ConvoRequest) -> Vec<Value> {
    req.messages
        .iter()
        .filter_map(|m| {
            let parts: Vec<Value> = m
                .blocks
                .iter()
                .filter_map(|b| match b {
                    Block::Text { text } if !text.is_empty() => Some(json!({"text": text})),
                    Block::ToolUse {
                        name, input, signature, ..
                    } => {
                        let mut p = json!({"functionCall": {"name": name, "args": input}});
                        if let Some(s) = signature {
                            p["thoughtSignature"] = json!(s);
                        }
                        Some(p)
                    }
                    Block::ToolResult {
                        name, content, is_error, ..
                    } => Some(json!({"functionResponse": {
                        "name": name,
                        "response": if *is_error { json!({"error": content}) } else { json!({"result": content}) },
                    }})),
                    Block::Picture(p) => Some(json!({"inlineData": {"mimeType": p.media_type, "data": p.data}})),
                    Block::Opaque {
                        provider: ProviderKind::Gemini,
                        value,
                    } => Some(value.clone()),
                    _ => None,
                })
                .collect();
            (!parts.is_empty()).then(|| {
                json!({"role": if m.role == Role::User { "user" } else { "model" }, "parts": parts})
            })
        })
        .collect()
}

/// Gemini accepts a subset of JSON Schema; drop the keys it rejects.
fn gemini_schema(v: &Value) -> Value {
    match v {
        Value::Object(o) => {
            let mut out = Map::new();
            for (k, val) in o {
                if matches!(k.as_str(), "additionalProperties" | "$schema" | "default") {
                    continue;
                }
                out.insert(k.clone(), gemini_schema(val));
            }
            Value::Object(out)
        }
        Value::Array(a) => Value::Array(a.iter().map(gemini_schema).collect()),
        other => other.clone(),
    }
}

fn build_gemini(base: &str, key: &str, model: &str, req: &ConvoRequest) -> HttpRequest {
    let model = model.trim_start_matches("models/");
    let mut body = json!({
        "systemInstruction": {"parts": [{"text": req.system}]},
        "contents": gemini_contents(req),
        "generationConfig": {"maxOutputTokens": req.max_tokens},
    });
    if !req.tools.is_empty() {
        body["tools"] = json!([{"functionDeclarations": req.tools.iter().map(|t| json!({
            "name": t.name,
            "description": t.description,
            "parameters": gemini_schema(&t.schema),
        })).collect::<Vec<_>>()}]);
    }
    let url = if req.stream {
        format!("{base}/models/{model}:streamGenerateContent?alt=sse")
    } else {
        format!("{base}/models/{model}:generateContent")
    };
    HttpRequest {
        method: "POST",
        url,
        headers: vec![
            ("x-goog-api-key".into(), key.into()),
            ("content-type".into(), "application/json".into()),
        ],
        body: Some(body),
    }
}

fn gemini_usage(u: &Value) -> Usage {
    let prompt = u["promptTokenCount"].as_u64().unwrap_or(0);
    let cached = u["cachedContentTokenCount"]
        .as_u64()
        .unwrap_or(0)
        .min(prompt);
    Usage {
        input: prompt - cached,
        cache_read: cached,
        cache_write: 0,
        output: u["candidatesTokenCount"].as_u64().unwrap_or(0)
            + u["thoughtsTokenCount"].as_u64().unwrap_or(0),
    }
}

fn gemini_stop(s: Option<&str>) -> Option<Stop> {
    match s? {
        "MAX_TOKENS" => Some(Stop::MaxTokens),
        "SAFETY" | "RECITATION" | "PROHIBITED_CONTENT" | "BLOCKLIST" | "SPII" => {
            Some(Stop::Refused)
        }
        _ => Some(Stop::EndTurn),
    }
}

/// Reads one Gemini candidate's parts into blocks, numbering tool calls
/// (Gemini doesn't give them ids).
fn gemini_parts(parts: &[Value], blocks: &mut Vec<Block>, next_call: &mut usize) {
    for p in parts {
        if p["thought"] == true {
            continue;
        }
        if let Some(call) = p.get("functionCall") {
            *next_call += 1;
            blocks.push(Block::ToolUse {
                id: format!("call_{next_call}"),
                name: call["name"].as_str().unwrap_or_default().to_string(),
                input: call.get("args").cloned().unwrap_or(json!({})),
                signature: p["thoughtSignature"].as_str().map(String::from),
            });
        } else if let Some(t) = p["text"].as_str() {
            match blocks.last_mut() {
                Some(Block::Text { text }) => text.push_str(t),
                _ => blocks.push(Block::Text {
                    text: t.to_string(),
                }),
            }
        }
    }
}

// ---- Building and parsing -------------------------------------------------

pub fn build(
    kind: ProviderKind,
    base_url: &str,
    key: &str,
    model: &str,
    req: &ConvoRequest,
) -> HttpRequest {
    let base = base(kind, base_url);
    match kind {
        ProviderKind::Anthropic => build_anthropic(&base, key, model, req),
        ProviderKind::Gemini => build_gemini(&base, key, model, req),
        ProviderKind::OpenAi => build_responses(&base, key, model, req),
        _ => build_openai(kind, &base, key, model, req),
    }
}

/// Reads a whole (not streamed) answer.
pub fn parse(kind: ProviderKind, body: &Value) -> Result<ConvoResponse, String> {
    match kind {
        ProviderKind::OpenAi => parse_responses(body),
        ProviderKind::Anthropic => {
            let content = body["content"]
                .as_array()
                .ok_or("The answer had no content.")?;
            Ok(ConvoResponse {
                blocks: content.iter().filter_map(anthropic_block).collect(),
                usage: anthropic_usage(&body["usage"]),
                stop: anthropic_stop(body["stop_reason"].as_str()),
            })
        }
        ProviderKind::Gemini => {
            let usage = gemini_usage(&body["usageMetadata"]);
            if body["promptFeedback"]["blockReason"].is_string() {
                return Ok(ConvoResponse {
                    blocks: vec![],
                    usage,
                    stop: Stop::Refused,
                });
            }
            let cand = body["candidates"]
                .get(0)
                .ok_or("The answer had no content.")?;
            let mut blocks = Vec::new();
            let mut n = 0;
            gemini_parts(
                cand["content"]["parts"]
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or(&[]),
                &mut blocks,
                &mut n,
            );
            let has_calls = blocks.iter().any(|b| matches!(b, Block::ToolUse { .. }));
            let stop = match gemini_stop(cand["finishReason"].as_str()) {
                Some(Stop::EndTurn) | None if has_calls => Stop::ToolUse,
                Some(s) => s,
                None => Stop::EndTurn,
            };
            Ok(ConvoResponse {
                blocks,
                usage,
                stop,
            })
        }
        _ => {
            let choice = body["choices"].get(0).ok_or("The answer had no content.")?;
            let msg = &choice["message"];
            let mut blocks = Vec::new();
            if let Some(t) = msg["content"].as_str().filter(|t| !t.is_empty()) {
                blocks.push(Block::Text {
                    text: t.to_string(),
                });
            }
            for c in msg["tool_calls"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(&[])
            {
                blocks.push(Block::ToolUse {
                    id: c["id"].as_str().unwrap_or_default().to_string(),
                    name: c["function"]["name"]
                        .as_str()
                        .unwrap_or_default()
                        .to_string(),
                    input: parse_arguments(c["function"]["arguments"].as_str().unwrap_or("")),
                    signature: None,
                });
            }
            let refused = msg.get("refusal").is_some_and(|r| !r.is_null());
            let mut stop = if refused {
                Stop::Refused
            } else {
                openai_stop(choice["finish_reason"].as_str())
            };
            if stop == Stop::EndTurn && blocks.iter().any(|b| matches!(b, Block::ToolUse { .. })) {
                stop = Stop::ToolUse;
            }
            Ok(ConvoResponse {
                blocks,
                usage: openai_usage(&body["usage"]),
                stop,
            })
        }
    }
}

// ---- Streaming ----------------------------------------------------------------

/// Reads a streamed answer line by line (server-sent events) and puts the
/// answer together. [`Stream::feed`] returns the new visible text, so it
/// can be shown as it arrives.
#[derive(Debug)]
pub struct Stream {
    kind: ProviderKind,
    blocks: Vec<Block>,
    /// Claude: the JSON of each tool call's input, as it arrives.
    partial: Vec<String>,
    /// OpenAI-style: tool calls by index (id, name, arguments so far).
    calls: Vec<(String, String, String)>,
    usage: Usage,
    stop: Option<Stop>,
    gemini_calls: usize,
    error: Option<String>,
}

impl Stream {
    pub fn new(kind: ProviderKind) -> Stream {
        Stream {
            kind,
            blocks: Vec::new(),
            partial: Vec::new(),
            calls: Vec::new(),
            usage: Usage::default(),
            stop: None,
            gemini_calls: 0,
            error: None,
        }
    }

    /// Takes one line of the event stream. Returns any new visible text.
    pub fn feed(&mut self, line: &str) -> String {
        let line = line.trim_end_matches('\r');
        let Some(data) = line.strip_prefix("data:") else {
            return String::new();
        };
        let data = data.trim();
        if data.is_empty() || data == "[DONE]" {
            return String::new();
        }
        let Ok(v) = serde_json::from_str::<Value>(data) else {
            return String::new();
        };
        match self.kind {
            ProviderKind::Anthropic => self.feed_anthropic(&v),
            ProviderKind::Gemini => self.feed_gemini(&v),
            ProviderKind::OpenAi => self.feed_responses(&v),
            _ => self.feed_openai(&v),
        }
    }

    fn push_text(&mut self, t: &str) {
        match self.blocks.last_mut() {
            Some(Block::Text { text }) => text.push_str(t),
            _ => self.blocks.push(Block::Text {
                text: t.to_string(),
            }),
        }
    }

    fn feed_anthropic(&mut self, v: &Value) -> String {
        match v["type"].as_str().unwrap_or("") {
            "message_start" => {
                self.usage = anthropic_usage(&v["message"]["usage"]);
            }
            "content_block_start" => {
                let b = &v["content_block"];
                match anthropic_block(b) {
                    Some(Block::Text { text }) => {
                        self.blocks.push(Block::Text { text: text.clone() });
                        self.partial.push(String::new());
                        return text;
                    }
                    Some(block) => {
                        self.blocks.push(block);
                        self.partial.push(String::new());
                    }
                    None => {}
                }
            }
            "content_block_delta" => {
                let i = v["index"].as_u64().unwrap_or(0) as usize;
                let d = &v["delta"];
                match d["type"].as_str().unwrap_or("") {
                    "text_delta" => {
                        let t = d["text"].as_str().unwrap_or_default().to_string();
                        if let Some(Block::Text { text }) = self.blocks.get_mut(i) {
                            text.push_str(&t);
                        }
                        return t;
                    }
                    "input_json_delta" => {
                        if let Some(p) = self.partial.get_mut(i) {
                            p.push_str(d["partial_json"].as_str().unwrap_or_default());
                        }
                    }
                    "thinking_delta" | "signature_delta" => {
                        if let Some(Block::Opaque { value, .. }) = self.blocks.get_mut(i) {
                            for key in ["thinking", "signature"] {
                                if let Some(s) = d[key].as_str() {
                                    let prev = value[key].as_str().unwrap_or("").to_string();
                                    value[key] = json!(prev + s);
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            "content_block_stop" => {
                let i = v["index"].as_u64().unwrap_or(0) as usize;
                if let (Some(Block::ToolUse { input, .. }), Some(p)) =
                    (self.blocks.get_mut(i), self.partial.get(i))
                {
                    *input = parse_arguments(p);
                }
            }
            "message_delta" => {
                if let Some(s) = v["delta"]["stop_reason"].as_str() {
                    self.stop = Some(anthropic_stop(Some(s)));
                }
                if let Some(o) = v["usage"]["output_tokens"].as_u64() {
                    self.usage.output = o;
                }
                // Some gateways report input usage at the end instead.
                for (key, slot) in [
                    ("input_tokens", 0usize),
                    ("cache_read_input_tokens", 1),
                    ("cache_creation_input_tokens", 2),
                ] {
                    if let Some(n) = v["usage"][key].as_u64() {
                        match slot {
                            0 => self.usage.input = n,
                            1 => self.usage.cache_read = n,
                            _ => self.usage.cache_write = n,
                        }
                    }
                }
            }
            "error" => {
                self.error = Some(
                    v["error"]["message"]
                        .as_str()
                        .unwrap_or("The provider reported an error.")
                        .to_string(),
                );
            }
            _ => {}
        }
        String::new()
    }

    fn feed_openai(&mut self, v: &Value) -> String {
        if let Some(e) = v.get("error") {
            self.error = Some(
                e["message"]
                    .as_str()
                    .unwrap_or("The provider reported an error.")
                    .to_string(),
            );
            return String::new();
        }
        if v["usage"].is_object() {
            self.usage = openai_usage(&v["usage"]);
        }
        let Some(choice) = v["choices"].get(0) else {
            return String::new();
        };
        let d = &choice["delta"];
        let mut out = String::new();
        if let Some(t) = d["content"].as_str() {
            self.push_text(t);
            out.push_str(t);
        }
        for c in d["tool_calls"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
            let i = c["index"].as_u64().unwrap_or(self.calls.len() as u64) as usize;
            while self.calls.len() <= i {
                self.calls.push(Default::default());
            }
            let slot = &mut self.calls[i];
            if let Some(id) = c["id"].as_str() {
                slot.0 = id.to_string();
            }
            if let Some(n) = c["function"]["name"].as_str() {
                slot.1.push_str(n);
            }
            if let Some(a) = c["function"]["arguments"].as_str() {
                slot.2.push_str(a);
            }
        }
        if d.get("refusal").is_some_and(|r| r.is_string()) {
            self.stop = Some(Stop::Refused);
        } else if let Some(r) = choice["finish_reason"].as_str() {
            self.stop = Some(openai_stop(Some(r)));
        }
        out
    }

    fn feed_responses(&mut self, v: &Value) -> String {
        let fail = |e: &Value| {
            e["message"]
                .as_str()
                .unwrap_or("The provider reported an error.")
                .to_string()
        };
        match v["type"].as_str().unwrap_or("") {
            "response.output_text.delta" => {
                let t = v["delta"].as_str().unwrap_or_default().to_string();
                self.push_text(&t);
                return t;
            }
            "response.refusal.delta" | "response.refusal.done" => {
                self.stop = Some(Stop::Refused);
            }
            "response.output_item.done" => {
                // Text has arrived already as deltas; take the rest whole.
                let mut blocks = std::mem::take(&mut self.blocks);
                if responses_item(&v["item"], &mut blocks, false) {
                    self.stop = Some(Stop::Refused);
                }
                self.blocks = blocks;
            }
            "response.completed" | "response.incomplete" => {
                let r = &v["response"];
                self.usage = responses_usage(&r["usage"]);
                if self.stop != Some(Stop::Refused) {
                    self.stop = Some(responses_stop(r));
                }
            }
            "response.failed" => {
                self.error = Some(fail(&v["response"]["error"]));
            }
            "error" => {
                let e = if v["error"].is_object() {
                    &v["error"]
                } else {
                    v
                };
                self.error = Some(fail(e));
            }
            _ => {}
        }
        String::new()
    }

    fn feed_gemini(&mut self, v: &Value) -> String {
        if let Some(e) = v.get("error") {
            self.error = Some(
                e["message"]
                    .as_str()
                    .unwrap_or("The provider reported an error.")
                    .to_string(),
            );
            return String::new();
        }
        if v["usageMetadata"].is_object() {
            self.usage = gemini_usage(&v["usageMetadata"]);
        }
        if v["promptFeedback"]["blockReason"].is_string() {
            self.stop = Some(Stop::Refused);
        }
        let Some(cand) = v["candidates"].get(0) else {
            return String::new();
        };
        let before: usize = self.visible_len();
        let parts = cand["content"]["parts"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let mut n = self.gemini_calls;
        gemini_parts(&parts, &mut self.blocks, &mut n);
        self.gemini_calls = n;
        if let Some(s) = gemini_stop(cand["finishReason"].as_str()) {
            self.stop = Some(s);
        }
        let all = self.visible_text();
        all[before..].to_string()
    }

    fn visible_text(&self) -> String {
        self.blocks
            .iter()
            .filter_map(|b| match b {
                Block::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect()
    }

    fn visible_len(&self) -> usize {
        self.visible_text().len()
    }

    /// The answer, once the stream has ended.
    pub fn finish(mut self) -> Result<ConvoResponse, String> {
        if let Some(e) = self.error {
            return Err(e);
        }
        for (id, name, args) in std::mem::take(&mut self.calls) {
            if !name.is_empty() {
                self.blocks.push(Block::ToolUse {
                    id,
                    name,
                    input: parse_arguments(&args),
                    signature: None,
                });
            }
        }
        // Anthropic thinking blocks that never got text are dropped.
        self.blocks.retain(|b| match b {
            Block::Text { text } => !text.is_empty(),
            _ => true,
        });
        let has_calls = self
            .blocks
            .iter()
            .any(|b| matches!(b, Block::ToolUse { .. }));
        let stop = match self.stop {
            Some(Stop::EndTurn) | None if has_calls => Stop::ToolUse,
            Some(s) => s,
            None if self.blocks.is_empty() => {
                return Err("The answer stopped before anything arrived.".into())
            }
            None => Stop::EndTurn,
        };
        Ok(ConvoResponse {
            blocks: self.blocks,
            usage: self.usage,
            stop,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req() -> ConvoRequest {
        ConvoRequest {
            system: "Teach.".into(),
            tools: vec![Tool {
                name: "ask".into(),
                description: "Ask the learner.".into(),
                schema: json!({"type": "object", "properties": {"q": {"type": "string"}}, "required": ["q"], "additionalProperties": false}),
            }],
            messages: vec![
                Message::user("Teach me motion."),
                Message {
                    role: Role::Assistant,
                    blocks: vec![
                        Block::Text {
                            text: "First:".into(),
                        },
                        Block::ToolUse {
                            id: "t1".into(),
                            name: "ask".into(),
                            input: json!({"q": "What is speed?"}),
                            signature: Some("sig".into()),
                        },
                    ],
                },
                Message {
                    role: Role::User,
                    blocks: vec![
                        Block::ToolResult {
                            id: "t1".into(),
                            name: "ask".into(),
                            content: "Distance over time".into(),
                            is_error: false,
                        },
                        Block::Text {
                            text: "Also, go slower.".into(),
                        },
                    ],
                },
            ],
            max_tokens: 1000,
            effort: Some(Effort::High),
            cache: CacheRetention::Long,
            cache_key: Some("lesson-1".into()),
            stream: true,
        }
    }

    #[test]
    fn claude_request_marks_the_cache() {
        let r = build(ProviderKind::Anthropic, "", "k", "claude-opus-5-5", &req());
        let b = r.body.unwrap();
        assert_eq!(b["system"][0]["cache_control"]["ttl"], "1h");
        assert_eq!(b["tools"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(b["tools"][0]["input_schema"]["required"][0], "q");
        let msgs = b["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 3);
        assert_eq!(msgs[1]["content"][1]["type"], "tool_use");
        assert_eq!(msgs[2]["content"][0]["tool_use_id"], "t1");
        assert_eq!(msgs[2]["content"][1]["cache_control"]["type"], "ephemeral");
        assert_eq!(b["output_config"]["effort"], "high");
        assert_eq!(b["stream"], true);
    }

    #[test]
    fn openai_request_splits_tool_results() {
        let r = build(ProviderKind::OpenRouter, "", "k", "openai/gpt-5.1", &req());
        assert!(r.url.ends_with("/chat/completions"));
        let b = r.body.unwrap();
        let msgs = b["messages"].as_array().unwrap();
        assert_eq!(msgs[0]["role"], "system");
        assert_eq!(
            msgs[2]["tool_calls"][0]["function"]["arguments"],
            "{\"q\":\"What is speed?\"}"
        );
        assert_eq!(msgs[3]["role"], "tool");
        assert_eq!(msgs[3]["tool_call_id"], "t1");
        assert_eq!(msgs[4]["content"], "Also, go slower.");
        assert_eq!(b["prompt_cache_key"], "lesson-1");
        // Tools with reasoning effort are refused on Chat Completions.
        assert!(b.get("reasoning_effort").is_none());
        assert_eq!(b["stream_options"]["include_usage"], true);
        assert_eq!(b["tools"][0]["function"]["parameters"]["type"], "object");
        // Ollama: no cache key, no stream options.
        let b = build(ProviderKind::Ollama, "", "", "llama3", &req())
            .body
            .unwrap();
        assert!(b.get("prompt_cache_key").is_none());
        assert!(b.get("stream_options").is_none());
    }

    #[test]
    fn gemini_request_keeps_signatures() {
        let r = build(ProviderKind::Gemini, "", "k", "gemini-3-pro", &req());
        assert!(r.url.ends_with(":streamGenerateContent?alt=sse"));
        let b = r.body.unwrap();
        let c = b["contents"].as_array().unwrap();
        assert_eq!(c[1]["role"], "model");
        assert_eq!(c[1]["parts"][1]["functionCall"]["name"], "ask");
        assert_eq!(c[1]["parts"][1]["thoughtSignature"], "sig");
        assert_eq!(
            c[2]["parts"][0]["functionResponse"]["response"]["result"],
            "Distance over time"
        );
        let params = &b["tools"][0]["functionDeclarations"][0]["parameters"];
        assert!(params.get("additionalProperties").is_none());
    }

    #[test]
    fn reads_whole_answers() {
        let claude = json!({
            "content": [{"type": "thinking", "thinking": "hm", "signature": "s"}, {"type": "text", "text": "Let's see."}, {"type": "tool_use", "id": "a", "name": "ask", "input": {"q": "x"}}],
            "stop_reason": "tool_use",
            "usage": {"input_tokens": 10, "cache_read_input_tokens": 900, "cache_creation_input_tokens": 0, "output_tokens": 20},
        });
        let r = parse(ProviderKind::Anthropic, &claude).unwrap();
        assert_eq!(r.stop, Stop::ToolUse);
        assert_eq!(r.blocks.len(), 3);
        assert!(matches!(r.blocks[0], Block::Opaque { .. }));
        assert_eq!(r.usage.cache_read, 900);
        // The thinking block goes back to Claude only.
        let m = Message {
            role: Role::Assistant,
            blocks: r.blocks.clone(),
        };
        assert_eq!(anthropic_blocks(&m).len(), 3);
        let mut q = req();
        q.messages = vec![m];
        assert_eq!(openai_messages(&q)[1]["content"], "Let's see.");

        let oai = json!({
            "choices": [{"message": {"content": null, "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "ask", "arguments": "{\"q\":\"y\"}"}}]}, "finish_reason": "tool_calls"}],
            "usage": {"prompt_tokens": 1000, "prompt_tokens_details": {"cached_tokens": 800}, "completion_tokens": 5},
        });
        let r = parse(ProviderKind::OpenRouter, &oai).unwrap();
        assert_eq!(r.stop, Stop::ToolUse);
        assert_eq!(
            r.usage,
            Usage {
                input: 200,
                cache_read: 800,
                cache_write: 0,
                output: 5
            }
        );

        let gem = json!({
            "candidates": [{"content": {"parts": [{"text": "Hi"}, {"functionCall": {"name": "ask", "args": {"q": "z"}}, "thoughtSignature": "abc"}]}, "finishReason": "STOP"}],
            "usageMetadata": {"promptTokenCount": 50, "candidatesTokenCount": 7},
        });
        let r = parse(ProviderKind::Gemini, &gem).unwrap();
        assert_eq!(r.stop, Stop::ToolUse);
        assert!(matches!(&r.blocks[1], Block::ToolUse { signature: Some(s), .. } if s == "abc"));
    }

    #[test]
    fn reads_streams() {
        let mut s = Stream::new(ProviderKind::Anthropic);
        let lines = [
            r#"event: message_start"#,
            r#"data: {"type":"message_start","message":{"usage":{"input_tokens":5,"cache_read_input_tokens":100,"output_tokens":1}}}"#,
            r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}"#,
            r#"data: {"type":"content_block_stop","index":0}"#,
            r#"data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t","name":"ask","input":{}}}"#,
            r#"data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"q\":"}}"#,
            r#"data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\"hi\"}"}}"#,
            r#"data: {"type":"content_block_stop","index":1}"#,
            r#"data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":30}}"#,
        ];
        let shown: String = lines.iter().map(|l| s.feed(l)).collect();
        assert_eq!(shown, "Hello");
        let r = s.finish().unwrap();
        assert_eq!(r.stop, Stop::ToolUse);
        assert_eq!(
            r.usage,
            Usage {
                input: 5,
                cache_read: 100,
                cache_write: 0,
                output: 30
            }
        );
        assert!(matches!(&r.blocks[1], Block::ToolUse { input, .. } if input["q"] == "hi"));

        let mut s = Stream::new(ProviderKind::OpenRouter);
        for l in [
            r#"data: {"choices":[{"delta":{"content":"Go "}}]}"#,
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c","function":{"name":"ask","arguments":"{\"q\""}}]}}]}"#,
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":":\"why\"}"}}]},"finish_reason":"tool_calls"}]}"#,
            r#"data: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":9}}"#,
            "data: [DONE]",
        ] {
            s.feed(l);
        }
        let r = s.finish().unwrap();
        assert_eq!(r.text(), "Go ");
        assert!(
            matches!(&r.blocks[1], Block::ToolUse { id, input, .. } if id == "c" && input["q"] == "why")
        );
        assert_eq!(r.usage.output, 9);

        let mut s = Stream::new(ProviderKind::Gemini);
        let a = s.feed(r#"data: {"candidates":[{"content":{"parts":[{"text":"Par"}]}}]}"#);
        let b = s.feed(r#"data: {"candidates":[{"content":{"parts":[{"text":"t two"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":4}}"#);
        assert_eq!(a + &b, "Part two");
        let r = s.finish().unwrap();
        assert_eq!(r.stop, Stop::EndTurn);
        assert_eq!(r.usage.output, 4);

        let mut s = Stream::new(ProviderKind::Anthropic);
        s.feed(
            r#"data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#,
        );
        assert_eq!(s.finish().unwrap_err(), "Overloaded");
    }

    #[test]
    fn openai_uses_the_responses_api() {
        // The request that failed: tools plus reasoning effort.
        let r = build(ProviderKind::OpenAi, "", "k", "gpt-6.2-sol", &req());
        assert_eq!(r.url, "https://api.openai.com/v1/responses");
        let b = r.body.unwrap();
        assert!(b.get("messages").is_none());
        assert!(b.get("reasoning_effort").is_none());
        assert_eq!(b["instructions"], "Teach.");
        assert_eq!(b["reasoning"]["effort"], "high");
        assert_eq!(b["include"][0], "reasoning.encrypted_content");
        assert_eq!(b["store"], false);
        assert_eq!(b["max_output_tokens"], 1000);
        assert_eq!(b["prompt_cache_key"], "lesson-1");
        assert_eq!(b["prompt_cache_retention"], "24h");
        assert_eq!(b["stream"], true);
        assert_eq!(b["tools"][0]["name"], "ask");
        assert_eq!(b["tools"][0]["parameters"]["required"][0], "q");
        let input = b["input"].as_array().unwrap();
        assert_eq!(input[0]["role"], "user");
        assert_eq!(input[0]["content"][0]["type"], "input_text");
        assert_eq!(input[1], json!({"role": "assistant", "content": "First:"}));
        assert_eq!(input[2]["type"], "function_call");
        assert_eq!(input[2]["call_id"], "t1");
        assert_eq!(input[2]["arguments"], "{\"q\":\"What is speed?\"}");
        assert_eq!(input[3]["type"], "function_call_output");
        assert_eq!(input[3]["call_id"], "t1");
        assert_eq!(input[3]["output"], "Distance over time");
        assert_eq!(input[4]["content"][0]["text"], "Also, go slower.");
        assert_eq!(input.len(), 5);

        // Older chat models get no reasoning settings.
        let b = build(ProviderKind::OpenAi, "", "k", "gpt-4.1", &req())
            .body
            .unwrap();
        assert!(b.get("reasoning").is_none());
        assert!(b.get("include").is_none());
        for m in ["gpt-5.1", "o4-mini", "gpt-6.2-sol", "gpt-7"] {
            assert!(openai_reasons(m), "{m}");
        }
        for m in [
            "gpt-4o",
            "gpt-5-chat-latest",
            "chatgpt-4o-latest",
            "gpt-3.5-turbo",
        ] {
            assert!(!openai_reasons(m), "{m}");
        }
    }

    #[test]
    fn openai_reasoning_goes_back_with_tool_results() {
        let answer = json!({
            "status": "completed",
            "output": [
                {"type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": "ENC", "status": "completed"},
                {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Let's start.", "annotations": []}]},
                {"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "ask", "arguments": "{\"q\":\"x\"}", "status": "completed"},
            ],
            "usage": {"input_tokens": 1000, "input_tokens_details": {"cached_tokens": 600}, "output_tokens": 50},
        });
        let r = parse(ProviderKind::OpenAi, &answer).unwrap();
        assert_eq!(r.stop, Stop::ToolUse);
        assert_eq!(r.text(), "Let's start.");
        assert_eq!(
            r.usage,
            Usage {
                input: 400,
                cache_read: 600,
                cache_write: 0,
                output: 50
            }
        );
        assert!(
            matches!(&r.blocks[2], Block::ToolUse { id, input, .. } if id == "call_1" && input["q"] == "x")
        );

        let mut q = req();
        q.messages = vec![
            Message::user("Teach me."),
            Message {
                role: Role::Assistant,
                blocks: r.blocks.clone(),
            },
            Message {
                role: Role::User,
                blocks: vec![Block::ToolResult {
                    id: "call_1".into(),
                    name: "ask".into(),
                    content: "y".into(),
                    is_error: false,
                }],
            },
        ];
        let b = build(ProviderKind::OpenAi, "", "k", "gpt-6.2-sol", &q)
            .body
            .unwrap();
        let input = b["input"].as_array().unwrap();
        assert_eq!(input[1]["type"], "reasoning");
        assert_eq!(input[1]["encrypted_content"], "ENC");
        assert!(input[1].get("status").is_none());
        assert_eq!(input[2]["content"], "Let's start.");
        assert_eq!(input[3]["call_id"], "call_1");
        assert_eq!(input[4]["type"], "function_call_output");
        // Not to a model that can't take it, nor to another provider.
        let b = build(ProviderKind::OpenAi, "", "k", "gpt-4.1", &q)
            .body
            .unwrap();
        assert_eq!(b["input"][1]["content"], "Let's start.");
        assert_eq!(openai_messages(&q).len(), 4);

        let cut = json!({"status": "incomplete", "incomplete_details": {"reason": "max_output_tokens"}, "output": [], "usage": {}});
        assert_eq!(
            parse(ProviderKind::OpenAi, &cut).unwrap().stop,
            Stop::MaxTokens
        );
    }

    #[test]
    fn reads_openai_response_streams() {
        let mut s = Stream::new(ProviderKind::OpenAi);
        let lines = [
            "event: response.created",
            r#"data: {"type":"response.created","response":{"status":"in_progress","output":[]}}"#,
            r#"data: {"type":"response.output_item.done","output_index":0,"item":{"type":"reasoning","id":"rs_1","summary":[],"encrypted_content":"ENC"}}"#,
            r#"data: {"type":"response.output_item.added","output_index":1,"item":{"type":"message","content":[]}}"#,
            r#"data: {"type":"response.output_text.delta","output_index":1,"content_index":0,"delta":"Wha"}"#,
            r#"data: {"type":"response.output_text.delta","output_index":1,"content_index":0,"delta":"t next?"}"#,
            r#"data: {"type":"response.output_item.done","output_index":1,"item":{"type":"message","content":[{"type":"output_text","text":"What next?"}]}}"#,
            r#"data: {"type":"response.function_call_arguments.delta","output_index":2,"delta":"{\"q\""}"#,
            r#"data: {"type":"response.output_item.done","output_index":2,"item":{"type":"function_call","call_id":"call_9","name":"ask","arguments":"{\"q\":\"why\"}"}}"#,
            r#"data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":40,"output_tokens":9}}}"#,
        ];
        let shown: String = lines.iter().map(|l| s.feed(l)).collect();
        assert_eq!(shown, "What next?");
        let r = s.finish().unwrap();
        assert_eq!(r.stop, Stop::ToolUse);
        assert_eq!(r.blocks.len(), 3);
        assert!(matches!(
            &r.blocks[0],
            Block::Opaque {
                provider: ProviderKind::OpenAi,
                ..
            }
        ));
        assert_eq!(r.text(), "What next?");
        assert!(
            matches!(&r.blocks[2], Block::ToolUse { id, input, .. } if id == "call_9" && input["q"] == "why")
        );
        assert_eq!(r.usage.output, 9);

        let mut s = Stream::new(ProviderKind::OpenAi);
        s.feed(r#"data: {"type":"error","code":"server_error","message":"Try again"}"#);
        assert_eq!(s.finish().unwrap_err(), "Try again");
        let mut s = Stream::new(ProviderKind::OpenAi);
        s.feed(r#"data: {"type":"response.failed","response":{"status":"failed","error":{"code":"x","message":"Bad tools"}}}"#);
        assert_eq!(s.finish().unwrap_err(), "Bad tools");
    }

    #[test]
    fn cached_input_costs_less() {
        let p = Price::flat(5.0, 25.0);
        let u = Usage {
            input: 1_000,
            cache_read: 100_000,
            cache_write: 0,
            output: 1_000,
        };
        // 1,000 + 10,000 input-equivalents at $5/M, plus $0.025 output.
        assert_eq!(u.cost(ProviderKind::Anthropic, &p), 80_000);
        assert!(u.cost(ProviderKind::OpenAi, &p) > u.cost(ProviderKind::Anthropic, &p));
    }
}
