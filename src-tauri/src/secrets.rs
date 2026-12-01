//! API keys, kept in the system's password storage (Keychain on macOS,
//! Credential Manager on Windows, the Secret Service on Linux), never in a
//! plain file. If the system has no password storage, a key is kept in memory
//! for this session only and has to be entered again next time.

use std::collections::HashMap;
use std::sync::Mutex;

use serde::Serialize;
use studyaid_core::ai::provider::ProviderKind;

const SERVICE: &str = "io.github.moldywings.studyaid";

static SESSION_ONLY: Mutex<Option<HashMap<ProviderKind, String>>> = Mutex::new(None);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum KeyStorage {
    /// Saved in the system's password storage.
    System,
    /// Only in memory until the app closes.
    SessionOnly,
}

fn entry(provider: ProviderKind) -> keyring::Result<keyring::Entry> {
    keyring::Entry::new(SERVICE, &format!("{}-api-key", provider.id()))
}

fn session_get(provider: ProviderKind) -> Option<String> {
    SESSION_ONLY.lock().ok()?.as_ref()?.get(&provider).cloned()
}

fn session_set(provider: ProviderKind, key: Option<String>) {
    if let Ok(mut map) = SESSION_ONLY.lock() {
        let map = map.get_or_insert_with(HashMap::new);
        match key {
            Some(k) => map.insert(provider, k),
            None => map.remove(&provider),
        };
    }
}

pub fn get(provider: ProviderKind) -> Option<(String, KeyStorage)> {
    if let Some(k) = session_get(provider) {
        return Some((k, KeyStorage::SessionOnly));
    }
    let key = entry(provider).ok()?.get_password().ok()?;
    (!key.is_empty()).then_some((key, KeyStorage::System))
}

pub fn set(provider: ProviderKind, key: &str) -> KeyStorage {
    let saved = entry(provider).and_then(|e| e.set_password(key)).is_ok()
        // Read it back: some setups accept the write but don't keep it.
        && entry(provider).and_then(|e| e.get_password()).ok().as_deref() == Some(key);
    if saved {
        session_set(provider, None);
        KeyStorage::System
    } else {
        session_set(provider, Some(key.to_string()));
        KeyStorage::SessionOnly
    }
}

pub fn delete(provider: ProviderKind) {
    session_set(provider, None);
    if let Ok(e) = entry(provider) {
        let _ = e.delete_credential();
    }
}
