//! Speech to text through the learner's own AI provider, for providers that
//! take audio: OpenAI (its transcription endpoint) and Gemini (audio in an
//! ordinary request). The window records a short WAV clip and sends it here
//! as base64.

use serde_json::{json, Value};

use super::pricing::{Micros, Price};
use super::provider::ProviderKind;

/// OpenAI's transcription model.
pub const OPENAI_MODEL: &str = "gpt-4o-mini-transcribe";
/// What OpenAI's transcription costs at most, in dollars per minute
/// (whisper-1's price, the dearest of its transcription models).
const OPENAI_PER_MINUTE: f64 = 0.006;
/// Gemini counts audio as 32 tokens a second.
const GEMINI_TOKENS_PER_SECOND: u64 = 32;
/// The longest clip accepted, in seconds.
pub const MAX_SECONDS: f64 = 300.0;

pub fn supported(kind: ProviderKind) -> bool {
    matches!(kind, ProviderKind::OpenAi | ProviderKind::Gemini)
}

/// A request with a raw body (multipart for OpenAI).
#[derive(Debug, Clone)]
pub struct SpeechRequest {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

/// The most a clip of `seconds` could cost.
pub fn max_cost(kind: ProviderKind, price: Option<&Price>, seconds: f64) -> Option<Micros> {
    match kind {
        ProviderKind::OpenAi => {
            Some((seconds.max(1.0) / 60.0 * OPENAI_PER_MINUTE * 1e6).ceil() as Micros)
        }
        ProviderKind::Gemini => {
            let input = (seconds.max(1.0).ceil() as u64) * GEMINI_TOKENS_PER_SECOND + 200;
            price.map(|p| p.cost(input, 2_000))
        }
        _ => None,
    }
}

/// What a clip actually cost, from Gemini's reported usage or OpenAI's
/// per-minute price.
pub fn cost(kind: ProviderKind, price: Option<&Price>, seconds: f64, body: &Value) -> Micros {
    match kind {
        ProviderKind::Gemini => {
            let u = &body["usageMetadata"];
            let input = u["promptTokenCount"].as_u64().unwrap_or(0);
            let output = u["candidatesTokenCount"].as_u64().unwrap_or(0)
                + u["thoughtsTokenCount"].as_u64().unwrap_or(0);
            price.map(|p| p.cost(input, output)).unwrap_or(0)
        }
        _ => max_cost(kind, price, seconds).unwrap_or(0),
    }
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

/// The request that transcribes `wav_base64`, or `None` when the provider
/// can't take audio.
pub fn build(
    kind: ProviderKind,
    base_url: &str,
    key: &str,
    model: &str,
    wav_base64: &str,
) -> Option<SpeechRequest> {
    let base = base(kind, base_url);
    match kind {
        ProviderKind::OpenAi => {
            let wav = decode_base64(wav_base64)?;
            let boundary = format!("studyaid{:016x}", wav.len() as u64 ^ 0x5bd1_e995_1234_abcd);
            let mut body = Vec::with_capacity(wav.len() + 512);
            let field = |body: &mut Vec<u8>, name: &str, value: &str| {
                body.extend_from_slice(
                    format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n").as_bytes(),
                );
            };
            field(&mut body, "model", OPENAI_MODEL);
            field(&mut body, "response_format", "json");
            body.extend_from_slice(
                format!(
                    "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"speech.wav\"\r\nContent-Type: audio/wav\r\n\r\n"
                )
                .as_bytes(),
            );
            body.extend_from_slice(&wav);
            body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
            Some(SpeechRequest {
                url: format!("{base}/audio/transcriptions"),
                headers: vec![
                    ("authorization".into(), format!("Bearer {key}")),
                    (
                        "content-type".into(),
                        format!("multipart/form-data; boundary={boundary}"),
                    ),
                ],
                body,
            })
        }
        ProviderKind::Gemini => {
            let model = model.trim_start_matches("models/");
            let body = json!({
                "contents": [{"role": "user", "parts": [
                    {"inline_data": {"mime_type": "audio/wav", "data": wav_base64}},
                    {"text": "Transcribe this speech word for word. Write only what was said, with punctuation, and nothing else. If nothing was said, write nothing."}
                ]}],
                "generationConfig": {"maxOutputTokens": 2000, "temperature": 0},
            });
            Some(SpeechRequest {
                url: format!("{base}/models/{model}:generateContent"),
                headers: vec![
                    ("x-goog-api-key".into(), key.into()),
                    ("content-type".into(), "application/json".into()),
                ],
                body: serde_json::to_vec(&body).ok()?,
            })
        }
        _ => None,
    }
}

/// The text from the provider's answer.
pub fn parse(kind: ProviderKind, body: &Value) -> Result<String, String> {
    let text = match kind {
        ProviderKind::OpenAi => body["text"].as_str().map(str::to_string),
        ProviderKind::Gemini => body["candidates"][0]["content"]["parts"]
            .as_array()
            .map(|parts| {
                parts
                    .iter()
                    .filter(|p| !p["thought"].as_bool().unwrap_or(false))
                    .filter_map(|p| p["text"].as_str())
                    .collect::<String>()
            }),
        _ => None,
    };
    text.map(|t| t.trim().to_string())
        .ok_or_else(|| "The provider's answer had no text in it.".to_string())
}

/// Standard base64 (padding optional, whitespace ignored).
pub fn decode_base64(s: &str) -> Option<Vec<u8>> {
    fn val(c: u8) -> Option<u32> {
        Some(match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return None,
        } as u32)
    }
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut acc = 0u32;
    let mut bits = 0;
    for &c in s.as_bytes() {
        if c == b'=' {
            break;
        }
        if c.is_ascii_whitespace() {
            continue;
        }
        acc = (acc << 6) | val(c)?;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_decodes() {
        assert_eq!(decode_base64("aGVsbG8=").unwrap(), b"hello");
        assert_eq!(decode_base64("aGVsbG8gd29ybGQ").unwrap(), b"hello world");
        assert!(decode_base64("a*b").is_none());
    }

    #[test]
    fn builds_and_parses_for_each_provider() {
        let r = build(ProviderKind::OpenAi, "", "k", "", "aGVsbG8=").unwrap();
        assert_eq!(r.url, "https://api.openai.com/v1/audio/transcriptions");
        let body = String::from_utf8_lossy(&r.body);
        assert!(body.contains("gpt-4o-mini-transcribe"));
        assert!(body.contains("hello"));
        assert!(r.headers[1].1.starts_with("multipart/form-data; boundary="));
        assert_eq!(
            parse(ProviderKind::OpenAi, &json!({"text": " I think it's 5 "})).unwrap(),
            "I think it's 5"
        );

        let g = build(ProviderKind::Gemini, "", "k", "models/gemini-x", "aGVsbG8=").unwrap();
        assert!(g.url.ends_with("/models/gemini-x:generateContent"));
        let v: Value = serde_json::from_slice(&g.body).unwrap();
        assert_eq!(
            v["contents"][0]["parts"][0]["inline_data"]["data"],
            "aGVsbG8="
        );
        let answer = json!({"candidates": [{"content": {"parts": [{"text": "hm", "thought": true}, {"text": "speed over time"}]}}]});
        assert_eq!(
            parse(ProviderKind::Gemini, &answer).unwrap(),
            "speed over time"
        );

        assert!(build(ProviderKind::Anthropic, "", "k", "m", "aGVsbG8=").is_none());
        assert!(!supported(ProviderKind::Ollama));
    }

    #[test]
    fn costs_are_bounded() {
        // A minute on OpenAI is at most 0.6 cents.
        assert_eq!(max_cost(ProviderKind::OpenAi, None, 60.0), Some(6_000));
        let p = Price::flat(1.0, 4.0);
        let worst = max_cost(ProviderKind::Gemini, Some(&p), 10.0).unwrap();
        let used = cost(
            ProviderKind::Gemini,
            Some(&p),
            10.0,
            &json!({"usageMetadata": {"promptTokenCount": 330, "candidatesTokenCount": 20}}),
        );
        assert!(used <= worst);
        assert!(max_cost(ProviderKind::Gemini, None, 10.0).is_none());
    }
}
