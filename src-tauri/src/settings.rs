//! App-wide settings, kept in the system's app config folder (not in the
//! vault, since they belong to this computer).

use std::collections::HashMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use studyaid_core::ai::pricing::Price;
use studyaid_core::ai::provider::ProviderKind;
use studyaid_core::known_vaults::RecentVault;
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub last_vault: Option<PathBuf>,
    /// Vaults opened before, most recent first.
    pub recent_vaults: Vec<RecentVault>,
    /// "dark", "light" or "system".
    pub theme: String,
    pub accent: String,
    pub font_size: u32,
    pub line_height: f32,
    pub new_cards_per_session: usize,
    /// Default number of questions in a new exam.
    pub exam_questions: usize,
    /// Look for a new version of StudyAid when the app starts.
    pub check_for_updates: bool,
    /// Back the vault up automatically.
    pub backups: bool,
    /// Hours between automatic backups.
    pub backup_every_hours: u32,
    /// Automatic backups kept per vault.
    pub backups_kept: usize,
    pub ai: AiSettings,
}

/// Bring-your-own AI. The API key itself is not here: it lives in the
/// system's password storage.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AiSettings {
    /// `None` until AI is set up.
    pub provider: Option<ProviderKind>,
    /// Only needed for Ollama on another port or computer.
    pub base_url: String,
    /// The cheaper model, for cards, summaries and explanations.
    pub fast_model: String,
    /// The stronger model, for grading and tutoring.
    pub smart_model: String,
    /// Dollars per month. AI that costs money stays off without one.
    pub monthly_cap: f64,
    /// Optional dollars per day.
    pub daily_limit: Option<f64>,
    /// Prices per model in dollars per million tokens, for models the app
    /// doesn't know (entered by the user or read from OpenRouter).
    pub prices: HashMap<String, Price>,
}

impl Default for AiSettings {
    fn default() -> Self {
        AiSettings {
            provider: None,
            base_url: String::new(),
            fast_model: String::new(),
            smart_model: String::new(),
            monthly_cap: 5.0,
            daily_limit: None,
            prices: HashMap::new(),
        }
    }
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            last_vault: None,
            recent_vaults: Vec::new(),
            theme: "dark".into(),
            accent: "#8b6cef".into(),
            font_size: 16,
            line_height: 1.6,
            new_cards_per_session: 20,
            exam_questions: 20,
            check_for_updates: true,
            backups: true,
            backup_every_hours: 24,
            backups_kept: 14,
            ai: AiSettings::default(),
        }
    }
}

impl Settings {
    fn file(app: &AppHandle) -> Option<PathBuf> {
        app.path()
            .app_config_dir()
            .ok()
            .map(|d| d.join("settings.json"))
    }

    pub fn load(app: &AppHandle) -> Settings {
        Self::file(app)
            .and_then(|f| std::fs::read_to_string(f).ok())
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, app: &AppHandle) -> std::io::Result<()> {
        let file = Self::file(app).ok_or_else(|| std::io::Error::other("no config folder"))?;
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let text = serde_json::to_string_pretty(self).map_err(std::io::Error::other)?;
        std::fs::write(file, text)
    }
}
