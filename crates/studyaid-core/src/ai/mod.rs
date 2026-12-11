//! Bring-your-own AI: provider request shapes, prices, the spending record
//! and the guard that keeps spending under the user's limits.
//!
//! Nothing here sends anything over the network; the desktop shell does that
//! and runs every request through [`guard::Guard`] first.

pub mod annotate;
pub mod assistant;
pub mod chat_review;
pub mod concepts;
pub mod convo;
pub mod speech;
pub mod graphs;
pub mod guard;
pub mod ledger;
pub mod pricing;
pub mod provider;
pub mod tasks;
