//! The batch tool: many vault changes in one authorized call.
//!
//! A batch is a list of items that are validated against the same rights as the
//! single-item operations, applied in a fixed order, and committed as one local
//! change. The only item that carries content is `write_file`, which writes a
//! whole file the bridge does not parse; notes, Bases and canvases keep their own
//! tools, which preserve managed frontmatter and protected tags.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::headless::{CommitTrailer, LocalRenamePair};
use crate::new_note::{ContentEncoding, WriteError};

/// Trailer naming the producer of a batch commit.
pub const BATCH_ORIGIN_TRAILER: &str = "Obts-Origin";
/// Trailer naming one batch, one per batch captured in the same commit.
pub const BATCH_ID_TRAILER: &str = "Obts-Batch";
pub const BATCH_ORIGIN_VALUE: &str = "bridge batch";

/// One item of a batch. Every operation is the same operation the dedicated tool
/// performs, checked against the same right.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum VaultChangeItem {
    CreateFolder {
        path: String,
    },
    /// Create-or-replace one whole file at an exact path. Only a file the bridge
    /// does not parse (not `md`, `base` or `canvas`) may be written this way.
    /// A replace carries the revision it replaces, like every other
    /// existing-file mutation; a create needs none.
    WriteFile {
        path: String,
        content: String,
        #[serde(default)]
        content_encoding: ContentEncoding,
        #[serde(default)]
        expected_revision: Option<String>,
    },
    MoveFile {
        id: String,
        to_folder: String,
        #[serde(default)]
        expected_revision: Option<String>,
    },
    RenameFile {
        id: String,
        name: String,
        #[serde(default)]
        expected_revision: Option<String>,
    },
    RenameFolder {
        path: String,
        name: String,
    },
    MoveFolder {
        path: String,
        parent: String,
    },
    UpdateTags {
        id: String,
        #[serde(default)]
        add: Vec<String>,
        #[serde(default)]
        remove: Vec<String>,
        #[serde(default)]
        expected_revision: Option<String>,
    },
    /// Delete one file. Like a single delete it is bound to the revision the
    /// caller read: without one the batch is refused with 428.
    DeleteFile {
        id: String,
        #[serde(default)]
        expected_revision: Option<String>,
    },
    DeleteFolder {
        path: String,
    },
}

impl VaultChangeItem {
    pub fn operation(&self) -> &'static str {
        match self {
            Self::CreateFolder { .. } => "create_folder",
            Self::WriteFile { .. } => "write_file",
            Self::MoveFile { .. } => "move_file",
            Self::RenameFile { .. } => "rename_file",
            Self::RenameFolder { .. } => "rename_folder",
            Self::MoveFolder { .. } => "move_folder",
            Self::UpdateTags { .. } => "update_tags",
            Self::DeleteFile { .. } => "delete_file",
            Self::DeleteFolder { .. } => "delete_folder",
        }
    }

    /// The path or file this item names, for failure reporting.
    pub fn target(&self) -> &str {
        match self {
            Self::CreateFolder { path }
            | Self::WriteFile { path, .. }
            | Self::RenameFolder { path, .. }
            | Self::MoveFolder { path, .. }
            | Self::DeleteFolder { path } => path,
            Self::MoveFile { id, .. }
            | Self::RenameFile { id, .. }
            | Self::UpdateTags { id, .. }
            | Self::DeleteFile { id, .. } => id,
        }
    }

    /// The order items are applied in: folders that will receive files first,
    /// then files written into them, then file moves and renames, then folder
    /// renames and moves, then tag changes, then file deletes, and folder
    /// deletions last, once nothing lives there.
    fn phase(&self) -> u8 {
        match self {
            Self::CreateFolder { .. } => 0,
            Self::WriteFile { .. } => 1,
            Self::MoveFile { .. } | Self::RenameFile { .. } => 2,
            Self::RenameFolder { .. } | Self::MoveFolder { .. } => 3,
            Self::UpdateTags { .. } => 4,
            Self::DeleteFile { .. } => 5,
            Self::DeleteFolder { .. } => 6,
        }
    }
}

/// Request for `apply_vault_changes`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApplyVaultChangesRequest {
    #[serde(default)]
    pub dry_run: bool,
    pub items: Vec<VaultChangeItem>,
}

/// Counts a dry run returns without applying anything.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct VaultChangeSummary {
    /// How many items added each tag.
    pub added_tags: BTreeMap<String, usize>,
    /// How many files land in each destination folder.
    pub destination_folders: BTreeMap<String, usize>,
    /// Files whose content would change and that this context may read.
    pub readable_files: Vec<String>,
    /// Files a `write_file` item would create or replace.
    pub written_files: Vec<String>,
    /// Files a `delete_file` item deletes.
    pub deleted_files: Vec<String>,
    pub rewritten_unreadable_count: usize,
}

/// Result of `apply_vault_changes`.
#[derive(Clone, Debug, Serialize)]
pub struct ApplyVaultChangesResponse {
    pub batch_id: String,
    pub dry_run: bool,
    pub status: &'static str,
    pub items_applied: usize,
    pub summary: VaultChangeSummary,
    pub rewritten: Vec<String>,
    pub rewritten_unreadable_count: usize,
    pub files_moved: Vec<String>,
    /// Trailers the local commit that captures this batch will carry.
    pub commit_trailers: Vec<CommitTrailerView>,
    pub local_projection: &'static str,
    pub operation_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct CommitTrailerView {
    pub key: String,
    pub value: String,
}

/// The trailers a batch commit carries: the producer, and this batch's id.
pub fn commit_trailers_for(batch_id: &str) -> Vec<CommitTrailer> {
    vec![
        CommitTrailer {
            key: BATCH_ORIGIN_TRAILER.to_string(),
            value: BATCH_ORIGIN_VALUE.to_string(),
        },
        CommitTrailer {
            key: BATCH_ID_TRAILER.to_string(),
            value: batch_id.to_string(),
        },
    ]
}

/// One item that failed validation, with the reason and the caller-known target.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct VaultChangeFailure {
    pub index: usize,
    pub op: &'static str,
    pub target: String,
    pub reason: String,
}

impl VaultChangeFailure {
    pub fn new(index: usize, item: &VaultChangeItem, reason: String) -> Self {
        Self {
            index,
            op: item.operation(),
            target: item.target().to_string(),
            reason,
        }
    }
}

/// Refuses a batch above the configured item limit.
pub fn check_batch_size(items: usize, max_batch_items: usize) -> Result<(), WriteError> {
    if items == 0 {
        return Err(WriteError::InvalidUpdate {
            reason: "a batch needs at least one item".to_string(),
        });
    }
    if items > max_batch_items {
        return Err(WriteError::InvalidUpdate {
            reason: format!(
                "the batch carries {items} items, above the configured maximum of {max_batch_items}"
            ),
        });
    }
    Ok(())
}

/// Items in application order, with their original index kept for reporting.
pub fn ordered_items(items: &[VaultChangeItem]) -> Vec<(usize, &VaultChangeItem)> {
    let mut ordered = items.iter().enumerate().collect::<Vec<_>>();
    ordered.sort_by_key(|(index, item)| (item.phase(), *index));
    ordered
}

/// Refuses a batch after validation, listing every item that failed.
pub fn batch_failed(failures: Vec<VaultChangeFailure>, applied: bool) -> WriteError {
    WriteError::BatchItemsFailed { failures, applied }
}

/// The rename pairs a batch produced, for the local-change hint.
pub fn rename_pairs(renames: &BTreeMap<String, String>) -> Vec<LocalRenamePair> {
    renames
        .iter()
        .filter(|(from, to)| from != to)
        .map(|(from, to)| LocalRenamePair {
            source_path: from.clone(),
            destination_path: to.clone(),
        })
        .collect()
}
