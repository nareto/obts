//! Planning and applying a move, rename, folder relocation or file delete.
//!
//! A relocation changes paths and rewrites the links that point at them. The
//! plan is computed entirely from reads before the first byte is written, so a
//! policy refusal, a collision or a missing destination folder refuses without
//! touching the vault, and the whole batch is then applied through one
//! [`VaultWriteBatch`] under one filesystem guard. A delete rewrites nothing:
//! links to a deleted file are left as they are.

use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, Utc};

use crate::authorization::AuthContext;
use crate::batch::VaultWriteBatch;
use crate::filesystem::{FilesystemError, FilesystemSource};
use crate::headless::LocalRenamePair;
use crate::links::{
    LinkRewriteContext, RenameMap, VaultLinkIndex, rewrite_canvas_links, rewrite_markdown_links,
};
use crate::new_note::{NewNoteFileType, WriteError};
use crate::store::{VaultStore, file_type_from_path};

/// One file that will be created at a new path by this relocation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PlannedCreate {
    pub path: String,
    pub content: String,
    pub file_type: NewNoteFileType,
    pub created_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
}

/// One existing file whose links changed in place.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PlannedUpdate {
    pub path: String,
    pub content: String,
    pub expected_revision: String,
    pub created_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
}

/// One file a batch writes verbatim at an exact path. Such a file is never
/// parsed or projected, so it cannot ride the create/update vectors, which only
/// enumerate the supported corpus.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PlannedDirectWrite {
    pub path: String,
    pub content: Vec<u8>,
    /// Source revision the replacement must still match; absent for a create.
    pub expected_revision: Option<String>,
    pub created: bool,
    pub created_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
}

/// One file a batch deletes, bound to the bytes the caller read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PlannedDelete {
    pub path: String,
    /// Source revision the file must still have when it is removed.
    pub expected_revision: String,
    /// A file the bridge does not parse has no derived rows to remove.
    pub opaque: bool,
}

/// Everything a relocation will do, computed before anything is written.
#[derive(Debug, Default)]
pub(crate) struct RelocationPlan {
    pub creates: Vec<PlannedCreate>,
    pub updates: Vec<PlannedUpdate>,
    /// Whole-content writes of files the bridge does not parse, in batch order.
    pub direct_writes: Vec<PlannedDirectWrite>,
    /// Sources of moved files, removed once their destination exists.
    pub removes: Vec<String>,
    pub deletes: Vec<PlannedDelete>,
    /// Images move by a plain rename: their bytes are neither rewritten nor
    /// projected.
    pub image_moves: Vec<LocalRenamePair>,
    pub directory_creates: Vec<String>,
    pub directory_removes: Vec<String>,
    pub rename_pairs: Vec<LocalRenamePair>,
    /// Files whose content changed and that this context may read.
    pub rewritten: Vec<String>,
    /// Files whose content changed but that this context may not read.
    pub rewritten_unreadable: usize,
}

impl RelocationPlan {
    /// Destinations of every moved file.
    pub fn moved_paths(&self) -> Vec<String> {
        let creates = self.creates.iter().map(|create| &create.path);
        let images = self.image_moves.iter().map(|pair| &pair.destination_path);
        creates.chain(images).cloned().collect()
    }

    /// Every path the batch touches, for the local-change hint.
    pub fn changed_paths(&self) -> Vec<String> {
        let mut paths: BTreeSet<String> = BTreeSet::new();
        paths.extend(self.creates.iter().map(|create| create.path.clone()));
        paths.extend(self.updates.iter().map(|update| update.path.clone()));
        paths.extend(self.direct_writes.iter().map(|write| write.path.clone()));
        paths.extend(self.removes.iter().cloned());
        paths.extend(self.deletes.iter().map(|delete| delete.path.clone()));
        for pair in &self.image_moves {
            paths.insert(pair.source_path.clone());
            paths.insert(pair.destination_path.clone());
        }
        paths.into_iter().collect()
    }
}

/// Plans a relocation of `renames` (old path to new path) over the vault.
///
/// Every supported file is read once: a moved file is rewritten as its own
/// destination, and every other file is rewritten when it mentions a moved
/// path. A moved image is renamed as it is; image paths are part of the link
/// index, so the embeds and canvas nodes that show one follow it. A rewrite is mechanical, so it happens even in files this context
/// cannot read; those are only counted, never named. A file in `deleted` is
/// left untouched, because the same batch removes it.
pub(crate) async fn plan_relocation(
    store: &VaultStore,
    auth: &AuthContext,
    filesystem: &FilesystemSource,
    renames: RenameMap,
    overrides: &BTreeMap<String, String>,
    deleted: &BTreeSet<String>,
) -> Result<RelocationPlan, WriteError> {
    let paths =
        filesystem
            .list_supported_files()
            .await
            .map_err(|error| WriteError::InvalidUpdate {
                reason: error.to_string(),
            })?;
    let images = filesystem
        .asset_paths()
        .await
        .map_err(|error| WriteError::InvalidUpdate {
            reason: error.to_string(),
        })?;
    let linkable = paths.iter().chain(&images).cloned().collect::<Vec<_>>();
    ensure_no_case_collision(&linkable, &renames)?;
    let old_index = VaultLinkIndex::new(linkable.iter().cloned());
    let new_index = VaultLinkIndex::new(
        linkable
            .iter()
            .map(|path| renames.get(path).cloned().unwrap_or_else(|| path.clone())),
    );
    let mut needles = renames
        .keys()
        .flat_map(|path| mention_needles(path))
        .collect::<BTreeSet<String>>();
    if needles.iter().any(|needle| needle.contains('%')) {
        // A partially encoded destination (`Q%3A what.md`) matches neither the
        // raw nor the fully encoded form, so every file with a percent sign in
        // it is parsed for this batch.
        needles.insert("%".to_string());
    }

    let mut plan = RelocationPlan::default();
    for (source, destination) in &renames {
        if source != destination && crate::images::is_image_path(source) {
            let pair = LocalRenamePair {
                source_path: source.clone(),
                destination_path: destination.clone(),
            };
            plan.image_moves.push(pair.clone());
            plan.rename_pairs.push(pair);
        }
    }
    for path in &paths {
        if deleted.contains(path) {
            continue;
        }
        let destination = renames.get(path).cloned().unwrap_or_else(|| path.clone());
        let moved = destination != *path;
        let file = filesystem
            .read(path)
            .await
            .map_err(|error| map_filesystem_error(path, error))?;
        // A tag item in the same batch changes the bytes before any link
        // rewriting, so the tag change and the rewrite compose into one write.
        let base_content = overrides
            .get(path)
            .cloned()
            .unwrap_or_else(|| file.content.clone());
        let overridden = base_content != file.content;
        let mentions = needles
            .iter()
            .any(|needle| base_content.contains(needle.as_str()));
        if !moved && !mentions && !overridden {
            continue;
        }
        let context = LinkRewriteContext {
            source_old: path,
            source_new: &destination,
            old_index: &old_index,
            new_index: &new_index,
            renamed: &renames,
        };
        let rewritten = rewrite_content(&base_content, &context, &renames);
        let final_content = rewritten.unwrap_or(base_content);
        let changed = final_content != file.content;
        if moved {
            plan.creates.push(PlannedCreate {
                path: destination.clone(),
                content: final_content,
                file_type: file_type_from_path(&destination),
                created_at: file.created_at,
                updated_at: file.updated_at,
            });
            plan.removes.push(path.clone());
            plan.rename_pairs.push(LocalRenamePair {
                source_path: path.clone(),
                destination_path: destination.clone(),
            });
        } else if changed {
            plan.updates.push(PlannedUpdate {
                path: path.clone(),
                content: final_content,
                expected_revision: file.revision.clone(),
                created_at: file.created_at,
                updated_at: file.updated_at,
            });
        } else {
            continue;
        }
        if changed {
            if store.source_file_readable(auth, &file).await {
                plan.rewritten
                    .push(if moved { destination } else { path.clone() });
            } else {
                plan.rewritten_unreadable += 1;
            }
        }
    }
    Ok(plan)
}

/// Applies a plan to the vault through the batch journal.
pub(crate) async fn apply_relocation(
    plan: &RelocationPlan,
    batch: &mut VaultWriteBatch,
    filesystem: &FilesystemSource,
) -> Result<(), WriteError> {
    for directory in &plan.directory_creates {
        batch
            .create_dir(filesystem, directory)
            .await
            .map_err(|error| WriteError::InvalidUpdate {
                reason: error.to_string(),
            })?;
    }
    // Direct writes land before the relocation vectors: a path the relocation
    // moves away is skipped here, because the move carries its content already.
    for write in &plan.direct_writes {
        if plan.removes.contains(&write.path) {
            continue;
        }
        let result = if write.created {
            batch
                .create_raw_file(filesystem, &write.path, &write.content)
                .await
        } else {
            batch
                .update_raw_file(
                    filesystem,
                    &write.path,
                    &write.content,
                    write.expected_revision.as_deref(),
                )
                .await
        };
        result.map_err(|error| WriteError::InvalidUpdate {
            reason: error.to_string(),
        })?;
    }
    for pair in &plan.image_moves {
        batch
            .rename_file(filesystem, &pair.source_path, &pair.destination_path)
            .await
            .map_err(|error| WriteError::InvalidUpdate {
                reason: error.to_string(),
            })?;
    }
    for create in &plan.creates {
        batch
            .create_file(filesystem, &create.path, &create.content)
            .await
            .map_err(|error| WriteError::InvalidUpdate {
                reason: error.to_string(),
            })?;
    }
    for update in &plan.updates {
        batch
            .update_file(
                filesystem,
                &update.path,
                &update.content,
                Some(&update.expected_revision),
            )
            .await
            .map_err(|error| WriteError::InvalidUpdate {
                reason: error.to_string(),
            })?;
    }
    for remove in &plan.removes {
        batch
            .remove_file(filesystem, remove)
            .await
            .map_err(|error| WriteError::InvalidUpdate {
                reason: error.to_string(),
            })?;
    }
    for delete in &plan.deletes {
        batch
            .delete_file(filesystem, &delete.path, &delete.expected_revision)
            .await
            .map_err(|error| match error {
                // The bytes changed after the caller read them: the ordinary
                // stale precondition, after the whole batch is rolled back.
                FilesystemError::Changed { .. } | FilesystemError::NotFound => {
                    WriteError::RevisionMismatch
                }
                other => WriteError::InvalidUpdate {
                    reason: other.to_string(),
                },
            })?;
    }
    for directory in &plan.directory_removes {
        batch
            .remove_empty_dir(filesystem, directory)
            .await
            .map_err(|error| WriteError::InvalidUpdate {
                reason: error.to_string(),
            })?;
    }
    Ok(())
}

/// Refuses a destination that collides, ignoring case, with an existing vault
/// path or with another destination of the same batch.
///
/// The deployment runs on a case-sensitive filesystem, but every device that
/// syncs the vault may not: `Note.md` and `note.md` are one file on a
/// case-insensitive disk, and the collision would only surface after the vault
/// was already mutated. A case-only rename of a single file onto itself is not a
/// collision with another file and stays allowed.
fn ensure_no_case_collision(paths: &[String], renames: &RenameMap) -> Result<(), WriteError> {
    let existing = paths
        .iter()
        .map(|path| (crate::links::fold_path_case(path), path.clone()))
        .collect::<BTreeMap<_, _>>();
    let mut planned: BTreeMap<String, String> = BTreeMap::new();
    for (from, to) in renames {
        if from == to {
            continue;
        }
        let key = crate::links::fold_path_case(to);
        if let Some(current) = existing.get(&key) {
            let current_moves_away = renames
                .get(current)
                .is_some_and(|destination| crate::links::fold_path_case(destination) != key);
            if current != from && !current_moves_away {
                return Err(WriteError::AlreadyExists { path: to.clone() });
            }
        }
        if let Some(other) = planned.insert(key, to.clone())
            && other != *to
        {
            return Err(WriteError::AlreadyExists { path: to.clone() });
        }
    }
    Ok(())
}

fn rewrite_content(
    content: &str,
    context: &LinkRewriteContext<'_>,
    renames: &RenameMap,
) -> Option<String> {
    match NewNoteFileType::from_path(context.source_old) {
        Some(NewNoteFileType::Md) => {
            rewrite_markdown_links(content, context).map(|result| result.text)
        }
        // Canvas references are vault paths, so only a renamed target changes
        // them, never the source the reference lives in.
        Some(NewNoteFileType::Canvas) => {
            rewrite_canvas_links(content, renames).map(|result| result.text)
        }
        _ => None,
    }
}

/// Cheap substrings that must appear in a file for it to possibly link to
/// `path`. The link index is the correctness source; this only avoids parsing
/// files that cannot mention the moved path.
fn mention_needles(path: &str) -> Vec<String> {
    let base = path.rsplit('/').next().unwrap_or(path);
    let without_extension = base.rsplit_once('.').map(|(stem, _)| stem).unwrap_or(base);
    let path_without_extension = path.rsplit_once('.').map(|(stem, _)| stem).unwrap_or(path);
    let mut needles = vec![
        path.to_string(),
        path_without_extension.to_string(),
        base.to_string(),
        without_extension.to_string(),
    ];
    // A Markdown destination may be percent-encoded, and a partially encoded
    // path matches none of the raw forms, so the encoded spellings are needles
    // too and any file holding a `%` is parsed as a precaution.
    for form in [path, path_without_extension, base, without_extension] {
        let encoded = crate::links::encode_markdown_destination(form);
        if encoded != form {
            needles.push(encoded);
        }
    }
    needles
}

fn map_filesystem_error(path: &str, error: FilesystemError) -> WriteError {
    match error {
        FilesystemError::NotFound => WriteError::NotFound {
            path: path.to_string(),
        },
        other => WriteError::InvalidUpdate {
            reason: other.to_string(),
        },
    }
}
