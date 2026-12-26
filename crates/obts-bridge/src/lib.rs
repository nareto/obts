#![recursion_limit = "512"]

pub mod api;
mod api_docs;
pub mod assets;
pub mod authorization;
pub mod base_query;
pub mod batch;
pub mod batch_api;
pub mod canvas;
pub mod config;
pub mod context;
pub mod couchdb;
pub mod encryption;
mod error_metadata;
pub mod filesystem;
pub mod graph;
pub mod headless;
pub mod image_upload;
#[cfg(test)]
mod image_write_tests;
pub mod images;
pub mod links;
pub mod livesync;
pub mod markdown;
pub mod mcp;
pub mod model;
pub mod new_note;
pub mod persistence;
pub mod reference;
pub mod relocation;
pub mod root_ignore;
pub mod runtime_config;
pub mod search;
pub mod selection;
pub mod service;
pub mod store;
pub mod summary;
mod vault_export;
pub mod workers;

pub use api::{AppState, app_router};
pub use model::{Note, NoteId, UnscopedNote};
