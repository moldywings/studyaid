//! App-wide settings, kept in the system's app config folder (not in the
//! vault, since they belong to this computer).

use std::collections::HashMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use studyaid_core::ai::convo::{CacheRetention, Effort};
use studyaid_core::ai::grading::Grading;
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
    /// The app's language: "en" or "ja".
    pub language: String,
    /// Ask the AI to write in the app's language.
    pub ai_follows_language: bool,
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
    /// Pause AI when the same request keeps repeating (off by default).
    pub pause_on_repeat: bool,
    /// Prices per model in dollars per million tokens, for models the app
    /// doesn't know (entered by the user or read from OpenRouter).
    pub prices: HashMap<String, Price>,
    /// How strict grading is, in quizzes, exams, worksheets and lessons.
    pub grading: Grading,
    pub tutor: TutorSettings,
}

/// How the tutor runs lessons.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TutorSettings {
    /// The model that probes and teaches: "smart" (or empty), "fast" or a
    /// model's id.
    pub model: String,
    /// The model for side questions and condensing: "fast" (or empty),
    /// "smart" or a model's id.
    pub side_model: String,
    /// How long providers keep the start of the lesson cached.
    pub cache: CacheRetention,
    /// How hard the model thinks, where the provider supports it.
    pub effort: Effort,
    /// "mixed", "multiple_choice" or "free_recall".
    pub quiz_style: String,
    /// Condense the lesson once a request reaches this many tokens.
    pub condense_after: u64,
    /// The most the tutor writes in one turn.
    pub max_tokens: u32,
    /// Take the ideas taught in lessons into the graph (with the fast
    /// model).
    pub extract_ideas: bool,
    /// Rich blocks the tutor is told it can use.
    pub chemistry: bool,
    pub music: bool,
    pub tikz: bool,
    /// Let the tutor search the web and read pages.
    pub research: bool,
    /// "tavily", "brave" or "exa".
    pub search: String,
    /// "" for the AI provider (or the system's speech recognition), or
    /// "deepgram".
    pub dictation: String,
}

impl Default for TutorSettings {
    fn default() -> Self {
        TutorSettings {
            model: String::new(),
            side_model: String::new(),
            cache: CacheRetention::Short,
            effort: Effort::Medium,
            quiz_style: "mixed".into(),
            condense_after: 60_000,
            max_tokens: 4096,
            extract_ideas: true,
            chemistry: false,
            music: false,
            tikz: false,
            research: false,
            search: "tavily".into(),
            dictation: String::new(),
        }
    }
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
            pause_on_repeat: false,
            prices: HashMap::new(),
            grading: Grading::default(),
            tutor: TutorSettings::default(),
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
            language: "en".into(),
            ai_follows_language: true,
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
