//! API keys, kept in the system's password storage (Keychain on macOS,
//! Credential Manager on Windows, the Secret Service on Linux), never in a
//! plain file. If the system has no password storage, a key is kept in memory
//! for this session only and has to be entered again next time.

use std::collections::HashMap;
use std::sync::Mutex;

use serde::Serialize;
use studyaid_core::ai::provider::ProviderKind;

const SERVICE: &str = "io.github.moldywings.studyaid";

static SESSION_ONLY: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum KeyStorage {
    /// Saved in the system's password storage.
    System,
    /// Only in memory until the app closes.
    SessionOnly,
}

/// Services other than AI providers that StudyAid keeps a key for: web
/// search for the tutor, and dictation.
pub const SERVICES: &[&str] = &["tavily", "brave", "exa", "deepgram"];

fn entry(name: &str) -> keyring::Result<keyring::Entry> {
    keyring::Entry::new(SERVICE, &format!("{name}-api-key"))
}

fn session_get(name: &str) -> Option<String> {
    SESSION_ONLY.lock().ok()?.as_ref()?.get(name).cloned()
}

fn session_set(name: &str, key: Option<String>) {
    if let Ok(mut map) = SESSION_ONLY.lock() {
        let map = map.get_or_insert_with(HashMap::new);
        match key {
            Some(k) => map.insert(name.to_string(), k),
            None => map.remove(name),
        };
    }
}

pub fn get(provider: ProviderKind) -> Option<(String, KeyStorage)> {
    get_named(provider.id())
}

pub fn set(provider: ProviderKind, key: &str) -> KeyStorage {
    set_named(provider.id(), key)
}

pub fn delete(provider: ProviderKind) {
    delete_named(provider.id())
}

pub fn get_named(name: &str) -> Option<(String, KeyStorage)> {
    if let Some(k) = session_get(name) {
        return Some((k, KeyStorage::SessionOnly));
    }
    let key = entry(name).ok()?.get_password().ok()?;
    (!key.is_empty()).then_some((key, KeyStorage::System))
}

pub fn set_named(name: &str, key: &str) -> KeyStorage {
    let saved = entry(name).and_then(|e| e.set_password(key)).is_ok()
        // Read it back: some setups accept the write but don't keep it.
        && entry(name).and_then(|e| e.get_password()).ok().as_deref() == Some(key);
    if saved {
        session_set(name, None);
        KeyStorage::System
    } else {
        session_set(name, Some(key.to_string()));
        KeyStorage::SessionOnly
    }
}

pub fn delete_named(name: &str) {
    session_set(name, None);
    if let Ok(e) = entry(name) {
        let _ = e.delete_credential();
    }
}
