//! Core logic for StudyAid.
//!
//! Everything the app knows lives in a *vault*: an ordinary folder of plain
//! files that stays readable without the app and opens cleanly in Obsidian.
//! This crate has no UI or Tauri dependencies, so it can be tested on its own
//! and reused by the mobile app later.

pub mod ai;
pub mod backup;
pub mod cad;
pub mod cards;
pub mod chats;
pub mod circles;
pub mod error;
pub mod exams;
pub mod expr;
pub mod frontmatter;
pub mod graph;
pub mod graph_layout;
pub mod history;
pub mod ideas;
pub mod kinds;
pub mod knowledge;
pub mod known_vaults;
pub mod links;
pub mod look;
pub mod order;
pub mod pack;
pub mod paths;
pub mod projects;
pub mod pdftext;
pub mod questions;
pub mod review;
pub mod sample;
pub mod search;
pub mod srs;
pub mod stats;
pub mod tutor;
pub mod vault;
pub mod weak;
pub mod worksheets;

pub use error::{Error, Result};
pub use vault::Vault;
