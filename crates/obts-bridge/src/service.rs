use std::collections::HashMap;
use std::sync::{Arc, Weak};

use chrono::Utc;
use once_cell::sync::Lazy;
use serde_json::Value;
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::sync::{Mutex, Semaphore};
use tracing::{info, warn};

use crate::authorization::AuthContext;
use crate::base_query::{QueryBaseRequest, QueryBaseResponse};
use crate::context::{AssembleContextRequest, AssembleContextResponse};
use crate::filesystem::{FilesystemError, FilesystemSource, RawFilesystemFile};
use crate::headless::{HeadlessClient, HeadlessError, HeadlessFilesystemGuard};
use crate::image_upload::{ImageUpload, PendingImageUploads, UPLOAD_TTL};
use crate::images::{ImageError, image_mime_type, image_revision, is_image_path};
use crate::links::RenameMap;
use crate::model::{Note, NoteId, SelectionResult, VaultFile, VaultFileRead, VaultImageSummary};
use crate::new_note::{
    ContentEncoding, NewNoteFileType, NewNoteRequest, PersistenceFailureKind, UnsettledLocalWork,
    UpdateNoteRequest, WriteError, created_file_title, normalize_vault_path,
};
use crate::relocation::{PlannedDelete, RelocationPlan};
use crate::search::{SearchMode, SearchResponse};
use crate::store::{
    BacklinksResponse, LocalProjectionOutcome, NeighborDirection, NeighborsResponse,
    NewNoteResponse, NoteTimeFilter, NoteVisibility, PathResponse, PreparedVaultWrite,
    QueryNotesRequest, RecentNotesResponse, StatusResponse, TagsResponse, UpdateNoteResponse,
    VaultFileVisibility, VaultStore, is_opaque_path, whole_file_revision,
    whole_file_revision_bytes, write_operation_id as store_write_operation_id,
};
use crate::vault_export::{
    MarkdownExportError, MarkdownExportResponse, export_markdown as build_markdown_export,
};

static MARKDOWN_EXPORT_SEMAPHORE: Lazy<Arc<Semaphore>> = Lazy::new(|| Arc::new(Semaphore::new(1)));

tokio::task_local! {
    static READ_SYNC_STATUS: std::cell::Cell<Option<&'static str>>;
}

pub(crate) async fn with_read_sync_status<T>(
    operation: impl std::future::Future<Output = T>,
) -> (T, Option<&'static str>) {
    READ_SYNC_STATUS
        .scope(std::cell::Cell::new(None), async {
            let result = operation.await;
            (result, READ_SYNC_STATUS.with(std::cell::Cell::get))
        })
        .await
}

#[derive(Clone, Debug)]
pub struct VaultBridgeService {
    pub store: VaultStore,
    pub filesystem: Option<Arc<FilesystemSource>>,
    pub headless: Option<HeadlessClient>,
    vault_write_lock: Arc<Mutex<()>>,
    foreground_write_timeout: std::time::Duration,
    vault_file_repair_locks: Arc<Mutex<HashMap<String, Weak<Mutex<()>>>>>,
    image_uploads: PendingImageUploads,
}

fn maintenance_status(busy: bool, error_code: Option<&str>) -> serde_json::Value {
    match error_code {
        Some("catchup_local_changes") => serde_json::json!({
            "status": "blocked",
            "category": "preserved_local_edits",
            "action": "preserve_local_edits_and_review_recovery"
        }),
        Some("catchup_recovery_required") => serde_json::json!({
            "status": "blocked",
            "category": "catchup_evidence_unverified",
            "action": "preserve_local_files_and_recovery_evidence"
        }),
        _ if busy => serde_json::json!({ "status": "progressing" }),
        _ => serde_json::json!({ "status": "idle" }),
    }
}

/// Request for `move_vault_file`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MoveVaultFileRequest {
    pub id: String,
    pub to_folder: String,
    #[serde(default)]
    pub expected_revision: Option<String>,
}

/// Request for `rename_vault_file`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RenameVaultFileRequest {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub expected_revision: Option<String>,
}

/// Request for `create_vault_folder`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateVaultFolderRequest {
    pub path: String,
}

/// Request for `rename_vault_folder`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RenameVaultFolderRequest {
    pub path: String,
    pub name: String,
}

/// Request for `move_vault_folder`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MoveVaultFolderRequest {
    pub path: String,
    pub parent: String,
}

/// Request for `delete_vault_file`. `expected_revision` is required; it is an
/// option only so that a missing value is the ordinary 428.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeleteVaultFileRequest {
    pub id: String,
    #[serde(default)]
    pub expected_revision: Option<String>,
}

/// Request for `create_image_upload_url`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ImageUploadRequest {
    pub path: String,
    /// The revision the upload replaces; absent for a new image.
    #[serde(default)]
    pub expected_revision: Option<String>,
}

/// An upload the policy allows, and how to send its bytes.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ImageUploadResponse {
    pub path: String,
    /// Where to send the bytes. It is a secret that works once, for this image.
    pub upload_url: String,
    pub method: &'static str,
    pub content_type: &'static str,
    pub max_bytes: usize,
    pub expires_in_seconds: u64,
}

/// Result of a file delete.
#[derive(Debug, Clone, serde::Serialize)]
pub struct VaultFileDeleteResponse {
    pub id: NoteId,
    pub status: &'static str,
    pub operation_id: String,
    pub local_projection: &'static str,
}

/// Result of a file move or rename.
#[derive(Debug, Clone, serde::Serialize)]
pub struct VaultFileRelocationResponse {
    pub id: NoteId,
    pub revision: String,
    pub status: &'static str,
    pub operation_id: String,
    pub local_projection: &'static str,
    /// Rewritten files this context may read.
    pub rewritten: Vec<String>,
    /// Rewritten files it may not read, disclosed only as a count.
    pub rewritten_unreadable_count: usize,
}

/// Result of a tag-only write.
#[derive(Debug, Clone, serde::Serialize)]
pub struct UpdateVaultFileTagsResponse {
    pub id: NoteId,
    pub revision: String,
    pub tags: Vec<String>,
    pub status: &'static str,
    pub operation_id: String,
    pub local_projection: &'static str,
}

/// Result of a folder operation.
#[derive(Debug, Clone, serde::Serialize)]
pub struct VaultFolderResponse {
    pub path: String,
    pub status: &'static str,
    pub local_projection: &'static str,
    pub files_moved: Vec<String>,
    pub files_moved_unreadable_count: usize,
    pub rewritten: Vec<String>,
    pub rewritten_unreadable_count: usize,
    pub operation_id: String,
}

/// A vault file's bytes and policy-relevant metadata, with its body lease
/// released.
///
/// A `VaultFile` read on the SQL backend holds one of the bounded body permits.
/// Keeping it alive while a later read acquires another permit deadlocks as soon
/// as `client.projection_max_inflight_bodies` is small, so every operation that
/// reads more bodies snapshots what it needs and drops the lease first.
struct SourceFileSnapshot {
    path: String,
    content: String,
    revision: String,
    file_type: crate::new_note::NewNoteFileType,
    created_at: Option<chrono::DateTime<Utc>>,
    updated_at: chrono::DateTime<Utc>,
}

impl SourceFileSnapshot {
    fn take(file: VaultFile) -> Self {
        Self {
            path: file.path,
            content: file.content,
            revision: file.revision,
            file_type: file.file_type,
            created_at: file.created_at,
            updated_at: file.updated_at,
        }
    }
}

struct AppliedRelocation {
    revisions: std::collections::BTreeMap<String, String>,
    rewritten: Vec<String>,
    rewritten_unreadable: usize,
    moved_readable: Vec<String>,
    operation_id: String,
    /// Whether every deleted file also left the derived projection.
    deletes_projected: bool,
}

/// The one hint a relocation queues, and the refusal when the headless client
/// could not read it as one message: a batch is one commit or nothing.
fn one_message_hint(
    plan: &RelocationPlan,
    directories_changed: bool,
    commit_trailers: &[crate::headless::CommitTrailer],
) -> Result<crate::headless::LocalChangesHint, ServiceError> {
    let hint = crate::headless::LocalChangesHint {
        paths: plan.changed_paths(),
        rename_pairs: plan.rename_pairs.clone(),
        directories_changed,
        commit_trailers: commit_trailers.to_vec(),
    };
    if !hint.fits_one_message() {
        return Err(ServiceError::Write(WriteError::InvalidUpdate {
            reason: format!(
                "this change touches {} paths and {} rename pairs; its local-change hint would be {} bytes, above the {}-byte headless message limit, so it could not stay one commit. Split it into smaller batches",
                hint.paths.len(),
                hint.rename_pairs.len(),
                hint.request_bytes(),
                crate::headless::LocalChangesHint::max_request_bytes()
            ),
        }));
    }
    Ok(hint)
}

/// Whole-file revision of a file the bridge does not parse. An image keeps the
/// revision domain its reads report.
fn unparsed_file_revision(path: &str, bytes: &[u8]) -> String {
    if is_image_path(path) {
        image_revision(bytes)
    } else {
        whole_file_revision_bytes(bytes)
    }
}

/// An image has no frontmatter, so there is no tag to change on one.
fn refuse_image_tags(path: &str) -> Result<(), ServiceError> {
    if is_image_path(path) {
        return Err(ServiceError::Write(WriteError::InvalidUpdate {
            reason: format!("'{path}' is an image; an image carries no tags"),
        }));
    }
    Ok(())
}

/// Whether `path` lies inside `folder`.
fn is_inside(path: &str, folder: &str) -> bool {
    path.len() > folder.len() && path.starts_with(folder) && path[folder.len()..].starts_with('/')
}

/// The on-disk path a batch item refers to, after earlier items may have renamed
/// it.
fn resolve_batch_source(renames: &crate::links::RenameMap, id: &str) -> String {
    renames
        .iter()
        .find(|(_, destination)| destination.as_str() == id)
        .map(|(source, _)| source.clone())
        .unwrap_or_else(|| id.to_string())
}

/// A batch id: unique per call and short enough to read in a commit trailer.
fn new_batch_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQUENCE: AtomicU64 = AtomicU64::new(1);
    let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let mut hasher = Sha256::new();
    hasher.update(b"obts-batch:");
    hasher.update(
        Utc::now()
            .timestamp_nanos_opt()
            .unwrap_or_default()
            .to_string(),
    );
    hasher.update(b":");
    hasher.update(sequence.to_string());
    hex::encode(hasher.finalize())[..16].to_string()
}

fn validate_folder_target(path: &str) -> Result<String, WriteError> {
    crate::new_note::validate_folder_path(path)
}

/// A folder something moves into. The vault root is a valid destination,
/// spelled `""` or `/`, and comes back as `""`; policy decides whether a
/// context may use it.
fn validate_destination_folder(path: &str) -> Result<String, WriteError> {
    if path.trim().trim_matches('/').is_empty() {
        return Ok(String::new());
    }
    validate_folder_target(path)
}

/// A request path in the one spelling the vault uses, so a policy rule, the read
/// and the write it authorizes all name the same file.
fn resolve_request_path(input: &str) -> Result<String, ServiceError> {
    normalize_vault_path(input)
        .ok_or_else(|| ServiceError::BadRequest(format!("'{input}' is not a vault-relative path")))
}

/// The path of `name` inside `folder`, where `""` is the vault root.
fn path_in_folder(folder: &str, name: &str) -> String {
    if folder.is_empty() {
        name.to_string()
    } else {
        format!("{folder}/{name}")
    }
}

/// Parent folder of a vault path, or the path itself when it has none.
fn parent_of(path: &str) -> String {
    match path.rfind('/') {
        Some(0) => String::new(),
        Some(index) => path[..index].to_string(),
        None => path.to_string(),
    }
}

/// Deepest paths first, so nested folders are removed before their parents.
fn deepest_first(mut paths: Vec<String>) -> Vec<String> {
    paths.sort();
    paths.dedup();
    paths.sort_by_key(|path| std::cmp::Reverse(path.matches('/').count()));
    paths
}

impl VaultBridgeService {
    #[cfg(test)]
    pub fn new_for_tests(store: VaultStore) -> Self {
        Self {
            store,
            filesystem: None,
            headless: None,
            vault_write_lock: Arc::new(Mutex::new(())),
            foreground_write_timeout: std::time::Duration::from_secs(120),
            vault_file_repair_locks: Arc::new(Mutex::new(HashMap::new())),
            image_uploads: PendingImageUploads::default(),
        }
    }

    pub fn new_with_filesystem(
        store: VaultStore,
        filesystem: Arc<FilesystemSource>,
        headless: Option<HeadlessClient>,
    ) -> Self {
        Self {
            store,
            filesystem: Some(filesystem),
            headless,
            vault_write_lock: Arc::new(Mutex::new(())),
            foreground_write_timeout: std::time::Duration::from_secs(120),
            vault_file_repair_locks: Arc::new(Mutex::new(HashMap::new())),
            image_uploads: PendingImageUploads::default(),
        }
    }

    fn write_deadline(&self) -> tokio::time::Instant {
        tokio::time::Instant::now() + self.foreground_write_timeout
    }

    async fn write_guard(
        &self,
        deadline: tokio::time::Instant,
    ) -> Result<tokio::sync::MutexGuard<'_, ()>, ServiceError> {
        if tokio::time::Instant::now() >= deadline {
            return Err(ServiceError::Headless(HeadlessError::Busy));
        }
        tokio::time::timeout_at(deadline, self.vault_write_lock.lock())
            .await
            .map_err(|_| ServiceError::Headless(HeadlessError::Busy))
    }

    pub fn with_foreground_write_timeout(mut self, timeout: std::time::Duration) -> Self {
        self.foreground_write_timeout = timeout.max(std::time::Duration::from_secs(1));
        self
    }

    fn ensure_read_available(&self) -> Result<(), ServiceError> {
        if let Some(client) = self.headless.as_ref()
            && (!client.is_paired() || !client.is_available())
        {
            return Err(ServiceError::Headless(client.availability_error()));
        }
        if self.store.uses_sql_backend()
            && self
                .filesystem
                .as_ref()
                .is_some_and(|filesystem| !filesystem.is_read_available())
        {
            return Err(ServiceError::IndexCatchingUp);
        }
        self.capture_read_sync_status();
        Ok(())
    }

    pub async fn operational_status(&self) -> serde_json::Value {
        let status = self.status().await;
        let process = &status.headless_process;
        let headless_status = match self.headless.as_ref() {
            None => "disabled",
            Some(_) if process.circuit_open && process.retry_after_seconds.is_some() => {
                "circuit_paused"
            }
            Some(_) if !process.up => "recovering",
            Some(client) if !client.is_paired() => "not_paired",
            Some(_) if process.busy => "busy",
            Some(_) => "healthy",
        };
        let retry_after_seconds = process.retry_after_seconds.or(match headless_status {
            "busy" => Some(1),
            "recovering" => Some(2),
            _ => None,
        });
        let cached_error = self.headless.as_ref().and_then(|client| {
            client
                .cached_state()
                .get("last_error_code")
                .and_then(serde_json::Value::as_str)
                .map(ToOwned::to_owned)
        });
        serde_json::json!({
            "readiness": status.status,
            "dependencies": status.dependencies,
            "headless": {
                "status": headless_status,
                "retryAfterSeconds": retry_after_seconds,
                "admissionTimeoutSeconds": self.foreground_write_timeout.as_secs()
            },
            "maintenance": maintenance_status(process.busy, cached_error.as_deref())
        })
    }

    pub fn ensure_index_current(&self) -> Result<(), ServiceError> {
        if let Some(client) = self.headless.as_ref() {
            if !client.is_paired() {
                return Err(ServiceError::HeadlessNotPaired);
            }
            // A quarantined, restarting or circuit-paused child is a transient
            // outage of a paired device, not a pairing problem.
            if !client.is_available() {
                return Err(ServiceError::Headless(client.availability_error()));
            }
        }
        if self
            .filesystem
            .as_ref()
            .is_some_and(|filesystem| !filesystem.is_index_current())
        {
            return Err(ServiceError::IndexCatchingUp);
        }
        Ok(())
    }

    async fn sql_read_guard(&self) -> Result<tokio::sync::RwLockReadGuard<'_, ()>, ServiceError> {
        let guard = self
            .filesystem
            .as_ref()
            .expect("SQL filesystem")
            .projection_lock
            .try_read()
            .map_err(|_| ServiceError::IndexCatchingUp)?;
        self.ensure_read_available()?;
        self.capture_read_sync_status();
        Ok(guard)
    }

    fn capture_read_sync_status(&self) {
        let status = self.sync_status();
        let _ = READ_SYNC_STATUS.try_with(|captured| {
            if captured.get() != Some("pending") {
                captured.set(Some(status));
            }
        });
    }

    async fn strict_sql_read_guard(
        &self,
    ) -> Result<
        (
            tokio::sync::MutexGuard<'_, ()>,
            Option<HeadlessFilesystemGuard<'_>>,
            tokio::sync::RwLockReadGuard<'_, ()>,
        ),
        ServiceError,
    > {
        let lock = self.vault_write_lock.lock().await;
        let headless = if let Some(client) = &self.headless {
            Some(
                client
                    .lock_filesystem()
                    .await
                    .map_err(ServiceError::Headless)?,
            )
        } else {
            None
        };
        let projection = self
            .filesystem
            .as_ref()
            .expect("SQL filesystem")
            .projection_lock
            .read()
            .await;
        self.ensure_index_current()?;
        Ok((lock, headless, projection))
    }

    pub(crate) async fn capture_embedding_source(
        &self,
        token: &crate::store::EmbeddingNoteToken,
    ) -> Result<Option<(crate::filesystem::FilesystemFile, String)>, ServiceError> {
        let _guard = self.strict_sql_read_guard().await?;
        let Some((path, title)) = self.store.embedding_source(token).await? else {
            return Ok(None);
        };
        let file = self
            .filesystem
            .as_ref()
            .expect("worker filesystem")
            .read_attested(&path, &token.revision)
            .await
            .map_err(|_| ServiceError::IndexCatchingUp)?;
        Ok(Some((file, title)))
    }

    pub async fn get_note(
        &self,
        auth: &AuthContext,
        note_id: &NoteId,
    ) -> Result<Note, ServiceError> {
        if self.store.uses_sql_backend() {
            let _guard = self.sql_read_guard().await?;
            return self.store.sql_get_note(auth, note_id).await;
        }
        self.ensure_read_available()?;
        if let Some(note) = self.store.get_note_for_policy(auth, note_id).await {
            return Ok(note);
        }

        let visibility = self.store.note_visibility_for_policy(auth, note_id).await;
        log_note_lookup_miss(auth, "id", note_id.as_str(), visibility);
        if visibility == NoteVisibility::Accessible {
            Err(ServiceError::IndexCatchingUp)
        } else {
            Err(ServiceError::NotFound)
        }
    }

    pub async fn get_note_by_title(
        &self,
        auth: &AuthContext,
        title: &str,
    ) -> Result<Note, ServiceError> {
        if self.store.uses_sql_backend() {
            let _guard = self.sql_read_guard().await?;
            return self.store.sql_get_title(auth, title).await;
        }
        self.ensure_read_available()?;
        if let Some(note) = self.store.get_note_by_title_for_policy(auth, title).await {
            return Ok(note);
        }

        let visibility = self.store.title_visibility_for_policy(auth, title).await;
        log_note_lookup_miss(auth, "title", title, visibility);
        if visibility == NoteVisibility::Accessible {
            Err(ServiceError::IndexCatchingUp)
        } else {
            Err(ServiceError::NotFound)
        }
    }

    pub async fn search(
        &self,
        auth: &AuthContext,
        query: &str,
        mode: SearchMode,
        limit: usize,
    ) -> Result<SearchResponse, ServiceError> {
        if self.store.uses_sql_backend() {
            let _guard = self.sql_read_guard().await?;
            return self.store.sql_search(auth, query, mode, limit).await;
        }
        self.ensure_read_available()?;
        Ok(self.store.search_for_policy(auth, query, mode, limit).await)
    }

    pub async fn recent_notes(
        &self,
        auth: &AuthContext,
        since: Option<chrono::DateTime<Utc>>,
        last_n_days: Option<i64>,
        limit: usize,
    ) -> Result<RecentNotesResponse, ServiceError> {
        if self.store.uses_sql_backend() {
            let threshold = if let Some(since) = since {
                since
            } else if let Some(days) = last_n_days {
                if days <= 0 {
                    return Err(ServiceError::BadRequest(
                        "last_n_days must be positive".to_string(),
                    ));
                }
                Utc::now() - chrono::Duration::days(days)
            } else {
                return Err(ServiceError::BadRequest(
                    "one of since or last_n_days is required".to_string(),
                ));
            };
            let _guard = self.sql_read_guard().await?;
            return self
                .store
                .sql_query_notes(
                    auth,
                    QueryNotesRequest {
                        time_filter: NoteTimeFilter {
                            updated_strictly_after: Some(threshold),
                            ..Default::default()
                        },
                        limit: Some(limit),
                        ..Default::default()
                    },
                )
                .await;
        }
        self.ensure_read_available()?;
        self.store
            .recent_notes_for_policy(auth, since, last_n_days, limit)
            .await
            .map_err(|error| ServiceError::BadRequest(error.to_string()))
    }

    pub async fn query_notes(
        &self,
        auth: &AuthContext,
        request: QueryNotesRequest,
    ) -> Result<RecentNotesResponse, ServiceError> {
        if self.store.uses_sql_backend() {
            let _guard = self.sql_read_guard().await?;
            return self.store.sql_query_notes(auth, request).await;
        }
        self.ensure_read_available()?;
        Ok(self.store.query_notes_for_policy(auth, request).await)
    }

    pub async fn query_base(
        &self,
        auth: &AuthContext,
        request: QueryBaseRequest,
    ) -> Result<QueryBaseResponse, ServiceError> {
        if self.store.uses_sql_backend() {
            let _guard = self.sql_read_guard().await?;
            return self.store.sql_base(auth, request).await;
        }
        self.ensure_read_available()?;
        self.store
            .query_base_for_policy(auth, request)
            .await
            .map_err(|error| ServiceError::BadRequest(error.to_string()))
    }

    pub async fn neighbors(
        &self,
        auth: &AuthContext,
        note_id: &NoteId,
        depth: usize,
        direction: NeighborDirection,
    ) -> Result<NeighborsResponse, ServiceError> {
        if self.store.uses_sql_backend() {
            let _guard = self.sql_read_guard().await?;
            return self
                .store
                .sql_neighbors(auth, note_id, depth, direction)
                .await;
        }
        self.ensure_read_available()?;
        self.store
            .neighbors_for_policy(auth, note_id, depth, direction)
            .await
            .ok_or(ServiceError::NotFound)
    }

    pub async fn backlinks(
        &self,
        auth: &AuthContext,
        note_id: &NoteId,
    ) -> Result<BacklinksResponse, ServiceError> {
        if self.store.uses_sql_backend() {
            let _guard = self.sql_read_guard().await?;
            return self.store.sql_backlinks(auth, note_id).await;
        }
        self.ensure_read_available()?;
        self.store
            .backlinks_for_policy(auth, note_id)
            .await
            .ok_or(ServiceError::NotFound)
    }

    pub async fn shortest_path(
        &self,
        auth: &AuthContext,
        from: &NoteId,
        to: &NoteId,
    ) -> Result<PathResponse, ServiceError> {
        if self.store.uses_sql_backend() {
            let _guard = self.sql_read_guard().await?;
            return self.store.sql_path(auth, from, to).await;
        }
        self.ensure_read_available()?;
        Ok(self.store.shortest_path_for_policy(auth, from, to).await)
    }

    pub async fn assemble_context(
        &self,
        auth: &AuthContext,
        request: AssembleContextRequest,
    ) -> Result<AssembleContextResponse, ServiceError> {
        if self.store.uses_sql_backend() {
            let _guard = self.sql_read_guard().await?;
            return self.store.sql_context(auth, request).await;
        }
        self.ensure_read_available()?;
        Ok(self.store.assemble_context_for_policy(auth, request).await)
    }

    pub async fn list_tags(
        &self,
        auth: &AuthContext,
        filter: NoteTimeFilter,
    ) -> Result<TagsResponse, ServiceError> {
        if self.store.uses_sql_backend() {
            let _guard = self.sql_read_guard().await?;
            return self.store.sql_tags(auth, filter).await;
        }
        self.ensure_read_available()?;
        Ok(self.store.tags_for_policy(auth, filter).await)
    }

    pub async fn headless_command(
        &self,
        auth: &AuthContext,
        command: &str,
        arguments: Value,
    ) -> Result<Value, ServiceError> {
        if auth.context.as_str() != "admin" {
            return Err(ServiceError::Forbidden);
        }
        if command == "reset-index-projection" {
            self.filesystem
                .as_ref()
                .ok_or_else(|| {
                    ServiceError::BadRequest("filesystem source is disabled".to_string())
                })?
                .reset_commit_projection()
                .await
                .map_err(ServiceError::FilesystemWrite)?;
            return Ok(serde_json::json!({ "status": "index_projection_reset" }));
        }
        if !matches!(
            command,
            "read-state"
                | "read-queue"
                | "read-pending-onboarding"
                | "start-onboarding"
                | "poll-onboarding"
                | "analyze-onboarding"
                | "finish-onboarding"
                | "cancel-onboarding"
                | "record-local-change"
                | "queue-local-changes"
                | "sync-once"
                | "poll-remote-events"
                | "replace-local-with-server"
                | "rebuild-from-server-main"
                | "rename-device"
                | "unpair-device"
                | "reset-local-pairing"
        ) {
            return Err(ServiceError::BadRequest(
                "unsupported headless administration command".to_string(),
            ));
        }
        self.headless
            .as_ref()
            .ok_or_else(|| ServiceError::BadRequest("headless client is disabled".to_string()))?
            .request(command, arguments)
            .await
            .map_err(ServiceError::Headless)
    }

    pub async fn create_note(
        &self,
        auth: &AuthContext,
        request: NewNoteRequest,
    ) -> Result<NewNoteResponse, ServiceError> {
        let mut request = request;
        let requested = request.effective_file_type().map_err(ServiceError::Write)?;
        if requested == NewNoteFileType::Other {
            return self.create_opaque_vault_file(auth, request).await;
        }
        request.file_type = requested;
        let mut request = self.resolve_template_id(auth, request).await?;
        let file_type = request.effective_file_type().map_err(ServiceError::Write)?;
        if file_type == NewNoteFileType::Other {
            return self.create_opaque_vault_file(auth, request).await;
        }
        request.file_type = file_type;
        let deadline = self.write_deadline();
        let _vault_write_guard = self.write_guard(deadline).await?;
        let now = Utc::now();
        let path = self
            .store
            .validate_new_note_write_at(&request, now)
            .await
            .map_err(ServiceError::Write)?;
        let title_truncated = self.store.new_note_title_truncated(&request).await;
        let request = self
            .store
            .prepare_create_note_request(auth, request, &path, now)
            .await
            .map_err(ServiceError::Write)?;

        let write = self
            .store
            .prepare_create_vault_write_at(request, now)
            .await
            .map_err(ServiceError::Write)?;
        let response_id = NoteId::new(write.path.clone());
        let file_type = write.file_type;
        let indexed_as_note = write.note.is_some();
        let operation_id = write.operation_id.clone();
        let response_revision = whole_file_revision(&write.content);
        let response_uid = crate::store::uid_from_content(&write.path, &write.content);
        let filesystem = self
            .filesystem
            .as_ref()
            .ok_or_else(|| ServiceError::BadRequest("filesystem source is disabled".to_string()))?;
        let mut headless_guard = if let Some(headless) = self.headless.as_ref() {
            Some(
                headless
                    .lock_foreground_write_until(deadline)
                    .await
                    .map_err(ServiceError::Headless)?,
            )
        } else {
            None
        };
        let _projection_guard = filesystem.projection_lock.write().await;
        self.ensure_projected_write_within_limit(filesystem, &write.path, write.content.len())
            .await?;
        let revision = filesystem
            .create(&write.path, &write.content)
            .await
            .map_err(ServiceError::FilesystemWrite)?;
        self.notify_headless_write_locked(headless_guard.as_mut(), &write.path)
            .await;
        let projection = self.finalize_prepared_write(write, &revision).await?;
        drop(headless_guard);
        let title = created_file_title(response_id.as_str(), file_type);
        Ok(NewNoteResponse {
            id: response_id,
            title,
            title_truncated,
            uid: response_uid,
            revision: response_revision,
            status: projection.response_status("created"),
            file_type,
            indexed_as_note,
            local_projection: projection.state(),
            operation_id,
        })
    }

    pub async fn update_note(
        &self,
        auth: &AuthContext,
        note_id: &NoteId,
        request: UpdateNoteRequest,
    ) -> Result<UpdateNoteResponse, ServiceError> {
        if self.store.uses_sql_backend() {
            return self.sql_update(auth, note_id, request, false).await;
        }
        let deadline = self.write_deadline();
        let write_lock = self.vault_file_repair_lock(note_id.as_str()).await;
        let _write_guard = tokio::time::timeout_at(deadline, write_lock.lock())
            .await
            .map_err(|_| ServiceError::Headless(HeadlessError::Busy))?;
        let _vault_write_guard = self.write_guard(deadline).await?;
        let filesystem = self.filesystem.as_ref().expect("filesystem source");
        let indexed = matches!(filesystem.is_path_ignored(note_id.as_str()), Ok(false))
            && match self.refresh_vault_file_for_write(auth, note_id).await {
                Ok(_) => true,
                Err(ServiceError::NotFound) => false,
                Err(error) => return Err(error),
            };
        let write = if indexed {
            let now = Utc::now();
            let request = self
                .store
                .prepare_update_note_request(auth, note_id, request, now)
                .await
                .map_err(ServiceError::Write)?;
            self.store
                .prepare_update_note_write_at(note_id, &request, now)
                .await
                .map_err(ServiceError::Write)?
        } else {
            let file = filesystem
                .read(note_id.as_str())
                .await
                .map_err(ServiceError::FilesystemWrite)?;
            self.store
                .prepare_source_update(auth, note_id, request, false, &file)
                .await?
        };
        let operation_id = write.operation_id.clone();
        let response_revision = whole_file_revision(&write.content);
        let filesystem = self
            .filesystem
            .as_ref()
            .ok_or_else(|| ServiceError::BadRequest("filesystem source is disabled".to_string()))?;
        let mut headless_guard = if let Some(headless) = self.headless.as_ref() {
            Some(
                headless
                    .lock_foreground_write_until(deadline)
                    .await
                    .map_err(ServiceError::Headless)?,
            )
        } else {
            None
        };
        let _projection_guard = filesystem.projection_lock.write().await;
        self.ensure_projected_write_within_limit(filesystem, &write.path, write.content.len())
            .await?;
        let revision = filesystem
            .update(
                &write.path,
                &write.content,
                write.expected_couchdb_rev.as_deref(),
            )
            .await
            .map_err(ServiceError::FilesystemWrite)?;
        self.notify_headless_write_locked(headless_guard.as_mut(), &write.path)
            .await;
        let projection = self.finalize_prepared_write(write, &revision).await?;
        drop(headless_guard);
        Ok(UpdateNoteResponse {
            id: note_id.clone(),
            revision: response_revision,
            status: projection.response_status("updated"),
            local_projection: projection.state(),
            operation_id,
        })
    }

    pub fn sync_status(&self) -> &'static str {
        if self.headless.as_ref().is_some_and(|headless| {
            headless.filesystem_busy()
                || self
                    .filesystem
                    .as_ref()
                    .is_some_and(|source| headless.local_head() != source.indexed_commit())
        }) {
            return "pending";
        }
        if self
            .filesystem
            .as_ref()
            .is_none_or(|filesystem| filesystem.is_index_current())
        {
            "current"
        } else {
            "pending"
        }
    }

    pub fn read_available(&self) -> bool {
        self.headless
            .as_ref()
            .is_none_or(|headless| headless.is_paired() && headless.is_available())
            && self.filesystem.as_ref().is_none_or(|filesystem| {
                !self.store.uses_sql_backend() || filesystem.is_read_available()
            })
    }

    pub async fn status(&self) -> StatusResponse {
        let mut status = self.store.status().await;
        if let Some(headless) = self.headless.as_ref() {
            status.headless_process = headless.runtime_status();
            status.dependencies.obts_client = if status.headless_process.up && headless.is_paired()
            {
                "healthy"
            } else {
                status.status = "degraded";
                if status.headless_process.circuit_open {
                    "circuit_open"
                } else if !headless.is_paired() {
                    "not_paired"
                } else {
                    "unavailable"
                }
            };
        }
        if let Some(filesystem) = self.filesystem.as_ref() {
            let mut projection = filesystem.projection_status();
            projection.quarantined = self.store.projection_quarantine_entries().await;
            status.filesystem_projection = projection;
            status.dependencies.headless_vault = if filesystem.is_read_available() {
                if self.sync_status() == "current" {
                    "healthy"
                } else {
                    "sync_pending"
                }
            } else {
                status.status = "degraded";
                "index_catching_up"
            };
        }
        status
    }

    pub async fn get_vault_file(
        &self,
        auth: &AuthContext,
        file_id: &NoteId,
    ) -> Result<VaultFile, ServiceError> {
        self.ensure_vault_file_available(auth, file_id).await
    }

    pub(crate) async fn export_markdown(
        &self,
        auth: &AuthContext,
        if_none_match: &[String],
    ) -> Result<MarkdownExportResponse, MarkdownExportError> {
        let permit = MARKDOWN_EXPORT_SEMAPHORE
            .clone()
            .try_acquire_owned()
            .map_err(|_| MarkdownExportError::Busy)?;
        let source = self.filesystem.clone().ok_or_else(|| {
            MarkdownExportError::Projection("filesystem source is disabled".to_string())
        })?;
        let store = self.store.clone();
        let headless = self.headless.clone();
        let auth = auth.clone();
        let if_none_match = if_none_match.to_vec();
        tokio::spawn(async move {
            let _headless_guard = if let Some(headless) = headless.as_ref() {
                Some(
                    headless
                        .lock_filesystem()
                        .await
                        .map_err(|error| MarkdownExportError::Projection(error.to_string()))?,
                )
            } else {
                None
            };
            let _projection_guard = source.projection_lock.read().await;
            if !source.is_index_current() {
                return Err(MarkdownExportError::IndexCatchingUp);
            }
            build_markdown_export(&store, &source, &auth, &if_none_match, permit).await
        })
        .await
        .map_err(|error| MarkdownExportError::Task(error.to_string()))?
    }

    pub async fn create_vault_file(
        &self,
        auth: &AuthContext,
        request: NewNoteRequest,
    ) -> Result<NewNoteResponse, ServiceError> {
        // A file the bridge does not parse takes the byte-oriented path: no
        // metadata, no validation and no projection.
        let mut request = request;
        let requested = request.effective_file_type().map_err(ServiceError::Write)?;
        if requested == NewNoteFileType::Other {
            return self.create_opaque_vault_file(auth, request).await;
        }
        request.file_type = requested;
        let mut request = self.resolve_template_id(auth, request).await?;
        let file_type = request.effective_file_type().map_err(ServiceError::Write)?;
        if file_type == NewNoteFileType::Other {
            return self.create_opaque_vault_file(auth, request).await;
        }
        request.file_type = file_type;
        let deadline = self.write_deadline();
        let _vault_write_guard = self.write_guard(deadline).await?;
        let now = Utc::now();
        let chosen_folder = request.folder_path().map_err(ServiceError::Write)?;
        let path = self
            .store
            .validate_new_note_write_at(&request, now)
            .await
            .map_err(ServiceError::Write)?;
        let title_truncated = self.store.new_note_title_truncated(&request).await;
        let request = self
            .store
            .prepare_create_note_request(auth, request, &path, now)
            .await
            .map_err(ServiceError::Write)?;
        // The chosen destination folder must already exist: creating it is a
        // separate folder operation with its own right. This runs after the
        // policy decision, so a folder the caller may not write to is answered
        // by the policy, not by its existence.
        if let Some(folder) = chosen_folder.as_deref()
            && !self
                .filesystem()?
                .dir_exists(folder)
                .await
                .map_err(ServiceError::FilesystemWrite)?
        {
            return Err(ServiceError::Write(WriteError::InvalidUpdate {
                reason: format!("folder '{folder}' does not exist"),
            }));
        }

        let write = self
            .store
            .prepare_create_vault_write_at(request, now)
            .await
            .map_err(ServiceError::Write)?;
        let response_id = NoteId::new(write.path.clone());
        let file_type = write.file_type;
        let indexed_as_note = write.note.is_some();
        let operation_id = write.operation_id.clone();
        let response_revision = whole_file_revision(&write.content);
        let response_uid = crate::store::uid_from_content(&write.path, &write.content);
        let filesystem = self
            .filesystem
            .as_ref()
            .ok_or_else(|| ServiceError::BadRequest("filesystem source is disabled".to_string()))?;
        let mut headless_guard = if let Some(headless) = self.headless.as_ref() {
            Some(
                headless
                    .lock_foreground_write_until(deadline)
                    .await
                    .map_err(ServiceError::Headless)?,
            )
        } else {
            None
        };
        let _projection_guard = filesystem.projection_lock.write().await;
        self.ensure_projected_write_within_limit(filesystem, &write.path, write.content.len())
            .await?;
        let revision = filesystem
            .create(&write.path, &write.content)
            .await
            .map_err(ServiceError::FilesystemWrite)?;
        self.notify_headless_write_locked(headless_guard.as_mut(), &write.path)
            .await;
        let projection = self.finalize_prepared_write(write, &revision).await?;
        drop(headless_guard);
        let title = created_file_title(response_id.as_str(), file_type);
        Ok(NewNoteResponse {
            id: response_id,
            title,
            title_truncated,
            uid: response_uid,
            revision: response_revision,
            status: projection.response_status("created"),
            file_type,
            indexed_as_note,
            local_projection: projection.state(),
            operation_id,
        })
    }

    pub async fn edit_vault_file(
        &self,
        auth: &AuthContext,
        file_id: &NoteId,
        request: UpdateNoteRequest,
    ) -> Result<UpdateNoteResponse, ServiceError> {
        if self.filesystem.is_some() && is_opaque_path(file_id.as_str()) {
            return self.edit_opaque_vault_file(auth, file_id, request).await;
        }
        if self.store.uses_sql_backend() {
            return self.sql_update(auth, file_id, request, true).await;
        }
        let deadline = self.write_deadline();
        let write_lock = self.vault_file_repair_lock(file_id.as_str()).await;
        let _write_guard = tokio::time::timeout_at(deadline, write_lock.lock())
            .await
            .map_err(|_| ServiceError::Headless(HeadlessError::Busy))?;
        let _vault_write_guard = self.write_guard(deadline).await?;
        let filesystem = self.filesystem.as_ref().expect("filesystem source");
        let indexed = matches!(filesystem.is_path_ignored(file_id.as_str()), Ok(false))
            && match self.refresh_vault_file_for_write(auth, file_id).await {
                Ok(_) => true,
                Err(ServiceError::NotFound) => false,
                Err(error) => return Err(error),
            };
        let write = if indexed {
            self.store
                .prepare_edit_vault_file_write(auth, file_id, request, Utc::now())
                .await
                .map_err(ServiceError::Write)?
        } else {
            let file = filesystem
                .read(file_id.as_str())
                .await
                .map_err(ServiceError::FilesystemWrite)?;
            self.store
                .prepare_source_update(auth, file_id, request, true, &file)
                .await?
        };
        let operation_id = write.operation_id.clone();
        let response_revision = whole_file_revision(&write.content);
        let filesystem = self
            .filesystem
            .as_ref()
            .ok_or_else(|| ServiceError::BadRequest("filesystem source is disabled".to_string()))?;
        let mut headless_guard = if let Some(headless) = self.headless.as_ref() {
            Some(
                headless
                    .lock_foreground_write_until(deadline)
                    .await
                    .map_err(ServiceError::Headless)?,
            )
        } else {
            None
        };
        let _projection_guard = filesystem.projection_lock.write().await;
        self.ensure_projected_write_within_limit(filesystem, &write.path, write.content.len())
            .await?;
        let revision = filesystem
            .update(
                &write.path,
                &write.content,
                write.expected_couchdb_rev.as_deref(),
            )
            .await
            .map_err(ServiceError::FilesystemWrite)?;
        self.notify_headless_write_locked(headless_guard.as_mut(), &write.path)
            .await;
        let projection = self.finalize_prepared_write(write, &revision).await?;
        drop(headless_guard);
        Ok(UpdateNoteResponse {
            id: file_id.clone(),
            revision: response_revision,
            status: projection.response_status("updated"),
            local_projection: projection.state(),
            operation_id,
        })
    }

    /// Creates one vault file the bridge stores without parsing it: exact bytes
    /// at an exact path, with no managed metadata, no content validation and no
    /// projection into the query index.
    async fn create_opaque_vault_file(
        &self,
        auth: &AuthContext,
        request: NewNoteRequest,
    ) -> Result<NewNoteResponse, ServiceError> {
        let path = request
            .exact_path()
            .map_err(ServiceError::Write)?
            .ok_or_else(|| {
                ServiceError::Write(WriteError::InvalidCreate {
                    reason:
                        "a file the bridge does not parse is created at an exact path; add `path`"
                            .to_string(),
                })
            })?;
        let content = request.content_bytes().map_err(ServiceError::Write)?;
        self.create_unparsed_file(auth, path, content).await
    }

    /// Creates one file from exact bytes, for a file the bridge does not parse.
    async fn create_unparsed_file(
        &self,
        auth: &AuthContext,
        path: String,
        content: Vec<u8>,
    ) -> Result<NewNoteResponse, ServiceError> {
        self.ensure_unparsed_target(&path).await?;
        let content = self.check_unparsed_body(&path, content).await?;
        let now = Utc::now();
        let deadline = self.write_deadline();
        let _vault_write_guard = self.write_guard(deadline).await?;
        let filesystem = self.filesystem()?.clone();
        self.authorize_unparsed_create(auth, &filesystem, &path, now)
            .await?;
        let mut headless_guard = self.lock_headless_write(deadline).await?;
        let _projection_guard = filesystem.projection_lock.write().await;
        filesystem
            .create_bytes(&path, &content)
            .await
            .map_err(ServiceError::FilesystemWrite)?;
        self.notify_headless_write_locked(headless_guard.as_mut(), &path)
            .await;
        // Nothing is projected, so the local change is already visible as bytes.
        filesystem.finish_local_projection(&path, true);
        drop(headless_guard);
        Ok(NewNoteResponse {
            id: NoteId::new(path.clone()),
            title: created_file_title(&path, NewNoteFileType::Other),
            title_truncated: false,
            uid: None,
            revision: unparsed_file_revision(&path, &content),
            status: "created",
            file_type: NewNoteFileType::Other,
            indexed_as_note: false,
            local_projection: "applied",
            operation_id: store_write_operation_id(
                &path,
                &hex::encode(Sha256::digest(&content)),
                now,
            ),
        })
    }

    /// Refuses a path no write of an unparsed file may name, whatever the
    /// policy says.
    async fn ensure_unparsed_target(&self, path: &str) -> Result<(), ServiceError> {
        if crate::filesystem::is_hard_excluded_path(path) {
            return Err(ServiceError::Write(WriteError::InvalidUpdate {
                reason: format!("'{path}' is excluded from bridge reads and writes"),
            }));
        }
        if is_image_path(path) && !self.store.image_settings().await.serves_path(path) {
            return Err(ServiceError::Write(WriteError::InvalidUpdate {
                reason: format!(
                    "'{path}' is an image type this bridge does not serve (images.enabled, images.types)"
                ),
            }));
        }
        Ok(())
    }

    /// Largest image a write may store: one that a read may decode and that the
    /// filesystem's own per-file limit lets a later write replace or delete.
    fn image_write_limit(
        &self,
        config: &crate::config::ImageConfig,
    ) -> Result<usize, ServiceError> {
        let limit = config
            .max_write_bytes
            .min(config.max_source_bytes)
            .min(self.filesystem()?.max_file_bytes());
        Ok(usize::try_from(limit).unwrap_or(usize::MAX))
    }

    /// Refuses a body above the configured per-file cap, and image bytes that
    /// are not the image type the path names. The bytes come back for the write.
    async fn check_unparsed_body(
        &self,
        path: &str,
        bytes: Vec<u8>,
    ) -> Result<Vec<u8>, ServiceError> {
        let image = is_image_path(path);
        let config = self.store.image_settings().await;
        let (setting, limit) = if image {
            ("images.max_write_bytes", self.image_write_limit(&config)?)
        } else {
            (
                "writes.max_opaque_file_bytes",
                self.store.max_opaque_file_bytes().await,
            )
        };
        if bytes.len() > limit {
            return Err(ServiceError::Write(WriteError::BodyTooLarge {
                reason: format!(
                    "the file body is {} bytes, above the configured {setting} limit of {limit}",
                    bytes.len()
                ),
            }));
        }
        if !image {
            return Ok(bytes);
        }
        // A decode costs as much memory as a read, so it takes a body slot too.
        let _body_lease = self
            .filesystem()?
            .acquire_body_lease()
            .await
            .map_err(ServiceError::FilesystemWrite)?;
        crate::images::verify_image_blocking(path.to_string(), bytes, config)
            .await
            .map_err(|error: ImageError| {
                ServiceError::Write(WriteError::InvalidUpdate {
                    reason: format!("'{path}' was not written: {error}"),
                })
            })
    }

    /// Decides whether this context may create `path`, bytes aside. The policy
    /// answers first, so a caller that may not write here never learns whether
    /// the folder exists.
    async fn authorize_unparsed_create(
        &self,
        auth: &AuthContext,
        filesystem: &FilesystemSource,
        path: &str,
        now: chrono::DateTime<Utc>,
    ) -> Result<(), ServiceError> {
        self.store
            .authorize_opaque_create(auth, path, now)
            .await
            .map_err(ServiceError::Write)?;
        self.ensure_image_name_readable(auth, path, None, now)
            .await?;
        let parent = parent_of(path);
        if parent != path
            && !filesystem
                .dir_exists(&parent)
                .await
                .map_err(ServiceError::FilesystemWrite)?
        {
            return Err(ServiceError::Write(WriteError::InvalidUpdate {
                reason: format!("folder '{parent}' does not exist"),
            }));
        }
        if filesystem
            .dir_exists(path)
            .await
            .map_err(ServiceError::FilesystemWrite)?
        {
            return Err(ServiceError::Write(WriteError::AlreadyExists {
                path: path.to_string(),
            }));
        }
        Ok(())
    }

    /// Refuses an image name that a file this context cannot read already shows.
    /// The new image would appear in that file, and this context could never
    /// read it back. The answer is the same whether or not an image exists at
    /// the path, so it does not reveal a hidden one.
    async fn ensure_image_name_readable(
        &self,
        auth: &AuthContext,
        path: &str,
        expected_revision: Option<&str>,
        now: chrono::DateTime<Utc>,
    ) -> Result<(), ServiceError> {
        if !is_image_path(path) || !self.store.asset_embedders_denied(auth, path).await {
            return Ok(());
        }
        if expected_revision.is_some() {
            return Err(ServiceError::NotFound);
        }
        self.store
            .authorize_opaque_create(auth, path, now)
            .await
            .map_err(ServiceError::Write)?;
        Err(ServiceError::Write(WriteError::PolicyDenied {
            operation: "create",
            path: path.to_string(),
            reason: "an image with this name would not be readable in this context; choose another file name"
                .to_string(),
        }))
    }

    /// Whether this context may read a file the bridge does not parse. An image
    /// passes the same checks as an image read, the derived embedder check
    /// included, so a write never reaches an image the context cannot see.
    async fn unparsed_file_readable(
        &self,
        auth: &AuthContext,
        path: &str,
        size_bytes: u64,
        created_at: Option<chrono::DateTime<Utc>>,
        updated_at: chrono::DateTime<Utc>,
    ) -> bool {
        if !is_image_path(path) {
            return self
                .store
                .opaque_file_readable(auth, path, created_at, updated_at)
                .await;
        }
        let config = self.store.image_settings().await;
        config.serves_path(path)
            && size_bytes <= config.max_source_bytes
            && self
                .asset_readable(auth, path, created_at, updated_at)
                .await
            && !self.store.asset_embedders_denied(auth, path).await
    }

    /// Reads the current bytes of a file the bridge does not parse, for a write.
    /// An unreadable file is answered as missing, so a write cannot probe paths
    /// the context may not read.
    async fn read_unparsed_file(
        &self,
        auth: &AuthContext,
        filesystem: &FilesystemSource,
        path: &str,
    ) -> Result<RawFilesystemFile, ServiceError> {
        let file = filesystem
            .read_raw(path)
            .await
            .map_err(|error| match error {
                FilesystemError::NotFound | FilesystemError::UnsupportedPath(_) => {
                    ServiceError::NotFound
                }
                other => ServiceError::FilesystemWrite(other),
            })?;
        if !self
            .unparsed_file_readable(
                auth,
                &file.path,
                file.size_bytes,
                file.created_at,
                file.updated_at,
            )
            .await
        {
            return Err(ServiceError::NotFound);
        }
        Ok(file)
    }

    /// Reads and authorizes the file a whole-content replace rewrites. The
    /// policy is decided on the path the read returned, never on the spelling
    /// the request used.
    async fn authorize_unparsed_replace(
        &self,
        auth: &AuthContext,
        filesystem: &FilesystemSource,
        requested: &str,
        expected_revision: &str,
        now: chrono::DateTime<Utc>,
    ) -> Result<RawFilesystemFile, ServiceError> {
        let current = self.read_unparsed_file(auth, filesystem, requested).await?;
        self.store
            .authorize_opaque_edit(
                auth,
                &current.path,
                current.created_at,
                current.updated_at,
                now,
            )
            .await
            .map_err(ServiceError::Write)?;
        if unparsed_file_revision(&current.path, &current.bytes) != expected_revision {
            return Err(ServiceError::Write(WriteError::RevisionMismatch));
        }
        Ok(current)
    }

    /// Issues one upload URL for an image this context may write now, so its
    /// bytes can be sent without passing through a model. Everything but the
    /// bytes is checked here, and everything is checked again when they arrive.
    /// `origin` is the scheme and host the caller reached the bridge through.
    pub async fn create_image_upload(
        &self,
        auth: &AuthContext,
        origin: &str,
        request: ImageUploadRequest,
    ) -> Result<ImageUploadResponse, ServiceError> {
        let path =
            crate::new_note::validate_file_path(&request.path).map_err(ServiceError::Write)?;
        let content_type = image_mime_type(&path).ok_or_else(|| {
            ServiceError::Write(WriteError::InvalidUpdate {
                reason: format!(
                    "'{path}' is not an image path ({}); svg is not an image type here",
                    crate::images::IMAGE_EXTENSIONS.join(", ")
                ),
            })
        })?;
        self.ensure_unparsed_target(&path).await?;
        let expected_revision = request
            .expected_revision
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let now = Utc::now();
        let filesystem = self.filesystem()?.clone();
        match expected_revision {
            Some(expected) => {
                self.authorize_unparsed_replace(auth, &filesystem, &path, expected, now)
                    .await?;
            }
            None => {
                self.authorize_unparsed_create(auth, &filesystem, &path, now)
                    .await?;
                if filesystem
                    .path_exists(&path)
                    .await
                    .map_err(ServiceError::FilesystemWrite)?
                {
                    return Err(ServiceError::Write(WriteError::PreconditionRequired));
                }
            }
        }
        let max_bytes = self.image_write_limit(&self.store.image_settings().await)?;
        let token = self.image_uploads.issue(ImageUpload::new(
            auth.clone(),
            path.clone(),
            content_type,
            max_bytes,
            expected_revision.map(str::to_string),
        ));
        Ok(ImageUploadResponse {
            path,
            upload_url: format!("{origin}/api/v1/image-uploads/{token}"),
            method: "PUT",
            content_type,
            max_bytes,
            expires_in_seconds: UPLOAD_TTL.as_secs(),
        })
    }

    /// Redeems an upload token before its body is read. `None` is an unknown,
    /// used or expired token.
    pub fn claim_image_upload(
        &self,
        token: &str,
        content_type: Option<&str>,
        content_length: Option<u64>,
    ) -> Option<Result<ImageUpload, ServiceError>> {
        self.image_uploads.claim(token, |upload| {
            if content_type != Some(upload.content_type) {
                return Err(ServiceError::BadRequest(format!(
                    "this upload takes Content-Type: {}",
                    upload.content_type
                )));
            }
            if content_length.is_some_and(|length| length > upload.max_bytes as u64) {
                return Err(ServiceError::Write(WriteError::BodyTooLarge {
                    reason: format!("this upload takes at most {} bytes", upload.max_bytes),
                }));
            }
            Ok(())
        })
    }

    /// Writes the bytes of a redeemed upload under the ordinary create or
    /// replace checks.
    pub async fn store_image_upload(
        &self,
        upload: ImageUpload,
        bytes: Vec<u8>,
    ) -> Result<UpdateNoteResponse, ServiceError> {
        if let Some(expected) = &upload.expected_revision {
            return self
                .replace_unparsed_file(&upload.auth, &upload.path, bytes, expected)
                .await;
        }
        let created = self
            .create_unparsed_file(&upload.auth, upload.path, bytes)
            .await?;
        Ok(UpdateNoteResponse {
            id: created.id,
            revision: created.revision,
            status: created.status,
            local_projection: created.local_projection,
            operation_id: created.operation_id,
        })
    }

    /// Replaces the whole content of one vault file the bridge does not parse.
    /// There is no patch, no tag and no metadata surface: those would each need a
    /// parser the bridge deliberately does not run on such a file.
    async fn edit_opaque_vault_file(
        &self,
        auth: &AuthContext,
        file_id: &NoteId,
        request: UpdateNoteRequest,
    ) -> Result<UpdateNoteResponse, ServiceError> {
        if request.content_patch.is_some() || request.tags.is_some() || request.metadata.is_some() {
            return Err(ServiceError::Write(WriteError::InvalidUpdate {
                reason: "a file the bridge does not parse (md, base, canvas) takes a whole-content replace only: drop content_patch, tags and metadata"
                    .to_string(),
            }));
        }
        let expected = request
            .expected_revision
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or(ServiceError::Write(WriteError::PreconditionRequired))?;
        let Some(content) = request.content.as_deref() else {
            return Err(ServiceError::Write(WriteError::InvalidUpdate {
                reason: "an edit of a file the bridge does not parse needs whole `content`"
                    .to_string(),
            }));
        };
        let bytes = request
            .content_encoding
            .decode_bytes(content)
            .map_err(|reason| ServiceError::Write(WriteError::InvalidUpdate { reason }))?;
        self.replace_unparsed_file(auth, file_id.as_str(), bytes, expected)
            .await
    }

    /// Replaces one file the bridge does not parse with exact bytes, bound to
    /// the revision the caller read.
    async fn replace_unparsed_file(
        &self,
        auth: &AuthContext,
        requested: &str,
        bytes: Vec<u8>,
        expected_revision: &str,
    ) -> Result<UpdateNoteResponse, ServiceError> {
        self.ensure_unparsed_target(requested).await?;
        let bytes = self.check_unparsed_body(requested, bytes).await?;
        let now = Utc::now();
        let deadline = self.write_deadline();
        let _vault_write_guard = self.write_guard(deadline).await?;
        let filesystem = self.filesystem()?.clone();
        let mut headless_guard = self.lock_headless_write(deadline).await?;
        let _projection_guard = filesystem.projection_lock.write().await;
        let current = self
            .authorize_unparsed_replace(auth, &filesystem, requested, expected_revision, now)
            .await?;
        let path = current.path.clone();
        filesystem
            .update_bytes(&path, &bytes, Some(&current.revision))
            .await
            .map_err(ServiceError::FilesystemWrite)?;
        self.notify_headless_write_locked(headless_guard.as_mut(), &path)
            .await;
        filesystem.finish_local_projection(&path, true);
        drop(headless_guard);
        Ok(UpdateNoteResponse {
            id: NoteId::new(path.clone()),
            revision: unparsed_file_revision(&path, &bytes),
            status: "updated",
            local_projection: "applied",
            operation_id: store_write_operation_id(
                &path,
                &hex::encode(Sha256::digest(&bytes)),
                now,
            ),
        })
    }

    /// Creates one empty folder. An empty folder lives only as a directory
    /// intent in the client, so this queues a directory reconcile and no file
    /// hint at all.
    pub async fn create_vault_folder(
        &self,
        auth: &AuthContext,
        request: CreateVaultFolderRequest,
    ) -> Result<VaultFolderResponse, ServiceError> {
        let path = validate_folder_target(&request.path).map_err(ServiceError::Write)?;
        let deadline = self.write_deadline();
        let _vault_write_guard = self.write_guard(deadline).await?;
        self.store
            .authorize_vault_folder_operation(auth, "folders:create", &path, None, Utc::now())
            .await
            .map_err(ServiceError::Write)?;
        let mut guard = self.lock_headless_write(deadline).await?;
        let filesystem = self.filesystem()?.clone();
        let _projection_guard = filesystem.projection_lock.write().await;
        let parent = parent_of(&path);
        if parent != path
            && !filesystem
                .dir_exists(&parent)
                .await
                .map_err(ServiceError::FilesystemWrite)?
        {
            return Err(ServiceError::Write(WriteError::InvalidUpdate {
                reason: format!("folder '{parent}' does not exist"),
            }));
        }
        if filesystem
            .dir_exists(&path)
            .await
            .map_err(ServiceError::FilesystemWrite)?
        {
            return Err(ServiceError::Write(WriteError::AlreadyExists { path }));
        }
        filesystem
            .create_dir(&path)
            .await
            .map_err(ServiceError::FilesystemWrite)?;
        self.notify_headless_batch(guard.as_mut(), &[], &[], true, &[])
            .await;
        drop(guard);
        Ok(VaultFolderResponse {
            path,
            status: "created",
            local_projection: "pending",
            files_moved: Vec::new(),
            files_moved_unreadable_count: 0,
            rewritten: Vec::new(),
            rewritten_unreadable_count: 0,
            operation_id: String::new(),
        })
    }

    /// Renames one folder, keeping its parent.
    pub async fn rename_vault_folder(
        &self,
        auth: &AuthContext,
        request: RenameVaultFolderRequest,
    ) -> Result<VaultFolderResponse, ServiceError> {
        let path = validate_folder_target(&request.path).map_err(ServiceError::Write)?;
        let name = validate_folder_target(&request.name).map_err(ServiceError::Write)?;
        if name.contains('/') {
            return Err(ServiceError::Write(WriteError::InvalidUpdate {
                reason: "a folder rename takes one folder name, not a path".to_string(),
            }));
        }
        let parent = parent_of(&path);
        let destination = if parent == path || parent.is_empty() {
            name
        } else {
            format!("{parent}/{name}")
        };
        self.relocate_vault_folder(auth, &path, &destination, "folders:rename", "renamed")
            .await
    }

    /// Moves one folder under another existing folder, or to the top level of
    /// the vault when `parent` is the vault root.
    pub async fn move_vault_folder(
        &self,
        auth: &AuthContext,
        request: MoveVaultFolderRequest,
    ) -> Result<VaultFolderResponse, ServiceError> {
        let path = validate_folder_target(&request.path).map_err(ServiceError::Write)?;
        let parent = validate_destination_folder(&request.parent).map_err(ServiceError::Write)?;
        let name = path.rsplit('/').next().unwrap_or(&path).to_string();
        let destination = path_in_folder(&parent, &name);
        if destination == path || destination.starts_with(&format!("{path}/")) {
            return Err(ServiceError::Write(WriteError::InvalidUpdate {
                reason: "a folder cannot be moved into itself".to_string(),
            }));
        }
        self.relocate_vault_folder(auth, &path, &destination, "folders:move", "moved")
            .await
    }

    /// Deletes one file, bound to the whole-file revision the caller read. The
    /// headless client captures the removal as an ordinary local deletion, so
    /// it reaches other devices as a vault delete and stays in history; links to
    /// the file are left as they are.
    pub async fn delete_vault_file(
        &self,
        auth: &AuthContext,
        request: DeleteVaultFileRequest,
    ) -> Result<VaultFileDeleteResponse, ServiceError> {
        let file_id = self.resolve_file_id(auth, &request.id).await?;
        let deadline = self.write_deadline();
        let write_lock = self.vault_file_repair_lock(file_id.as_str()).await;
        let _write_guard = tokio::time::timeout_at(deadline, write_lock.lock())
            .await
            .map_err(|_| ServiceError::Headless(HeadlessError::Busy))?;
        let _vault_write_guard = self.write_guard(deadline).await?;
        let filesystem = self.filesystem()?.clone();
        let delete = self
            .plan_vault_file_delete(
                auth,
                &filesystem,
                file_id.as_str(),
                request.expected_revision.as_deref(),
                Utc::now(),
            )
            .await?;
        let deleted = NoteId::new(delete.path.clone());
        let plan = RelocationPlan {
            deletes: vec![delete],
            ..RelocationPlan::default()
        };
        let applied = self.apply_relocation(plan, false, &[], deadline).await?;
        Ok(VaultFileDeleteResponse {
            id: deleted,
            status: "deleted",
            operation_id: applied.operation_id,
            local_projection: if applied.deletes_projected {
                "applied"
            } else {
                "pending"
            },
        })
    }

    /// Validates one file delete and binds it to the bytes the caller read: the
    /// file is readable, `delete` allows it, the path has history to recover it
    /// from, and its whole-file revision is the one the caller sent.
    ///
    /// The path is normalized first, so every check and the removal itself name
    /// the file the vault holds: a request spelling such as `A//B.md` must not
    /// answer a deny rule for `A/` while removing `A/B.md`.
    async fn plan_vault_file_delete(
        &self,
        auth: &AuthContext,
        filesystem: &FilesystemSource,
        path: &str,
        expected_revision: Option<&str>,
        now: chrono::DateTime<Utc>,
    ) -> Result<PlannedDelete, ServiceError> {
        let expected = expected_revision
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or(ServiceError::Write(WriteError::PreconditionRequired))?;
        let path = normalize_vault_path(path).ok_or_else(|| {
            ServiceError::Write(WriteError::InvalidUpdate {
                reason: format!("'{path}' is not a vault-relative file path"),
            })
        })?;
        if crate::filesystem::is_hard_excluded_path(&path) {
            return Err(ServiceError::Write(WriteError::InvalidUpdate {
                reason: format!("'{path}' is excluded from bridge reads and writes"),
            }));
        }
        let file = filesystem
            .read_raw(&path)
            .await
            .map_err(|error| match error {
                FilesystemError::NotFound | FilesystemError::UnsupportedPath(_) => {
                    ServiceError::NotFound
                }
                other => ServiceError::FilesystemWrite(other),
            })?;
        let opaque = is_opaque_path(&path);
        let content = if opaque {
            if !self
                .unparsed_file_readable(
                    auth,
                    &path,
                    file.size_bytes,
                    file.created_at,
                    file.updated_at,
                )
                .await
            {
                return Err(ServiceError::NotFound);
            }
            String::new()
        } else {
            String::from_utf8(file.bytes.clone()).map_err(|_| {
                ServiceError::Write(WriteError::InvalidUpdate {
                    reason: format!("'{path}' is not valid UTF-8 text"),
                })
            })?
        };
        self.store
            .authorize_vault_file_delete(
                auth,
                &path,
                &content,
                file.created_at,
                file.updated_at,
                now,
            )
            .await
            .map_err(|error| match error {
                WriteError::NotFound { .. } => ServiceError::NotFound,
                other => ServiceError::Write(other),
            })?;
        // Only after authorization: an unreadable path must not reveal whether
        // the root policy ignores it.
        if filesystem
            .is_path_ignored(&path)
            .map_err(ServiceError::FilesystemWrite)?
        {
            return Err(ServiceError::Write(WriteError::InvalidUpdate {
                reason: format!(
                    "'{path}' is excluded by the vault-root .gitignore, so it has no history a delete could be recovered from"
                ),
            }));
        }
        if unparsed_file_revision(&path, &file.bytes) != expected {
            return Err(ServiceError::Write(WriteError::RevisionMismatch));
        }
        Ok(PlannedDelete {
            path: file.path.clone(),
            expected_revision: file.revision.clone(),
            opaque,
        })
    }

    /// Removes one empty folder.
    pub async fn delete_vault_folder(
        &self,
        auth: &AuthContext,
        path: &str,
    ) -> Result<VaultFolderResponse, ServiceError> {
        let path = validate_folder_target(path).map_err(ServiceError::Write)?;
        let deadline = self.write_deadline();
        let _vault_write_guard = self.write_guard(deadline).await?;
        self.store
            .authorize_vault_folder_operation(auth, "folders:delete", &path, None, Utc::now())
            .await
            .map_err(ServiceError::Write)?;
        let mut guard = self.lock_headless_write(deadline).await?;
        let filesystem = self.filesystem()?.clone();
        let _projection_guard = filesystem.projection_lock.write().await;
        if !filesystem
            .dir_exists(&path)
            .await
            .map_err(ServiceError::FilesystemWrite)?
        {
            return Err(ServiceError::Write(WriteError::NotFound { path }));
        }
        let entries = filesystem
            .list_all_files_under(&path, true)
            .await
            .map_err(ServiceError::FilesystemWrite)?;
        let subdirectories = filesystem
            .list_dirs_under(&path)
            .await
            .map_err(ServiceError::FilesystemWrite)?;
        if !entries.is_empty() || !subdirectories.is_empty() {
            return Err(ServiceError::Write(WriteError::InvalidUpdate {
                reason: format!("folder '{path}' is not empty"),
            }));
        }
        filesystem
            .remove_empty_dir(&path)
            .await
            .map_err(ServiceError::FilesystemWrite)?;
        self.notify_headless_batch(guard.as_mut(), &[], &[], true, &[])
            .await;
        drop(guard);
        Ok(VaultFolderResponse {
            path,
            status: "deleted",
            local_projection: "pending",
            files_moved: Vec::new(),
            files_moved_unreadable_count: 0,
            rewritten: Vec::new(),
            rewritten_unreadable_count: 0,
            operation_id: String::new(),
        })
    }

    async fn relocate_vault_folder(
        &self,
        auth: &AuthContext,
        path: &str,
        destination: &str,
        operation: &'static str,
        status: &'static str,
    ) -> Result<VaultFolderResponse, ServiceError> {
        let deadline = self.write_deadline();
        let _vault_write_guard = self.write_guard(deadline).await?;
        self.store
            .authorize_vault_folder_operation(auth, operation, path, Some(destination), Utc::now())
            .await
            .map_err(ServiceError::Write)?;
        let filesystem = self.filesystem()?.clone();
        if !filesystem
            .dir_exists(path)
            .await
            .map_err(ServiceError::FilesystemWrite)?
        {
            return Err(ServiceError::Write(WriteError::NotFound {
                path: path.to_string(),
            }));
        }
        if filesystem
            .dir_exists(destination)
            .await
            .map_err(ServiceError::FilesystemWrite)?
        {
            return Err(ServiceError::Write(WriteError::AlreadyExists {
                path: destination.to_string(),
            }));
        }
        let destination_parent = parent_of(destination);
        if destination_parent != destination
            && !filesystem
                .dir_exists(&destination_parent)
                .await
                .map_err(ServiceError::FilesystemWrite)?
        {
            return Err(ServiceError::Write(WriteError::InvalidUpdate {
                reason: format!("folder '{destination_parent}' does not exist"),
            }));
        }

        let renames = self
            .folder_file_renames(auth, &filesystem, path, destination, operation)
            .await?;
        let directories = filesystem
            .list_dirs_under(path)
            .await
            .map_err(ServiceError::FilesystemWrite)?;
        let mut plan = crate::relocation::plan_relocation(
            &self.store,
            auth,
            &filesystem,
            renames,
            &std::collections::BTreeMap::new(),
            &std::collections::BTreeSet::new(),
        )
        .await
        .map_err(ServiceError::Write)?;
        // The destination folder itself, then every folder inside it.
        plan.directory_creates.push(destination.to_string());
        for directory in &directories {
            plan.directory_creates
                .push(format!("{destination}{}", &directory[path.len()..]));
            plan.directory_removes.push(directory.clone());
        }
        plan.directory_removes.push(path.to_string());
        plan.directory_creates.sort();
        plan.directory_creates.dedup();
        plan.directory_removes = deepest_first(plan.directory_removes);
        let moved = plan.creates.len() + plan.image_moves.len();
        let applied = self.apply_relocation(plan, true, &[], deadline).await?;
        let files_moved_unreadable_count = moved.saturating_sub(applied.moved_readable.len());
        Ok(VaultFolderResponse {
            path: destination.to_string(),
            status,
            local_projection: "pending",
            files_moved: applied.moved_readable,
            files_moved_unreadable_count,
            rewritten: applied.rewritten,
            rewritten_unreadable_count: applied.rewritten_unreadable,
            operation_id: applied.operation_id,
        })
    }

    /// Moves one file into an existing folder or the vault root, keeping its
    /// name.
    pub async fn move_vault_file(
        &self,
        auth: &AuthContext,
        request: MoveVaultFileRequest,
    ) -> Result<VaultFileRelocationResponse, ServiceError> {
        let file_id = self.resolve_file_id(auth, &request.id).await?;
        let file_id = &file_id;
        let folder =
            validate_destination_folder(&request.to_folder).map_err(ServiceError::Write)?;
        let name = file_id
            .as_str()
            .rsplit('/')
            .next()
            .unwrap_or(file_id.as_str())
            .to_string();
        let destination = path_in_folder(&folder, &name);
        self.relocate_vault_file(
            auth,
            file_id,
            destination,
            Some(folder),
            request.expected_revision.as_deref(),
            "moved",
        )
        .await
    }

    /// Renames one file, keeping its folder.
    pub async fn rename_vault_file(
        &self,
        auth: &AuthContext,
        request: RenameVaultFileRequest,
    ) -> Result<VaultFileRelocationResponse, ServiceError> {
        let file_id = self.resolve_file_id(auth, &request.id).await?;
        let file_id = &file_id;
        let name = crate::new_note::resolve_rename_name(&request.name, file_id.as_str())
            .map_err(ServiceError::Write)?;
        let parent = parent_of(file_id.as_str());
        let destination = if parent == file_id.as_str() || parent.is_empty() {
            name
        } else {
            format!("{parent}/{name}")
        };
        self.relocate_vault_file(
            auth,
            file_id,
            destination,
            None,
            request.expected_revision.as_deref(),
            "renamed",
        )
        .await
    }

    /// Reads the file a move or rename relocates: a parsed file, or an image,
    /// which moves as it is and whose policy is decided on its path alone.
    async fn relocation_source(
        &self,
        auth: &AuthContext,
        file_id: &NoteId,
    ) -> Result<SourceFileSnapshot, ServiceError> {
        let path = file_id.as_str();
        if !is_opaque_path(path) {
            return Ok(SourceFileSnapshot::take(
                self.ensure_vault_file_available(auth, file_id).await?,
            ));
        }
        if !is_image_path(path) {
            return Err(ServiceError::Write(WriteError::InvalidUpdate {
                reason: format!(
                    "'{path}' is not a note, Base, canvas or image; the bridge moves and renames no other file"
                ),
            }));
        }
        let file = self
            .read_unparsed_file(auth, self.filesystem()?, path)
            .await?;
        Ok(SourceFileSnapshot {
            revision: unparsed_file_revision(&file.path, &file.bytes),
            path: file.path,
            content: String::new(),
            file_type: NewNoteFileType::Other,
            created_at: file.created_at,
            updated_at: file.updated_at,
        })
    }

    /// Refuses to relocate an image to a path it could not be read back from.
    async fn ensure_image_destination_readable(
        &self,
        auth: &AuthContext,
        source: &str,
        destination: &str,
        operation: &'static str,
    ) -> Result<(), ServiceError> {
        if is_image_path(source) && self.store.asset_embedders_denied(auth, destination).await {
            return Err(ServiceError::Write(WriteError::PolicyDenied {
                operation,
                path: destination.to_string(),
                reason: "the image would not be readable there in this context; choose another name or folder"
                    .to_string(),
            }));
        }
        Ok(())
    }

    /// Every file a folder relocation moves with the folder, old path to new
    /// path. One this context cannot read, before or after the move, refuses the
    /// operation without being named, and so does a file type the bridge does
    /// not move.
    async fn folder_file_renames(
        &self,
        auth: &AuthContext,
        filesystem: &FilesystemSource,
        path: &str,
        destination: &str,
        operation: &'static str,
    ) -> Result<RenameMap, ServiceError> {
        let files = filesystem
            .list_all_files_under(path, true)
            .await
            .map_err(ServiceError::FilesystemWrite)?;
        if files
            .iter()
            .any(|file| is_opaque_path(file) && !is_image_path(file))
        {
            return Err(ServiceError::Write(WriteError::InvalidUpdate {
                reason: format!("folder '{path}' contains files the bridge does not support"),
            }));
        }
        let mut renames = RenameMap::new();
        for file in files {
            let moved = format!("{destination}{}", &file[path.len()..]);
            let readable = if is_image_path(&file) {
                let (size_bytes, created_at, updated_at) =
                    filesystem
                        .asset_metadata(&file)
                        .await
                        .map_err(ServiceError::FilesystemWrite)?;
                self.unparsed_file_readable(auth, &file, size_bytes, created_at, updated_at)
                    .await
                    && !self.store.asset_embedders_denied(auth, &moved).await
            } else {
                let entry = filesystem
                    .read(&file)
                    .await
                    .map_err(ServiceError::FilesystemWrite)?;
                self.store.source_file_readable(auth, &entry).await
            };
            if !readable {
                return Err(ServiceError::Write(WriteError::PolicyDenied {
                    operation,
                    path: path.to_string(),
                    reason: "the folder contains a file this context cannot read".to_string(),
                }));
            }
            renames.insert(file, moved);
        }
        Ok(renames)
    }

    async fn relocate_vault_file(
        &self,
        auth: &AuthContext,
        file_id: &NoteId,
        destination: String,
        destination_folder: Option<String>,
        expected_revision: Option<&str>,
        status: &'static str,
    ) -> Result<VaultFileRelocationResponse, ServiceError> {
        let deadline = self.write_deadline();
        let write_lock = self.vault_file_repair_lock(file_id.as_str()).await;
        let _write_guard = tokio::time::timeout_at(deadline, write_lock.lock())
            .await
            .map_err(|_| ServiceError::Headless(HeadlessError::Busy))?;
        let _vault_write_guard = self.write_guard(deadline).await?;
        let file = self.relocation_source(auth, file_id).await?;
        if let Some(expected) = expected_revision
            && expected != file.revision
        {
            return Err(ServiceError::Write(WriteError::RevisionMismatch));
        }
        let now = Utc::now();
        match destination_folder.as_deref() {
            Some(folder) => self
                .store
                .authorize_vault_file_move(
                    auth,
                    &file.path,
                    &file.content,
                    file.created_at,
                    file.updated_at,
                    folder,
                    now,
                )
                .await
                .map_err(ServiceError::Write)?,
            None => self
                .store
                .authorize_vault_file_rename(
                    auth,
                    &file.path,
                    &file.content,
                    file.created_at,
                    file.updated_at,
                    &destination,
                    now,
                )
                .await
                .map_err(ServiceError::Write)?,
        }
        self.ensure_image_destination_readable(
            auth,
            &file.path,
            &destination,
            if destination_folder.is_some() {
                "move"
            } else {
                "rename"
            },
        )
        .await?;
        let filesystem = self.filesystem()?.clone();
        // After authorization: a caller that may not move into a folder learns
        // that from the policy, never from whether the folder exists. The vault
        // root always exists.
        if let Some(folder) = destination_folder.as_deref()
            && !folder.is_empty()
            && !filesystem
                .dir_exists(folder)
                .await
                .map_err(ServiceError::FilesystemWrite)?
        {
            return Err(ServiceError::Write(WriteError::InvalidUpdate {
                reason: format!("folder '{folder}' does not exist"),
            }));
        }
        if filesystem
            .path_exists(&destination)
            .await
            .map_err(ServiceError::FilesystemWrite)?
            || filesystem
                .dir_exists(&destination)
                .await
                .map_err(ServiceError::FilesystemWrite)?
        {
            return Err(ServiceError::Write(WriteError::AlreadyExists {
                path: destination,
            }));
        }
        let renames = RenameMap::from([(file.path.clone(), destination.clone())]);
        let plan = crate::relocation::plan_relocation(
            &self.store,
            auth,
            &filesystem,
            renames,
            &std::collections::BTreeMap::new(),
            &std::collections::BTreeSet::new(),
        )
        .await
        .map_err(ServiceError::Write)?;
        let applied = self.apply_relocation(plan, false, &[], deadline).await?;
        let revision = applied
            .revisions
            .get(&destination)
            .cloned()
            .unwrap_or_else(|| file.revision.clone());
        Ok(VaultFileRelocationResponse {
            id: NoteId::new(destination),
            revision,
            status,
            operation_id: applied.operation_id,
            local_projection: "pending",
            rewritten: applied.rewritten,
            rewritten_unreadable_count: applied.rewritten_unreadable,
        })
    }

    /// Adds and removes tags on one readable file without touching its content.
    pub async fn update_vault_file_tags(
        &self,
        auth: &AuthContext,
        request: crate::new_note::UpdateVaultFileTagsRequest,
    ) -> Result<UpdateVaultFileTagsResponse, ServiceError> {
        if request.add.is_empty() && request.remove.is_empty() {
            return Err(ServiceError::Write(WriteError::InvalidUpdate {
                reason: "a tag update needs at least one tag to add or remove".to_string(),
            }));
        }
        let deadline = self.write_deadline();
        let file_id = self.resolve_file_id(auth, &request.id).await?;
        refuse_image_tags(file_id.as_str())?;
        let write_lock = self.vault_file_repair_lock(file_id.as_str()).await;
        let _write_guard = tokio::time::timeout_at(deadline, write_lock.lock())
            .await
            .map_err(|_| ServiceError::Headless(HeadlessError::Busy))?;
        let _vault_write_guard = self.write_guard(deadline).await?;
        let file =
            SourceFileSnapshot::take(self.ensure_vault_file_available(auth, &file_id).await?);
        let write = self
            .store
            .prepare_tag_update(
                auth,
                &file.path,
                &file.content,
                file.file_type,
                file.created_at,
                file.updated_at,
                &request,
                Utc::now(),
            )
            .await
            .map_err(ServiceError::Write)?;
        let operation_id = write.operation_id.clone();
        let response_revision = whole_file_revision(&write.content);
        let tags = match file.file_type {
            crate::new_note::NewNoteFileType::Canvas => {
                crate::canvas::canvas_policy_metadata(&write.content).tags
            }
            _ => crate::markdown::extract_frontmatter_tags(
                &crate::markdown::parse_frontmatter(&write.content).0,
            ),
        };
        let filesystem = self.filesystem()?.clone();
        let mut headless_guard = self.lock_headless_write(deadline).await?;
        let _projection_guard = filesystem.projection_lock.write().await;
        self.ensure_projected_write_within_limit(&filesystem, &write.path, write.content.len())
            .await?;
        // The filesystem CAS token is the file's current source revision, while
        // the caller's precondition was checked against the whole-file revision.
        let current = filesystem
            .read(&write.path)
            .await
            .map_err(ServiceError::FilesystemWrite)?;
        let revision = filesystem
            .update(&write.path, &write.content, Some(&current.revision))
            .await
            .map_err(ServiceError::FilesystemWrite)?;
        self.notify_headless_write_locked(headless_guard.as_mut(), &write.path)
            .await;
        let projection = self.finalize_prepared_write(write, &revision).await?;
        drop(headless_guard);
        Ok(UpdateVaultFileTagsResponse {
            id: file_id,
            revision: response_revision,
            tags,
            status: projection.response_status("updated"),
            operation_id,
            local_projection: projection.state(),
        })
    }

    /// Applies many non-content changes as one authorized, all-or-nothing batch.
    pub async fn apply_vault_changes(
        &self,
        auth: &AuthContext,
        request: crate::batch_api::ApplyVaultChangesRequest,
    ) -> Result<crate::batch_api::ApplyVaultChangesResponse, ServiceError> {
        use crate::batch_api::{
            ApplyVaultChangesResponse, CommitTrailerView, VaultChangeFailure, VaultChangeSummary,
            check_batch_size, commit_trailers_for, ordered_items,
        };

        let max_items = self.store.max_batch_items().await;
        check_batch_size(request.items.len(), max_items).map_err(ServiceError::Write)?;
        let batch_id = new_batch_id();
        let trailers = commit_trailers_for(&batch_id);
        let deadline = self.write_deadline();
        let _vault_write_guard = self.write_guard(deadline).await?;
        let filesystem = self.filesystem()?.clone();

        let mut renames: crate::links::RenameMap = crate::links::RenameMap::new();
        let mut overrides: std::collections::BTreeMap<String, String> =
            std::collections::BTreeMap::new();
        let mut direct_writes: Vec<crate::relocation::PlannedDirectWrite> = Vec::new();
        let mut deletes: Vec<PlannedDelete> = Vec::new();
        let mut directory_creates: Vec<String> = Vec::new();
        let mut directory_removes: Vec<String> = Vec::new();
        let mut summary = VaultChangeSummary::default();
        let mut items_applied = 0usize;
        let now = Utc::now();

        // Every item is validated before anything is applied, and every failing
        // item is reported: one round trip tells the caller everything to fix.
        // Nothing is written unless every item passes.
        let mut failures: Vec<VaultChangeFailure> = Vec::new();
        for (index, item) in ordered_items(&request.items) {
            let mut item_renames = renames.clone();
            let mut item_overrides = overrides.clone();
            let mut item_direct_writes = direct_writes.clone();
            let mut item_deletes = deletes.clone();
            let mut item_directory_creates = directory_creates.clone();
            let mut item_directory_removes = directory_removes.clone();
            let mut item_summary = summary.clone();
            let result = self
                .plan_vault_change_item(
                    auth,
                    item,
                    &filesystem,
                    &mut item_renames,
                    &mut item_overrides,
                    &mut item_direct_writes,
                    &mut item_deletes,
                    &mut item_directory_creates,
                    &mut item_directory_removes,
                    &mut item_summary,
                    now,
                )
                .await;
            match result {
                Ok(()) => {
                    renames = item_renames;
                    overrides = item_overrides;
                    direct_writes = item_direct_writes;
                    deletes = item_deletes;
                    directory_creates = item_directory_creates;
                    directory_removes = item_directory_removes;
                    summary = item_summary;
                    items_applied += 1;
                }
                Err(error) => {
                    // A stale or missing revision keeps its own status: the caller
                    // must re-read the file, not fix the batch.
                    if matches!(
                        error,
                        ServiceError::Write(
                            WriteError::RevisionMismatch | WriteError::PreconditionRequired
                        )
                    ) {
                        return Err(error);
                    }
                    let reason = match &error {
                        ServiceError::Write(error) => error.to_string(),
                        other => other.to_string(),
                    };
                    failures.push(VaultChangeFailure::new(index, item, reason));
                }
            }
        }
        if !failures.is_empty() {
            return Err(ServiceError::Write(crate::batch_api::batch_failed(
                failures, false,
            )));
        }

        let deleted = deletes
            .iter()
            .map(|delete| delete.path.clone())
            .collect::<std::collections::BTreeSet<_>>();
        let mut plan = crate::relocation::plan_relocation(
            &self.store,
            auth,
            &filesystem,
            renames,
            &overrides,
            &deleted,
        )
        .await
        .map_err(ServiceError::Write)?;
        plan.directory_creates.extend(directory_creates);
        plan.directory_creates.sort();
        plan.directory_creates.dedup();
        plan.direct_writes.extend(direct_writes);
        plan.deletes = deletes;
        plan.directory_removes.extend(directory_removes);
        plan.directory_removes = deepest_first(plan.directory_removes);
        summary.readable_files = plan.rewritten.clone();
        summary.rewritten_unreadable_count = plan.rewritten_unreadable;
        let commit_trailers = trailers
            .iter()
            .map(|trailer| CommitTrailerView {
                key: trailer.key.clone(),
                value: trailer.value.clone(),
            })
            .collect::<Vec<_>>();

        let files_moved = plan.moved_paths();
        if request.dry_run {
            // A dry run validates everything a real run would, the one-commit
            // bound included.
            one_message_hint(&plan, true, &trailers)?;
            return Ok(ApplyVaultChangesResponse {
                batch_id,
                dry_run: true,
                status: "validated",
                items_applied,
                summary,
                rewritten: plan.rewritten,
                rewritten_unreadable_count: plan.rewritten_unreadable,
                files_moved,
                commit_trailers,
                local_projection: "applied",
                operation_id: String::new(),
            });
        }

        let applied = self
            .apply_relocation(plan, true, &trailers, deadline)
            .await?;
        Ok(ApplyVaultChangesResponse {
            batch_id,
            dry_run: false,
            status: "applied",
            items_applied,
            summary,
            rewritten: applied.rewritten,
            rewritten_unreadable_count: applied.rewritten_unreadable,
            files_moved: applied.moved_readable,
            commit_trailers,
            local_projection: "pending",
            operation_id: applied.operation_id,
        })
    }

    /// Validates one batch item and records its effect in the batch plan.
    #[allow(clippy::too_many_arguments)]
    async fn plan_vault_change_item(
        &self,
        auth: &AuthContext,
        item: &crate::batch_api::VaultChangeItem,
        filesystem: &Arc<FilesystemSource>,
        renames: &mut crate::links::RenameMap,
        overrides: &mut std::collections::BTreeMap<String, String>,
        direct_writes: &mut Vec<crate::relocation::PlannedDirectWrite>,
        deletes: &mut Vec<PlannedDelete>,
        directory_creates: &mut Vec<String>,
        directory_removes: &mut Vec<String>,
        summary: &mut crate::batch_api::VaultChangeSummary,
        now: chrono::DateTime<Utc>,
    ) -> Result<(), ServiceError> {
        use crate::batch_api::VaultChangeItem;
        match item {
            VaultChangeItem::CreateFolder { path } => {
                let path = validate_folder_target(path).map_err(ServiceError::Write)?;
                self.store
                    .authorize_vault_folder_operation(auth, "folders:create", &path, None, now)
                    .await
                    .map_err(ServiceError::Write)?;
                let parent = parent_of(&path);
                let parent_ready = parent == path
                    || directory_creates.iter().any(|created| *created == parent)
                    || filesystem
                        .dir_exists(&parent)
                        .await
                        .map_err(ServiceError::FilesystemWrite)?;
                if !parent_ready {
                    return Err(ServiceError::Write(WriteError::InvalidUpdate {
                        reason: format!("folder '{parent}' does not exist"),
                    }));
                }
                if filesystem
                    .dir_exists(&path)
                    .await
                    .map_err(ServiceError::FilesystemWrite)?
                    || directory_creates.iter().any(|created| *created == path)
                {
                    return Err(ServiceError::Write(WriteError::AlreadyExists { path }));
                }
                directory_creates.push(path);
                Ok(())
            }
            VaultChangeItem::WriteFile {
                path,
                content,
                content_encoding,
                expected_revision,
            } => {
                let path =
                    crate::new_note::validate_file_path(path).map_err(ServiceError::Write)?;
                // Notes, Bases and canvases have managed frontmatter, protected
                // tags and a managed `updated` timestamp, so they keep the tools
                // that preserve them.
                if !is_opaque_path(&path) {
                    return Err(ServiceError::Write(WriteError::InvalidUpdate {
                        reason: format!(
                            "'{path}' is a note, Base or canvas; use create_vault_file or edit_vault_file, which keep managed frontmatter, protected tags and the updated timestamp"
                        ),
                    }));
                }
                self.ensure_unparsed_target(&path).await?;
                let bytes = content_encoding
                    .decode_bytes(content)
                    .map_err(|reason| ServiceError::Write(WriteError::InvalidUpdate { reason }))?;
                let bytes = self.check_unparsed_body(&path, bytes).await?;
                self.ensure_image_name_readable(auth, &path, expected_revision.as_deref(), now)
                    .await?;
                let parent = parent_of(&path);
                if parent != path
                    && !directory_creates.contains(&parent)
                    && !filesystem
                        .dir_exists(&parent)
                        .await
                        .map_err(ServiceError::FilesystemWrite)?
                {
                    return Err(ServiceError::Write(WriteError::InvalidUpdate {
                        reason: format!("folder '{parent}' does not exist"),
                    }));
                }
                if filesystem
                    .dir_exists(&path)
                    .await
                    .map_err(ServiceError::FilesystemWrite)?
                {
                    return Err(ServiceError::Write(WriteError::AlreadyExists { path }));
                }
                let existing = match filesystem.read_raw(&path).await {
                    Ok(file) => Some(file),
                    Err(FilesystemError::NotFound | FilesystemError::UnsupportedPath(_)) => None,
                    Err(error) => return Err(ServiceError::FilesystemWrite(error)),
                };
                let write = match existing {
                    Some(file) => {
                        // An unreadable file is not editable, and it is answered
                        // as missing so a write cannot probe paths the context
                        // may not read.
                        if !self
                            .unparsed_file_readable(
                                auth,
                                &path,
                                file.size_bytes,
                                file.created_at,
                                file.updated_at,
                            )
                            .await
                        {
                            return Err(ServiceError::NotFound);
                        }
                        self.store
                            .authorize_opaque_edit(
                                auth,
                                &path,
                                file.created_at,
                                file.updated_at,
                                now,
                            )
                            .await
                            .map_err(ServiceError::Write)?;
                        // Replacing an existing file is the same compare-and-swap
                        // as every other existing-file mutation, so it needs the
                        // revision the caller read. A create needs none.
                        let expected = expected_revision
                            .as_deref()
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                            .ok_or(ServiceError::Write(WriteError::PreconditionRequired))?;
                        if unparsed_file_revision(&path, &file.bytes) != expected {
                            return Err(ServiceError::Write(WriteError::RevisionMismatch));
                        }
                        if file.bytes == bytes {
                            // Identical bytes are not a change: nothing is
                            // written and the batch can stay a no-op.
                            return Ok(());
                        }
                        crate::relocation::PlannedDirectWrite {
                            path: path.clone(),
                            content: bytes,
                            expected_revision: Some(file.revision),
                            created: false,
                            created_at: file.created_at,
                            updated_at: now,
                        }
                    }
                    None => {
                        if expected_revision.is_some() {
                            // The caller believed the file was there, and it is
                            // not: that is the ordinary stale precondition.
                            return Err(ServiceError::Write(WriteError::RevisionMismatch));
                        }
                        self.store
                            .authorize_opaque_create(auth, &path, now)
                            .await
                            .map_err(ServiceError::Write)?;
                        crate::relocation::PlannedDirectWrite {
                            path: path.clone(),
                            content: bytes,
                            expected_revision: None,
                            created: true,
                            created_at: Some(now),
                            updated_at: now,
                        }
                    }
                };
                direct_writes.push(write);
                summary.written_files.push(path);
                Ok(())
            }
            VaultChangeItem::MoveFile {
                id,
                to_folder,
                expected_revision,
            } => {
                let folder = validate_destination_folder(to_folder).map_err(ServiceError::Write)?;
                if !folder.is_empty()
                    && !directory_creates.iter().any(|created| *created == folder)
                    && !filesystem
                        .dir_exists(&folder)
                        .await
                        .map_err(ServiceError::FilesystemWrite)?
                {
                    return Err(ServiceError::Write(WriteError::InvalidUpdate {
                        reason: format!("folder '{folder}' does not exist"),
                    }));
                }
                let source = self.resolve_batch_item_source(auth, renames, id).await?;
                let name = source.rsplit('/').next().unwrap_or(&source).to_string();
                let destination = path_in_folder(&folder, &name);
                self.plan_batch_file_relocation(
                    auth,
                    filesystem,
                    renames,
                    direct_writes,
                    &source,
                    destination,
                    Some(&folder),
                    expected_revision.as_deref(),
                    now,
                )
                .await?;
                *summary.destination_folders.entry(folder).or_insert(0) += 1;
                Ok(())
            }
            VaultChangeItem::RenameFile {
                id,
                name,
                expected_revision,
            } => {
                let source = self.resolve_batch_item_source(auth, renames, id).await?;
                let name = crate::new_note::resolve_rename_name(name, &source)
                    .map_err(ServiceError::Write)?;
                let parent = parent_of(&source);
                let destination = if parent == source || parent.is_empty() {
                    name
                } else {
                    format!("{parent}/{name}")
                };
                self.plan_batch_file_relocation(
                    auth,
                    filesystem,
                    renames,
                    direct_writes,
                    &source,
                    destination,
                    None,
                    expected_revision.as_deref(),
                    now,
                )
                .await
            }
            VaultChangeItem::RenameFolder { path, name } => {
                let path = validate_folder_target(path).map_err(ServiceError::Write)?;
                let name = validate_folder_target(name).map_err(ServiceError::Write)?;
                if name.contains('/') {
                    return Err(ServiceError::Write(WriteError::InvalidUpdate {
                        reason: "a folder rename takes one folder name, not a path".to_string(),
                    }));
                }
                let parent = parent_of(&path);
                let destination = if parent == path || parent.is_empty() {
                    name
                } else {
                    format!("{parent}/{name}")
                };
                self.plan_batch_folder_relocation(
                    auth,
                    filesystem,
                    renames,
                    &path,
                    &destination,
                    "folders:rename",
                    directory_creates,
                    directory_removes,
                    now,
                )
                .await
            }
            VaultChangeItem::MoveFolder { path, parent } => {
                let path = validate_folder_target(path).map_err(ServiceError::Write)?;
                let parent = validate_destination_folder(parent).map_err(ServiceError::Write)?;
                let name = path.rsplit('/').next().unwrap_or(&path).to_string();
                let destination = path_in_folder(&parent, &name);
                if destination == path || destination.starts_with(&format!("{path}/")) {
                    return Err(ServiceError::Write(WriteError::InvalidUpdate {
                        reason: "a folder cannot be moved into itself".to_string(),
                    }));
                }
                self.plan_batch_folder_relocation(
                    auth,
                    filesystem,
                    renames,
                    &path,
                    &destination,
                    "folders:move",
                    directory_creates,
                    directory_removes,
                    now,
                )
                .await
            }
            VaultChangeItem::UpdateTags {
                id,
                add,
                remove,
                expected_revision,
            } => {
                if add.is_empty() && remove.is_empty() {
                    return Err(ServiceError::Write(WriteError::InvalidUpdate {
                        reason: "a tag item needs at least one tag to add or remove".to_string(),
                    }));
                }
                let source = self.resolve_batch_item_source(auth, renames, id).await?;
                refuse_image_tags(&source)?;
                let file = filesystem
                    .read(&source)
                    .await
                    .map_err(ServiceError::FilesystemWrite)?;
                if let Some(expected) = expected_revision.as_deref()
                    && expected != whole_file_revision(&file.content)
                {
                    return Err(ServiceError::Write(WriteError::RevisionMismatch));
                }
                // The override is keyed by the path the read returned, which is
                // the path the relocation plan iterates: the request spelling
                // would authorize one file and rewrite nothing.
                let path = file.path.clone();
                let base = overrides
                    .get(&path)
                    .cloned()
                    .unwrap_or_else(|| file.content.clone());
                let updated = self
                    .store
                    .apply_tag_change(
                        auth,
                        &path,
                        &base,
                        crate::store::file_type_from_path(&path),
                        file.created_at,
                        file.updated_at,
                        add,
                        remove,
                        now,
                    )
                    .await
                    .map_err(ServiceError::Write)?;
                overrides.insert(path, updated);
                for tag in add {
                    *summary
                        .added_tags
                        .entry(crate::authorization::normalize_tag(tag))
                        .or_insert(0) += 1;
                }
                Ok(())
            }
            VaultChangeItem::DeleteFile {
                id,
                expected_revision,
            } => {
                // A file is deleted as it stands before the batch, and nothing
                // else in the batch may touch it: there is no order in which a
                // delete and a move, write or tag change of one file both apply.
                let resolved = self.resolve_file_id(auth, id).await?;
                let path = resolved.as_str();
                if renames.contains_key(path)
                    || renames.values().any(|destination| destination == path)
                    || overrides.contains_key(path)
                    || direct_writes.iter().any(|write| write.path == path)
                    || deletes.iter().any(|delete| delete.path == path)
                {
                    return Err(ServiceError::Write(WriteError::InvalidUpdate {
                        reason: format!(
                            "'{path}' is also deleted, moved, renamed, written or retagged by another item of this batch"
                        ),
                    }));
                }
                let delete = self
                    .plan_vault_file_delete(
                        auth,
                        filesystem,
                        path,
                        expected_revision.as_deref(),
                        now,
                    )
                    .await?;
                summary.deleted_files.push(delete.path.clone());
                deletes.push(delete);
                Ok(())
            }
            VaultChangeItem::DeleteFolder { path } => {
                let path = validate_folder_target(path).map_err(ServiceError::Write)?;
                self.store
                    .authorize_vault_folder_operation(auth, "folders:delete", &path, None, now)
                    .await
                    .map_err(ServiceError::Write)?;
                if !filesystem
                    .dir_exists(&path)
                    .await
                    .map_err(ServiceError::FilesystemWrite)?
                {
                    return Err(ServiceError::Write(WriteError::NotFound { path }));
                }
                if directory_removes.contains(&path) {
                    return Err(ServiceError::Write(WriteError::InvalidUpdate {
                        reason: format!(
                            "folder '{path}' is also deleted, moved or renamed by another item of this batch"
                        ),
                    }));
                }
                let entries = filesystem
                    .list_all_files_under(&path, true)
                    .await
                    .map_err(ServiceError::FilesystemWrite)?;
                let subdirectories = filesystem
                    .list_dirs_under(&path)
                    .await
                    .map_err(ServiceError::FilesystemWrite)?;
                // Folder deletes are planned last, so the folder only has to be
                // empty once the rest of the batch has moved or deleted what it
                // holds, and nothing in the batch may put anything there.
                let deleted = deletes
                    .iter()
                    .map(|delete| delete.path.as_str())
                    .collect::<std::collections::HashSet<_>>();
                let files_stay = entries
                    .iter()
                    .any(|file| !renames.contains_key(file) && !deleted.contains(file.as_str()));
                let folders_stay = subdirectories
                    .iter()
                    .any(|folder| !directory_removes.contains(folder));
                let content_arrives = renames
                    .values()
                    .any(|destination| is_inside(destination, &path))
                    || direct_writes
                        .iter()
                        .any(|write| is_inside(&write.path, &path))
                    || directory_creates
                        .iter()
                        .any(|folder| is_inside(folder, &path));
                if files_stay || folders_stay || content_arrives {
                    return Err(ServiceError::Write(WriteError::InvalidUpdate {
                        reason: format!("folder '{path}' is not empty"),
                    }));
                }
                directory_removes.push(path);
                Ok(())
            }
        }
    }

    /// Resolves one batch item's `id` to the path the vault holds right now,
    /// then composes it with the renames earlier items in this batch requested.
    ///
    /// An item may name its file by path, by bare uid or by an
    /// `obsidian://obts` reference, exactly like a single-item tool. Planning
    /// never applies anything before the whole batch is validated, so a uid
    /// still resolves to the file's pre-batch path, which is the path the
    /// rename map expects as a source.
    async fn resolve_batch_item_source(
        &self,
        auth: &AuthContext,
        renames: &crate::links::RenameMap,
        id: &str,
    ) -> Result<String, ServiceError> {
        let resolved = self.resolve_file_id(auth, id).await?;
        Ok(resolve_batch_source(renames, resolved.as_str()))
    }

    #[allow(clippy::too_many_arguments)]
    async fn plan_batch_file_relocation(
        &self,
        auth: &AuthContext,
        filesystem: &Arc<FilesystemSource>,
        renames: &mut crate::links::RenameMap,
        direct_writes: &[crate::relocation::PlannedDirectWrite],
        source: &str,
        destination: String,
        destination_folder: Option<&str>,
        expected_revision: Option<&str>,
        now: chrono::DateTime<Utc>,
    ) -> Result<(), ServiceError> {
        let source = resolve_request_path(source)?;
        let file = self.relocation_source(auth, &NoteId::new(source)).await?;
        if let Some(expected) = expected_revision
            && expected != file.revision
        {
            return Err(ServiceError::Write(WriteError::RevisionMismatch));
        }
        match destination_folder {
            Some(folder) => self
                .store
                .authorize_vault_file_move(
                    auth,
                    &file.path,
                    &file.content,
                    file.created_at,
                    file.updated_at,
                    folder,
                    now,
                )
                .await
                .map_err(ServiceError::Write)?,
            None => self
                .store
                .authorize_vault_file_rename(
                    auth,
                    &file.path,
                    &file.content,
                    file.created_at,
                    file.updated_at,
                    &destination,
                    now,
                )
                .await
                .map_err(ServiceError::Write)?,
        }
        self.ensure_image_destination_readable(
            auth,
            &file.path,
            &destination,
            if destination_folder.is_some() {
                "move"
            } else {
                "rename"
            },
        )
        .await?;
        if filesystem
            .path_exists(&destination)
            .await
            .map_err(ServiceError::FilesystemWrite)?
            || filesystem
                .dir_exists(&destination)
                .await
                .map_err(ServiceError::FilesystemWrite)?
            || renames.values().any(|renamed| *renamed == destination)
            || direct_writes.iter().any(|write| {
                // Compared as a case-insensitive device would: the replace of
                // this very file, now renamed, is not another file.
                write.path != file.path
                    && crate::links::fold_path_case(&write.path)
                        == crate::links::fold_path_case(&destination)
            })
        {
            return Err(ServiceError::Write(WriteError::AlreadyExists {
                path: destination,
            }));
        }
        // Keyed by the path the read returned: the relocation plan iterates the
        // files the vault holds, so a request spelling as the key would rename
        // the destination and leave the source in place.
        renames.insert(file.path.clone(), destination);
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn plan_batch_folder_relocation(
        &self,
        auth: &AuthContext,
        filesystem: &Arc<FilesystemSource>,
        renames: &mut crate::links::RenameMap,
        path: &str,
        destination: &str,
        operation: &'static str,
        directory_creates: &mut Vec<String>,
        directory_removes: &mut Vec<String>,
        now: chrono::DateTime<Utc>,
    ) -> Result<(), ServiceError> {
        self.store
            .authorize_vault_folder_operation(auth, operation, path, Some(destination), now)
            .await
            .map_err(ServiceError::Write)?;
        if !filesystem
            .dir_exists(path)
            .await
            .map_err(ServiceError::FilesystemWrite)?
        {
            return Err(ServiceError::Write(WriteError::NotFound {
                path: path.to_string(),
            }));
        }
        if filesystem
            .dir_exists(destination)
            .await
            .map_err(ServiceError::FilesystemWrite)?
            || renames.values().any(|renamed| renamed == destination)
        {
            return Err(ServiceError::Write(WriteError::AlreadyExists {
                path: destination.to_string(),
            }));
        }
        renames.extend(
            self.folder_file_renames(auth, filesystem, path, destination, operation)
                .await?,
        );
        directory_creates.push(destination.to_string());
        for directory in filesystem
            .list_dirs_under(path)
            .await
            .map_err(ServiceError::FilesystemWrite)?
        {
            directory_creates.push(format!("{destination}{}", &directory[path.len()..]));
            directory_removes.push(directory);
        }
        directory_removes.push(path.to_string());
        Ok(())
    }

    fn filesystem(&self) -> Result<&Arc<FilesystemSource>, ServiceError> {
        self.filesystem
            .as_ref()
            .ok_or_else(|| ServiceError::BadRequest("filesystem source is disabled".to_string()))
    }

    async fn lock_headless_write(
        &self,
        deadline: tokio::time::Instant,
    ) -> Result<Option<HeadlessFilesystemGuard<'_>>, ServiceError> {
        match self.headless.as_ref() {
            Some(headless) => Ok(Some(
                headless
                    .lock_foreground_write_until(deadline)
                    .await
                    .map_err(ServiceError::Headless)?,
            )),
            None => Ok(None),
        }
    }

    /// Applies a relocation as one batch under one filesystem guard, projects
    /// every result, and queues exactly one local-change entry for the batch.
    async fn apply_relocation(
        &self,
        plan: RelocationPlan,
        directories_changed: bool,
        commit_trailers: &[crate::headless::CommitTrailer],
        deadline: tokio::time::Instant,
    ) -> Result<AppliedRelocation, ServiceError> {
        let hint = one_message_hint(&plan, directories_changed, commit_trailers)?;
        let filesystem = self.filesystem()?.clone();
        let mut guard = self.lock_headless_write(deadline).await?;
        if !plan.deletes.is_empty() {
            self.ensure_deletes_settled(guard.as_mut(), &plan.deletes)
                .await?;
        }
        let _projection_guard = filesystem.projection_lock.write().await;
        let mut batch = crate::batch::VaultWriteBatch::new();
        if let Err(error) =
            crate::relocation::apply_relocation(&plan, &mut batch, &filesystem).await
        {
            return Err(ServiceError::Write(
                batch.rollback(&filesystem).await.err().unwrap_or(error),
            ));
        }

        let mut revisions = std::collections::BTreeMap::new();
        let mut writes = Vec::new();
        for create in &plan.creates {
            revisions.insert(
                create.path.clone(),
                filesystem
                    .read(&create.path)
                    .await
                    .map_err(ServiceError::FilesystemWrite)?
                    .revision,
            );
            writes.push(
                self.store
                    .prepare_relocated_vault_write(
                        &create.path,
                        &create.content,
                        create.created_at,
                        create.updated_at,
                    )
                    .await,
            );
        }
        for update in &plan.updates {
            revisions.insert(
                update.path.clone(),
                filesystem
                    .read(&update.path)
                    .await
                    .map_err(ServiceError::FilesystemWrite)?
                    .revision,
            );
            writes.push(
                self.store
                    .prepare_relocated_vault_write(
                        &update.path,
                        &update.content,
                        update.created_at,
                        update.updated_at,
                    )
                    .await,
            );
        }

        self.notify_headless_hint(guard.as_mut(), &hint).await;

        let operation_id = writes
            .first()
            .map(|write| write.operation_id.clone())
            .or_else(|| {
                plan.deletes.first().map(|delete| {
                    store_write_operation_id(&delete.path, &delete.expected_revision, Utc::now())
                })
            })
            .or_else(|| {
                plan.image_moves.first().map(|pair| {
                    store_write_operation_id(&pair.destination_path, &pair.source_path, Utc::now())
                })
            })
            .unwrap_or_default();
        for write in writes {
            let path = write.path.clone();
            let revision = revisions.get(&path).cloned().unwrap_or_default();
            self.finalize_prepared_write(write, &revision).await?;
        }
        for path in &plan.removes {
            self.project_relocated_removal(path).await?;
        }
        let mut deletes_projected = true;
        for delete in &plan.deletes {
            deletes_projected &= self.project_deleted_file(&filesystem, delete).await;
        }
        // A file the bridge does not parse has no projection row to write; it
        // only has to stop counting as an unpublished local write.
        let unprojected = plan.direct_writes.iter().map(|write| &write.path).chain(
            plan.image_moves
                .iter()
                .flat_map(|pair| [&pair.source_path, &pair.destination_path]),
        );
        for path in unprojected {
            filesystem.finish_local_projection(path, true);
            self.store.clear_local_projection_pending(path).await;
        }
        drop(guard);
        let moved_readable = plan.moved_paths();
        Ok(AppliedRelocation {
            revisions,
            rewritten: plan.rewritten,
            rewritten_unreadable: plan.rewritten_unreadable,
            moved_readable,
            operation_id,
            deletes_projected,
        })
    }

    /// Refuses deletes over local work that is not settled history: a path the
    /// client has not captured yet would lose the written bytes from history,
    /// and while the device's own work awaits conflict review or recovery the
    /// bridge cannot tell which files that work carries. Read under the
    /// filesystem guard, so no capture runs between this check and the removal.
    async fn ensure_deletes_settled(
        &self,
        guard: Option<&mut HeadlessFilesystemGuard<'_>>,
        deletes: &[PlannedDelete],
    ) -> Result<(), ServiceError> {
        let (Some(headless), Some(guard), Some(first)) =
            (self.headless.as_ref(), guard, deletes.first())
        else {
            return Ok(());
        };
        let refused = |path: &str, work: UnsettledLocalWork| {
            ServiceError::Write(WriteError::DeleteRefused {
                path: path.to_string(),
                work,
            })
        };
        if matches!(
            headless
                .cached_state()
                .get("last_error_code")
                .and_then(Value::as_str),
            Some("catchup_local_changes" | "catchup_recovery_required")
        ) {
            return Err(refused(&first.path, UnsettledLocalWork::RecoveryRequired));
        }
        let queue = guard
            .read_queue(headless)
            .await
            .map_err(ServiceError::Headless)?;
        match queue.status.as_str() {
            "conflicted" => return Err(refused(&first.path, UnsettledLocalWork::ConflictReview)),
            "blocked_recovery" => {
                return Err(refused(&first.path, UnsettledLocalWork::RecoveryRequired));
            }
            _ => {}
        }
        let hinted = queue
            .changed_paths
            .iter()
            .map(String::as_str)
            .collect::<std::collections::HashSet<_>>();
        if let Some(delete) = deletes
            .iter()
            .find(|delete| hinted.contains(delete.path.as_str()))
        {
            return Err(refused(&delete.path, UnsettledLocalWork::UncapturedChange));
        }
        Ok(())
    }

    /// Removes a deleted file's derived rows and publishes the local removal.
    /// The file is already gone, so a projection failure leaves the projection
    /// pending for the next pass instead of failing the request.
    async fn project_deleted_file(
        &self,
        filesystem: &FilesystemSource,
        delete: &PlannedDelete,
    ) -> bool {
        let published = if delete.opaque {
            true
        } else {
            match self
                .store
                .delete_filesystem_file(&NoteId::new(delete.path.clone()))
                .await
            {
                Ok(()) => true,
                Err(error) => {
                    let kind = match &error {
                        WriteError::Persistence { kind } => *kind,
                        _ => PersistenceFailureKind::Unknown,
                    };
                    warn!(error = %error, path_hash = %lookup_fingerprint("vault_file", &delete.path), "local delete committed, projection pending");
                    self.store
                        .mark_local_projection_pending(delete.path.clone(), "", kind)
                        .await;
                    false
                }
            }
        };
        if published {
            self.store
                .clear_local_projection_pending(&delete.path)
                .await;
        }
        filesystem.finish_local_projection(&delete.path, published);
        published
    }

    async fn project_relocated_removal(&self, path: &str) -> Result<(), ServiceError> {
        let filesystem = self.filesystem()?;
        match filesystem.is_path_ignored(path) {
            Ok(true) => {
                self.store.clear_local_projection_pending(path).await;
                Ok(())
            }
            Ok(false) => {
                self.store
                    .delete_filesystem_file(&NoteId::new(path.to_string()))
                    .await
                    .map_err(ServiceError::Write)?;
                self.store.clear_local_projection_pending(path).await;
                Ok(())
            }
            Err(error) => {
                warn!(error = %error, path_hash = %lookup_fingerprint("vault_file", path), "local removal committed, projection policy unavailable");
                self.store
                    .mark_local_projection_pending(
                        path.to_string(),
                        "",
                        PersistenceFailureKind::Unknown,
                    )
                    .await;
                Ok(())
            }
        }
    }

    async fn notify_headless_batch(
        &self,
        guard: Option<&mut HeadlessFilesystemGuard<'_>>,
        paths: &[String],
        rename_pairs: &[crate::headless::LocalRenamePair],
        directories_changed: bool,
        commit_trailers: &[crate::headless::CommitTrailer],
    ) {
        let hint = crate::headless::LocalChangesHint {
            paths: paths.to_vec(),
            rename_pairs: rename_pairs.to_vec(),
            directories_changed,
            commit_trailers: commit_trailers.to_vec(),
        };
        self.notify_headless_hint(guard, &hint).await;
    }

    async fn notify_headless_hint(
        &self,
        mut guard: Option<&mut HeadlessFilesystemGuard<'_>>,
        hint: &crate::headless::LocalChangesHint,
    ) {
        let Some(headless) = self.headless.as_ref() else {
            return;
        };
        if hint.paths.is_empty() && hint.rename_pairs.is_empty() && !hint.directories_changed {
            return;
        }
        let result = match guard.as_deref_mut() {
            Some(guard) => guard.notify_local_changes(headless, hint).await,
            None => headless.notify_local_changes(hint).await,
        };
        if let Err(error) = result {
            warn!(error = %error, "batch is durable locally but the headless change hint was not recorded");
        }
    }

    async fn sql_update(
        &self,
        auth: &AuthContext,
        id: &NoteId,
        request: UpdateNoteRequest,
        raw: bool,
    ) -> Result<UpdateNoteResponse, ServiceError> {
        let deadline = self.write_deadline();
        let _write_guard = self.write_guard(deadline).await?;
        let mut headless_guard = if let Some(client) = &self.headless {
            Some(
                client
                    .lock_foreground_write_until(deadline)
                    .await
                    .map_err(ServiceError::Headless)?,
            )
        } else {
            None
        };
        let _projection = self
            .filesystem
            .as_ref()
            .expect("SQL filesystem")
            .projection_lock
            .write()
            .await;
        let source = self.filesystem.as_ref().expect("SQL filesystem");
        let indexed = matches!(source.is_path_ignored(id.as_str()), Ok(false));
        let write = if indexed {
            self.ensure_read_available()?;
            match self
                .store
                .sql_prepare_write(auth, id, request.clone(), raw)
                .await
            {
                Ok(write) => write,
                Err(ServiceError::NotFound) => {
                    let file = source
                        .read(id.as_str())
                        .await
                        .map_err(ServiceError::FilesystemWrite)?;
                    self.store
                        .prepare_source_update(auth, id, request, raw, &file)
                        .await?
                }
                Err(error) => return Err(error),
            }
        } else {
            let file = source
                .read(id.as_str())
                .await
                .map_err(ServiceError::FilesystemWrite)?;
            self.store
                .prepare_source_update(auth, id, request, raw, &file)
                .await?
        };
        let operation_id = write.operation_id.clone();
        let response_revision = whole_file_revision(&write.content);
        self.ensure_projected_write_within_limit(source, &write.path, write.content.len())
            .await?;
        let revision = source
            .update(
                &write.path,
                &write.content,
                write.expected_couchdb_rev.as_deref(),
            )
            .await
            .map_err(ServiceError::FilesystemWrite)?;
        self.notify_headless_write_locked(headless_guard.as_mut(), &write.path)
            .await;
        let projection = self.finalize_prepared_write(write, &revision).await?;
        Ok(UpdateNoteResponse {
            id: id.clone(),
            revision: response_revision,
            status: projection.response_status("updated"),
            local_projection: projection.state(),
            operation_id,
        })
    }

    /// Resolves any file id a caller supplied: a vault path, a bare uid or an
    /// `obsidian://obts` link, including the selection it may carry.
    ///
    /// A path id is normalized here, once, so every surface that resolves an id
    /// decides its rights on the file the vault holds rather than on the
    /// spelling the request used: `A//B.md`, `A/./B.md` and `A/B.md/` all name
    /// `A/B.md`, and a deny rule on `A/B.md` answers all three.
    ///
    /// A uid resolves to the single readable file that carries it. Nothing
    /// readable is not found; several readable files is an ambiguity that names
    /// only the readable candidates.
    pub async fn resolve_file_reference(
        &self,
        auth: &AuthContext,
        input: &str,
    ) -> Result<ResolvedFileReference, ServiceError> {
        let parsed = crate::reference::parse_file_reference(input)
            .map_err(|error| ServiceError::BadRequest(error.to_string()))?;
        let Some(reference) = parsed.reference() else {
            return Ok(ResolvedFileReference {
                id: NoteId::new(resolve_request_path(input)?),
                selection: None,
            });
        };
        if let Some(vault) = &reference.vault
            && !self.serves_vault(vault)
        {
            return Err(ServiceError::BadRequest(format!(
                "reference belongs to vault '{vault}'; this bridge serves a different vault"
            )));
        }
        let selection = match (&reference.lines, &reference.nodes) {
            (Some(lines), Some(nodes)) => match nodes.first() {
                Some(node_id) => Some(ReferenceSelection::NodeText {
                    node_id: node_id.clone(),
                    lines: *lines,
                }),
                // `parse_file_reference` already refuses `lines=` with several
                // nodes, so this is a selection that names no node at all.
                None => None,
            },
            (Some(lines), None) => Some(ReferenceSelection::Lines(*lines)),
            (None, Some(nodes)) => Some(ReferenceSelection::Nodes(nodes.clone())),
            (None, None) => None,
        };
        let id = match &reference.target {
            crate::reference::ReferenceTarget::Path(path) => {
                NoteId::new(resolve_request_path(path)?)
            }
            crate::reference::ReferenceTarget::Uid(uid) => {
                let mut targets = self.store.uid_targets_for_policy(auth, uid).await;
                match targets.len() {
                    0 => return Err(ServiceError::NotFound),
                    1 => targets.remove(0),
                    _ => {
                        let candidates = targets.iter().map(|id| id.as_str().to_string()).collect();
                        return Err(ServiceError::AmbiguousReference { candidates });
                    }
                }
            }
        };
        Ok(ResolvedFileReference { id, selection })
    }

    /// Resolves a file id for a surface that takes the whole file: a note read,
    /// a graph read, or any write. Only `get_vault_file` honours a reference
    /// selection, so a selection here is refused instead of silently ignored.
    pub async fn resolve_file_id(
        &self,
        auth: &AuthContext,
        input: &str,
    ) -> Result<NoteId, ServiceError> {
        let resolved = self.resolve_file_reference(auth, input).await?;
        if resolved.selection.is_some() {
            return Err(ServiceError::BadRequest(
                "this surface reads or writes the whole file; drop lines= or nodes= from the reference and use get_vault_file to read a selection"
                    .to_string(),
            ));
        }
        Ok(resolved.id)
    }

    /// Whether `requested` names this bridge's own vault. The bridge knows its
    /// vault id and device name from headless state and its vault directory
    /// name; a reference for any other vault is refused rather than resolved
    /// against the wrong files.
    fn serves_vault(&self, requested: &str) -> bool {
        let requested = requested.trim();
        let mut known: Vec<String> = Vec::new();
        if let Some(headless) = self.headless.as_ref() {
            let state = headless.cached_state();
            for key in ["vault_id", "device_name"] {
                if let Some(value) = state.get(key).and_then(Value::as_str)
                    && !value.trim().is_empty()
                {
                    known.push(value.to_string());
                }
            }
        }
        if let Some(filesystem) = self.filesystem.as_ref()
            && let Some(name) = filesystem.root().file_name().and_then(|name| name.to_str())
        {
            known.push(name.to_string());
        }
        known
            .iter()
            .any(|candidate| candidate.eq_ignore_ascii_case(requested))
    }

    /// Resolves `template_id` through the reference resolver, so a template can
    /// be named by a uid or an `obsidian://obts` link as well as a path.
    async fn resolve_template_id(
        &self,
        auth: &AuthContext,
        request: NewNoteRequest,
    ) -> Result<NewNoteRequest, ServiceError> {
        let Some(template_id) = request.template_id.clone() else {
            return Ok(request);
        };
        let resolved = self.resolve_file_id(auth, template_id.trim()).await?;
        Ok(NewNoteRequest {
            path: None,
            content_encoding: Default::default(),
            template_id: Some(resolved.as_str().to_string()),
            ..request
        })
    }

    /// Reads one resolved vault file, applying its reference selection and, when
    /// asked, the images it displays.
    pub async fn read_vault_file(
        &self,
        auth: &AuthContext,
        resolved: ResolvedFileReference,
        options: VaultFileReadOptions,
    ) -> Result<VaultFileReadResult, ServiceError> {
        if crate::images::is_image_path(resolved.id.as_str()) {
            return Err(ServiceError::NotFound);
        }
        let file = self.get_vault_file(auth, &resolved.id).await?;
        let selection = self.selection_result(&file, resolved.selection.as_ref())?;
        // Base64 content is only ever the whole file, and a text body is omitted
        // only when the caller asked for a selection without `include_content`.
        let (content, content_base64) = match file.encoding {
            ContentEncoding::Base64 => (None, Some(file.content.clone())),
            ContentEncoding::Text => (
                (selection.is_none() || options.include_content).then(|| file.content.clone()),
                None,
            ),
        };
        let mut read = VaultFileRead {
            _body_lease: file._body_lease.clone(),
            id: file.id.clone(),
            revision: file.revision.clone(),
            path: file.path.clone(),
            uid: file.uid.clone(),
            file_type: file.file_type,
            encoding: file.encoding,
            content,
            content_base64,
            content_sha256: Some(file.content_sha256.clone()),
            created_at: file.created_at,
            updated_at: file.updated_at,
            size_bytes: file.size_bytes,
            selection,
            images: Vec::new(),
            images_denied: 0,
            images_omitted: 0,
            images_truncated: false,
        };
        let mut image_blocks = Vec::new();
        if options.include_images && file.file_type.is_managed() {
            let collection = self
                .collect_file_images(auth, &file, resolved.selection.as_ref())
                .await;
            read.images = collection.summaries;
            read.images_denied = collection.denied;
            read.images_omitted = collection.omitted;
            read.images_truncated = collection.truncated;
            image_blocks = collection.blocks;
        }
        Ok(VaultFileReadResult { read, image_blocks })
    }

    fn selection_result(
        &self,
        file: &VaultFile,
        selection: Option<&ReferenceSelection>,
    ) -> Result<Option<SelectionResult>, ServiceError> {
        let Some(selection) = selection else {
            return Ok(None);
        };
        if file.file_type == NewNoteFileType::Other {
            return Err(ServiceError::BadRequest(
                "a selection applies to Markdown, Bases and canvas files; a file the bridge does not parse is read whole"
                    .to_string(),
            ));
        }
        match selection {
            ReferenceSelection::Lines(lines) => {
                if file.file_type == NewNoteFileType::Canvas {
                    return Err(ServiceError::BadRequest(
                        "a line selection applies to Markdown and Bases files, not to a canvas; select canvas nodes instead"
                            .to_string(),
                    ));
                }
                let text = crate::selection::reference_text(&file.content);
                let slice = crate::selection::slice(text, *lines);
                Ok(Some(SelectionResult::Lines {
                    start: slice.start,
                    end: slice.end,
                    start_column: slice.start_column,
                    end_column: slice.end_column,
                    text: slice.text,
                    truncated: slice.truncated,
                }))
            }
            ReferenceSelection::Nodes(ids) => {
                if file.file_type != NewNoteFileType::Canvas {
                    return Err(ServiceError::BadRequest(
                        "a node selection applies to JSON Canvas files; use lines for a note"
                            .to_string(),
                    ));
                }
                let document = canvas_document(file)?;
                let nodes = document
                    .get("nodes")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let mut selected = Vec::new();
                let mut selected_ids = Vec::new();
                for id in ids {
                    match nodes
                        .iter()
                        .find(|node| node.get("id").and_then(Value::as_str) == Some(id.as_str()))
                    {
                        Some(node) => {
                            selected_ids.push(id.clone());
                            selected.push(node.clone());
                        }
                        None => {}
                    }
                }
                let missing_nodes = ids
                    .iter()
                    .filter(|id| !selected_ids.contains(id))
                    .cloned()
                    .collect::<Vec<_>>();
                let edges = document
                    .get("edges")
                    .and_then(Value::as_array)
                    .map(|edges| {
                        edges
                            .iter()
                            .filter(|edge| {
                                let endpoint = |field: &str| {
                                    edge.get(field).and_then(Value::as_str).unwrap_or_default()
                                };
                                selected_ids.iter().any(|id| id == endpoint("fromNode"))
                                    && selected_ids.iter().any(|id| id == endpoint("toNode"))
                            })
                            .cloned()
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                Ok(Some(SelectionResult::Nodes {
                    nodes: selected,
                    edges,
                    missing_nodes,
                }))
            }
            ReferenceSelection::NodeText { node_id, lines } => {
                if file.file_type != NewNoteFileType::Canvas {
                    return Err(ServiceError::BadRequest(
                        "a text range inside a canvas node applies to JSON Canvas files; use lines for a note"
                            .to_string(),
                    ));
                }
                let document = canvas_document(file)?;
                let node = document
                    .get("nodes")
                    .and_then(Value::as_array)
                    .and_then(|nodes| {
                        nodes
                            .iter()
                            .find(|node| node.get("id").and_then(Value::as_str) == Some(node_id))
                    })
                    .ok_or_else(|| {
                        ServiceError::BadRequest(format!(
                            "the canvas no longer carries node '{node_id}'; read the canvas with nodes= to see the nodes it has"
                        ))
                    })?;
                if node.get("type").and_then(Value::as_str) != Some("text") {
                    return Err(ServiceError::BadRequest(format!(
                        "node '{node_id}' is not a text node, so it has no text to select"
                    )));
                }
                let text = node.get("text").and_then(Value::as_str).unwrap_or_default();
                let slice = crate::selection::slice(text, *lines);
                Ok(Some(SelectionResult::NodeText {
                    node_id: node_id.clone(),
                    start: slice.start,
                    end: slice.end,
                    start_column: slice.start_column,
                    end_column: slice.end_column,
                    text: slice.text,
                    truncated: slice.truncated,
                }))
            }
        }
    }

    /// Reads one image attachment and prepares it for a model.
    pub async fn get_vault_asset(
        &self,
        auth: &AuthContext,
        resolved: &ResolvedFileReference,
    ) -> Result<VaultAsset, ServiceError> {
        let path = resolved.id.as_str();
        if !crate::images::is_image_path(path) {
            return Err(ServiceError::NotFound);
        }
        let filesystem = self
            .filesystem
            .as_ref()
            .ok_or_else(|| ServiceError::BadRequest("filesystem source is disabled".to_string()))?;
        if let Some(headless) = self.headless.as_ref()
            && (!headless.is_paired() || !headless.is_available())
        {
            return Err(ServiceError::Headless(headless.availability_error()));
        }
        let config = self.store.image_settings().await;
        if !config.serves_path(path) {
            return Err(ServiceError::NotFound);
        }
        let _projection = filesystem.projection_lock.read().await;
        self.capture_read_sync_status();
        let asset = filesystem
            .read_bytes(path, config.max_source_bytes)
            .await
            .map_err(|error| match error {
                FilesystemError::NotFound => ServiceError::NotFound,
                FilesystemError::UnsupportedPath(_) => ServiceError::NotFound,
                FilesystemError::AssetLimitExceeded { .. } => ServiceError::NotFound,
                error => ServiceError::FilesystemWrite(error),
            })?;
        if !self
            .asset_readable(auth, &asset.path, asset.created_at, asset.updated_at)
            .await
            || self.store.asset_embedders_denied(auth, &asset.path).await
        {
            return Err(ServiceError::NotFound);
        }
        let image = crate::images::prepare_image_blocking(
            path.to_string(),
            asset.bytes.clone(),
            config.clone(),
        )
        .await
        .map_err(|error| {
            warn!(error = %error, path_hash = %lookup_fingerprint("vault_file", path), "image attachment could not be prepared");
            ServiceError::NotFound
        })?;
        Ok(VaultAsset {
            _body_lease: asset.lease.clone(),
            path: asset.path.clone(),
            mime_type: image.mime_type.clone(),
            revision: crate::images::image_revision(&asset.bytes),
            size_bytes: image.size_bytes,
            original_size_bytes: image.original_size_bytes,
            width: image.width,
            height: image.height,
            original_width: image.original_width,
            original_height: image.original_height,
            downscaled: image.downscaled,
            byte_cap_exceeded: image.byte_cap_exceeded,
            animated_truncated: image.animated_truncated,
            created_at: asset.created_at,
            updated_at: asset.updated_at,
            image,
        })
    }

    /// Whether an image path may be read by this context. Images have no
    /// frontmatter or tags, so only path rules can match them.
    async fn asset_readable(
        &self,
        auth: &AuthContext,
        path: &str,
        created_at: Option<chrono::DateTime<Utc>>,
        updated_at: chrono::DateTime<Utc>,
    ) -> bool {
        self.store
            .asset_readable_for_policy(auth, path, created_at, updated_at)
            .await
    }

    /// Images a file displays, filtered by policy and capped, in document order.
    async fn collect_file_images(
        &self,
        auth: &AuthContext,
        file: &VaultFile,
        selection: Option<&ReferenceSelection>,
    ) -> ImageCollection {
        let config = self.store.image_settings().await;
        if !config.enabled {
            return ImageCollection::default();
        }
        let Some(filesystem) = self.filesystem.as_ref() else {
            return ImageCollection::default();
        };
        let nodes = match selection {
            Some(ReferenceSelection::Nodes(ids)) => Some(ids.clone()),
            // A text range names one node, and a text node never contributes an
            // image, so the selection scopes the images to that node.
            Some(ReferenceSelection::NodeText { node_id, .. }) => Some(vec![node_id.clone()]),
            _ => None,
        };
        let embeds = crate::assets::image_embeds(&file.path, &file.content)
            .into_iter()
            .filter(|embed| match (&nodes, &embed.node_id) {
                (Some(selected), Some(node_id)) => selected.contains(node_id),
                (Some(_), None) => false,
                (None, _) => true,
            })
            .collect::<Vec<_>>();
        if embeds.is_empty() {
            return ImageCollection::default();
        }
        let assets = match filesystem.asset_paths().await {
            Ok(assets) => assets
                .into_iter()
                .filter(|asset| config.serves_path(asset))
                .collect::<Vec<_>>(),
            Err(error) => {
                warn!(error = %error, "image attachment inventory unavailable; returning no images");
                return ImageCollection::default();
            }
        };
        let mut collection = ImageCollection::default();
        for embed in embeds {
            let Some(target) =
                crate::assets::resolve_attachment(&file.path, &embed.target, &assets)
            else {
                continue;
            };
            if !config.serves_path(&target) {
                continue;
            }
            // The cap is checked before any policy work so an attachment-heavy
            // document cannot turn one read into thousands of lookups.
            if collection.summaries.len() >= config.max_per_call {
                collection.truncated = true;
                collection.omitted += 1;
                continue;
            }
            if self.store.asset_embedders_denied(auth, &target).await {
                collection.denied += 1;
                continue;
            }
            // The file's own read already owns the operation's body slot; the
            // attachments are read one at a time under that same lease.
            let asset = match filesystem
                .read_bytes_with_lease(&target, config.max_source_bytes, file._body_lease.clone())
                .await
            {
                Ok(asset) => asset,
                Err(error) => {
                    warn!(error = %error, path_hash = %lookup_fingerprint("vault_file", &target), "embedded image could not be read");
                    continue;
                }
            };
            if !self
                .asset_readable(auth, &asset.path, asset.created_at, asset.updated_at)
                .await
            {
                collection.denied += 1;
                continue;
            }
            let image = match crate::images::prepare_image_blocking(
                target.clone(),
                asset.bytes.clone(),
                config.clone(),
            )
            .await
            {
                Ok(image) => image,
                Err(error) => {
                    warn!(error = %error, path_hash = %lookup_fingerprint("vault_file", &target), "embedded image could not be prepared");
                    continue;
                }
            };
            collection.summaries.push(VaultImageSummary {
                path: asset.path.clone(),
                mime_type: image.mime_type.clone(),
                revision: crate::images::image_revision(&asset.bytes),
                width: image.width,
                height: image.height,
                size_bytes: image.size_bytes,
                original_size_bytes: image.original_size_bytes,
                downscaled: image.downscaled,
                byte_cap_exceeded: image.byte_cap_exceeded,
                animated_truncated: image.animated_truncated,
            });
            collection.blocks.push(ImageContentBlock {
                mime_type: image.mime_type.clone(),
                data: image.bytes.clone(),
            });
        }
        collection
    }

    async fn ensure_projected_write_within_limit(
        &self,
        filesystem: &FilesystemSource,
        path: &str,
        replacement_bytes: usize,
    ) -> Result<(), ServiceError> {
        filesystem
            .ensure_projected_write_size(path, replacement_bytes as u64)
            .await
            .map_err(ServiceError::FilesystemWrite)
    }

    async fn notify_headless_write_locked(
        &self,
        guard: Option<&mut HeadlessFilesystemGuard<'_>>,
        path: &str,
    ) {
        let Some(headless) = self.headless.as_ref() else {
            return;
        };
        let result = if let Some(guard) = guard {
            guard.notify_local_change(headless, path).await
        } else {
            headless.notify_local_change(path).await
        };
        if let Err(error) = result {
            warn!(error = %error, path_hash = %lookup_fingerprint("vault_file", path), "file is durable locally but the headless change hint was not recorded");
        }
    }

    async fn finalize_prepared_write(
        &self,
        write: PreparedVaultWrite,
        revision: &str,
    ) -> Result<LocalProjectionOutcome, ServiceError> {
        let path = write.path.clone();
        let result = self.finalize_prepared_write_inner(write, revision).await;
        self.filesystem
            .as_ref()
            .expect("source")
            .finish_local_projection(&path, matches!(result, Ok(LocalProjectionOutcome::Applied)));
        result
    }

    async fn finalize_prepared_write_inner(
        &self,
        mut write: PreparedVaultWrite,
        revision: &str,
    ) -> Result<LocalProjectionOutcome, ServiceError> {
        let source = self.filesystem.as_ref().expect("source");
        match source.is_path_ignored(&write.path) {
            Ok(true) => {
                let path = write.path;
                let result = self
                    .store
                    .delete_filesystem_file(&NoteId::new(path.clone()))
                    .await;
                return match result {
                    Ok(()) => {
                        self.store.clear_local_projection_pending(&path).await;
                        Ok(LocalProjectionOutcome::Applied)
                    }
                    Err(error) => {
                        let kind = match error {
                            WriteError::Persistence { kind } => kind,
                            _ => PersistenceFailureKind::Unknown,
                        };
                        Ok(self
                            .store
                            .mark_local_projection_pending(path, revision, kind)
                            .await)
                    }
                };
            }
            Err(error) => {
                warn!(error = %error, path_hash = %lookup_fingerprint("vault_file", &write.path), "local write committed, projection policy unavailable");
                return Ok(self
                    .store
                    .mark_local_projection_pending(
                        write.path,
                        revision,
                        PersistenceFailureKind::Unknown,
                    )
                    .await);
            }
            Ok(false) => {}
        }
        if self.store.uses_sql_backend() && write.body_lease.is_none() {
            let file = self
                .filesystem
                .as_ref()
                .expect("source")
                .read(&write.path)
                .await
                .map_err(ServiceError::FilesystemWrite)?;
            if file.revision != revision {
                return Err(ServiceError::IndexCatchingUp);
            }
            write.body_lease = file.lease.clone();
        }
        self.store
            .project_source_committed_vault_write(write, revision)
            .await
            .map_err(ServiceError::Write)
    }

    /// Reads one vault file the bridge does not parse, straight from disk. Such
    /// a file has no projection row, no uid and no parsed tags, and its bytes may
    /// not be UTF-8; that is what `encoding` reports.
    async fn read_opaque_vault_file(
        &self,
        source: &Arc<FilesystemSource>,
        auth: &AuthContext,
        file_id: &NoteId,
    ) -> Result<VaultFile, ServiceError> {
        if crate::images::is_image_path(file_id.as_str()) {
            return Err(ServiceError::NotFound);
        }
        let _projection = source
            .projection_lock
            .try_read()
            .map_err(|_| ServiceError::IndexCatchingUp)?;
        if let Some(client) = self.headless.as_ref()
            && (!client.is_paired() || !client.is_available())
        {
            return Err(ServiceError::Headless(client.availability_error()));
        }
        self.capture_read_sync_status();
        let file = source
            .read_raw(file_id.as_str())
            .await
            .map_err(|error| match error {
                FilesystemError::NotFound | FilesystemError::UnsupportedPath(_) => {
                    ServiceError::NotFound
                }
                other => ServiceError::FilesystemWrite(other),
            })?;
        if !self
            .store
            .opaque_file_readable(auth, &file.path, file.created_at, file.updated_at)
            .await
        {
            return Err(ServiceError::NotFound);
        }
        let content_sha256 = hex::encode(Sha256::digest(&file.bytes));
        let (encoding, content) = match String::from_utf8(file.bytes.clone()) {
            Ok(text) => (ContentEncoding::Text, text),
            Err(_) => {
                use base64::Engine;
                (
                    ContentEncoding::Base64,
                    base64::engine::general_purpose::STANDARD.encode(&file.bytes),
                )
            }
        };
        Ok(VaultFile {
            _body_lease: file.lease.clone(),
            id: file_id.clone(),
            revision: whole_file_revision_bytes(&file.bytes),
            path: file.path.clone(),
            uid: None,
            file_type: NewNoteFileType::Other,
            encoding,
            content,
            content_sha256,
            size_bytes: file.bytes.len(),
            created_at: file.created_at,
            updated_at: file.updated_at,
        })
    }

    async fn ensure_vault_file_available(
        &self,
        auth: &AuthContext,
        file_id: &NoteId,
    ) -> Result<VaultFile, ServiceError> {
        if let Some(source) = self.filesystem.as_ref()
            && is_opaque_path(file_id.as_str())
        {
            return self.read_opaque_vault_file(source, auth, file_id).await;
        }
        if let Some(source) = self.filesystem.as_ref()
            && source
                .is_path_ignored(file_id.as_str())
                .map_err(ServiceError::FilesystemWrite)?
        {
            let _projection = source
                .projection_lock
                .try_read()
                .map_err(|_| ServiceError::IndexCatchingUp)?;
            if let Some(client) = self.headless.as_ref()
                && (!client.is_paired() || !client.is_available())
            {
                return Err(ServiceError::Headless(client.availability_error()));
            }
            self.capture_read_sync_status();
            let file = source.read(file_id.as_str()).await.map_err(|error| {
                if matches!(error, FilesystemError::NotFound) {
                    ServiceError::NotFound
                } else {
                    ServiceError::FilesystemWrite(error)
                }
            })?;
            if !source
                .is_path_ignored(file_id.as_str())
                .map_err(ServiceError::FilesystemWrite)?
            {
                return Err(ServiceError::IndexCatchingUp);
            }
            if !self.store.source_file_readable(auth, &file).await {
                return Err(ServiceError::NotFound);
            }
            let content_sha256 = hex::encode(Sha256::digest(file.content.as_bytes()));
            return Ok(VaultFile {
                _body_lease: file.lease.clone(),
                id: file_id.clone(),
                revision: whole_file_revision(&file.content),
                path: file.path.clone(),
                uid: crate::store::uid_from_content(&file.path, &file.content),
                file_type: crate::store::file_type_from_path(&file.path),
                encoding: ContentEncoding::Text,
                size_bytes: file.content.len(),
                content_sha256,
                content: file.content,
                created_at: file.created_at,
                updated_at: file.updated_at,
            });
        }
        if self.store.uses_sql_backend() {
            let _guard = self.sql_read_guard().await?;
            return self.store.sql_get_file(auth, file_id).await;
        }
        let _projection = if self.filesystem.is_some() {
            Some(self.sql_read_guard().await?)
        } else {
            self.ensure_read_available()?;
            None
        };
        if let Some(file) = self.store.get_vault_file_for_policy(auth, file_id).await {
            if let Some(filesystem) = self.filesystem.as_ref() {
                let current = match filesystem.read(file_id.as_str()).await {
                    Ok(current) => current,
                    Err(FilesystemError::NotFound) => {
                        filesystem.mark_sync_pending();
                        return Err(ServiceError::IndexCatchingUp);
                    }
                    Err(error) => return Err(ServiceError::FilesystemWrite(error)),
                };
                let current_sha256 = hex::encode(Sha256::digest(current.content.as_bytes()));
                if current_sha256 != file.content_sha256 {
                    filesystem.mark_sync_pending();
                    return Err(ServiceError::IndexCatchingUp);
                }
                return Ok(VaultFile {
                    _body_lease: current.lease.clone(),
                    id: file_id.clone(),
                    revision: whole_file_revision(&current.content),
                    path: current.path.clone(),
                    uid: crate::store::uid_from_content(&current.path, &current.content),
                    file_type: crate::store::file_type_from_path(&current.path),
                    encoding: ContentEncoding::Text,
                    size_bytes: current.content.len(),
                    content_sha256: current_sha256,
                    content: current.content,
                    created_at: current.created_at,
                    updated_at: current.updated_at,
                });
            }
            return Ok(file);
        }
        let visibility = self
            .store
            .vault_file_visibility_for_policy(auth, file_id)
            .await;
        if visibility != VaultFileVisibility::MissingRawWithIndexedNote
            || self
                .store
                .get_note_for_policy(auth, file_id)
                .await
                .is_none()
        {
            log_vault_file_lookup_miss(auth, file_id.as_str(), visibility);
            return Err(ServiceError::NotFound);
        }
        log_vault_file_lookup_miss(auth, file_id.as_str(), visibility);
        Err(ServiceError::NotFound)
    }

    async fn refresh_vault_file_for_write(
        &self,
        auth: &AuthContext,
        file_id: &NoteId,
    ) -> Result<VaultFile, ServiceError> {
        let local_file = self.store.get_vault_file_for_policy(auth, file_id).await;
        let indexed_note = self.store.get_note_for_policy(auth, file_id).await;
        if local_file.is_none() && indexed_note.is_none() {
            let visibility = self
                .store
                .vault_file_visibility_for_policy(auth, file_id)
                .await;
            log_vault_file_lookup_miss(auth, file_id.as_str(), visibility);
            return Err(ServiceError::NotFound);
        }
        local_file.ok_or(ServiceError::NotFound)
    }

    async fn vault_file_repair_lock(&self, path: &str) -> Arc<Mutex<()>> {
        let mut locks = self.vault_file_repair_locks.lock().await;
        if let Some(lock) = locks.get(path).and_then(Weak::upgrade) {
            return lock;
        }
        locks.retain(|_, lock| lock.strong_count() > 0);
        let lock = Arc::new(Mutex::new(()));
        locks.insert(path.to_string(), Arc::downgrade(&lock));
        lock
    }
}

fn log_note_lookup_miss(
    auth: &AuthContext,
    lookup_kind: &'static str,
    lookup_value: &str,
    visibility: NoteVisibility,
) {
    info!(
        context = auth.context.as_str(),
        principal = auth.principal.as_str(),
        lookup_kind,
        lookup_hash = lookup_fingerprint(lookup_kind, lookup_value).as_str(),
        visibility = note_visibility_label(visibility),
        "note lookup returned not found"
    );
}

fn note_visibility_label(visibility: NoteVisibility) -> &'static str {
    match visibility {
        NoteVisibility::Missing => "missing_index_row",
        NoteVisibility::Accessible => "accessible",
        NoteVisibility::Filtered => "filtered_by_policy",
    }
}

pub(crate) fn lookup_fingerprint(kind: &str, value: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(kind.as_bytes());
    hasher.update(b":");
    hasher.update(value.trim().as_bytes());
    let digest = hex::encode(hasher.finalize());
    digest.chars().take(16).collect()
}

fn log_vault_file_lookup_miss(
    auth: &AuthContext,
    lookup_value: &str,
    visibility: VaultFileVisibility,
) {
    let visibility = match visibility {
        VaultFileVisibility::Missing => "missing_file",
        VaultFileVisibility::MissingRawWithIndexedNote => "missing_raw_with_indexed_note",
        VaultFileVisibility::MissingIndexWithRawMarkdown => "missing_index_with_raw_markdown",
        VaultFileVisibility::Accessible => "accessible",
        VaultFileVisibility::Filtered => "filtered_by_policy",
    };
    info!(
        context = auth.context.as_str(),
        principal = auth.principal.as_str(),
        lookup_hash = lookup_fingerprint("vault_file", lookup_value).as_str(),
        visibility,
        "vault file lookup returned not found"
    );
}

/// The JSON a canvas node selection is read from.
fn canvas_document(file: &VaultFile) -> Result<Value, ServiceError> {
    serde_json::from_str(&file.content)
        .map_err(|_| ServiceError::BadRequest("canvas content is not valid JSON".to_string()))
}

/// A file id after reference resolution, with the selection the reference
/// carried.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedFileReference {
    pub id: NoteId,
    pub selection: Option<ReferenceSelection>,
}

/// The part of a resolved file a reference selected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReferenceSelection {
    /// Whole lines, or an exact character range, of a note or Bases file.
    Lines(crate::reference::LineRange),
    Nodes(Vec<String>),
    /// A range inside one canvas text node's `text`, named with `nodes=<id>`
    /// plus `lines=`.
    NodeText {
        node_id: String,
        lines: crate::reference::LineRange,
    },
}

/// Read options of one resolved vault file.
#[derive(Debug, Clone, Copy, Default)]
pub struct VaultFileReadOptions {
    /// Return the whole file even when a selection was requested.
    pub include_content: bool,
    /// Return the images the file displays.
    pub include_images: bool,
}

/// One resolved vault file read, with the image blocks a caller may attach.
#[derive(Debug)]
pub struct VaultFileReadResult {
    pub read: crate::model::VaultFileRead,
    pub image_blocks: Vec<ImageContentBlock>,
}

impl VaultFileReadResult {
    pub fn lease(&self) -> Option<Arc<tokio::sync::OwnedSemaphorePermit>> {
        self.read._body_lease.clone()
    }
}

/// One image returned with a file read, ready to be encoded as an MCP image
/// content block.
#[derive(Clone)]
pub struct ImageContentBlock {
    pub mime_type: String,
    pub data: Vec<u8>,
}

impl std::fmt::Debug for ImageContentBlock {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ImageContentBlock")
            .field("mime_type", &self.mime_type)
            .field("bytes", &self.data.len())
            .finish()
    }
}

/// One image attachment read and prepared for a model. `image` carries the
/// exact returned bytes; the remaining fields describe them.
#[derive(Debug)]
pub struct VaultAsset {
    pub(crate) _body_lease: Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    pub path: String,
    pub mime_type: String,
    pub revision: String,
    pub size_bytes: usize,
    pub original_size_bytes: usize,
    pub width: u32,
    pub height: u32,
    pub original_width: u32,
    pub original_height: u32,
    pub downscaled: bool,
    pub byte_cap_exceeded: bool,
    pub animated_truncated: bool,
    pub created_at: Option<chrono::DateTime<Utc>>,
    pub updated_at: chrono::DateTime<Utc>,
    pub image: crate::images::PreparedImage,
}

impl VaultAsset {
    pub fn lease(&self) -> Option<Arc<tokio::sync::OwnedSemaphorePermit>> {
        self._body_lease.clone()
    }

    pub fn summary(&self) -> crate::model::VaultImageSummary {
        crate::model::VaultImageSummary {
            path: self.path.clone(),
            mime_type: self.mime_type.clone(),
            revision: self.revision.clone(),
            width: self.width,
            height: self.height,
            size_bytes: self.size_bytes,
            original_size_bytes: self.original_size_bytes,
            downscaled: self.downscaled,
            byte_cap_exceeded: self.byte_cap_exceeded,
            animated_truncated: self.animated_truncated,
        }
    }
}

#[derive(Default)]
struct ImageCollection {
    summaries: Vec<crate::model::VaultImageSummary>,
    blocks: Vec<ImageContentBlock>,
    denied: usize,
    omitted: usize,
    truncated: bool,
}

#[derive(Debug, Error)]
pub enum ServiceError {
    #[error("not found")]
    NotFound,
    #[error("ambiguous reference; several readable files carry that uid")]
    AmbiguousReference { candidates: Vec<String> },
    #[error("forbidden")]
    Forbidden,
    #[error("headless OBTS client is not paired")]
    HeadlessNotPaired,
    #[error("vault index is catching up to the current local head")]
    IndexCatchingUp,
    #[error("bad request: {0}")]
    BadRequest(String),
    #[error(transparent)]
    Write(#[from] WriteError),
    #[error("failed to write the headless vault filesystem: {0}")]
    FilesystemWrite(FilesystemError),
    #[error("headless client operation failed: {0}")]
    Headless(HeadlessError),
}

#[cfg(test)]
mod relocation_tests {
    use std::collections::BTreeMap;
    use std::sync::Arc;

    use chrono::Utc;
    use tempfile::tempdir;

    use super::{
        CreateVaultFolderRequest, MoveVaultFileRequest, MoveVaultFolderRequest,
        RenameVaultFileRequest, RenameVaultFolderRequest, ServiceError, VaultBridgeService,
    };
    use crate::authorization::{AccessMatcher, AccessPolicy, AccessRule, AuthContext, ContextName};
    use crate::filesystem::FilesystemSource;
    use crate::new_note::{NewNoteFileType, NewNoteRequest, UnsettledLocalWork, WriteError};
    use crate::store::{RecoveredVaultFileState, VaultStore};

    struct Fixture {
        root: tempfile::TempDir,
        source: Arc<FilesystemSource>,
        store: VaultStore,
        service: VaultBridgeService,
        auth: AuthContext,
    }

    async fn fixture(policy: AccessPolicy) -> Fixture {
        let store = VaultStore::new(10);
        store
            .set_authorization_config(BTreeMap::from([("agent".to_string(), policy)]))
            .await;
        let root = tempdir().unwrap();
        let source = Arc::new(FilesystemSource::new(root.path()).unwrap());
        let service = VaultBridgeService::new_with_filesystem(store.clone(), source.clone(), None);
        let auth = AuthContext::new(ContextName::new("agent"), "test:agent".into());
        Fixture {
            root,
            source,
            store,
            service,
            auth,
        }
    }

    async fn add_file(fixture: &Fixture, path: &str, content: &str) {
        if let Some(parent) = std::path::Path::new(path).parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(fixture.root.path().join(parent)).unwrap();
        }
        let revision = fixture.source.create(path, content).await.unwrap();
        fixture
            .store
            .project_filesystem_file(RecoveredVaultFileState {
                path: path.to_string(),
                content: content.to_string(),
                file_type: NewNoteFileType::from_path(path).unwrap(),
                couchdb_rev: revision,
                created_at: Some(Utc::now()),
                updated_at: Utc::now(),
            })
            .await
            .unwrap();
    }

    fn readable_only() -> AccessPolicy {
        AccessPolicy {
            read: vec![AccessRule::allow(AccessMatcher::allow_all())],
            ..AccessPolicy::default()
        }
    }

    fn move_and_edit_policy() -> AccessPolicy {
        AccessPolicy {
            read: vec![AccessRule::allow(AccessMatcher::allow_all())],
            create: vec![AccessRule::allow(AccessMatcher::allow_all())],
            edit: vec![AccessRule::allow(AccessMatcher::allow_all())],
            r#move: vec![AccessRule::allow(AccessMatcher::allow_all())],
            rename: vec![AccessRule::allow(AccessMatcher::allow_all())],
            folders: crate::authorization::FolderPolicy {
                create: vec![AccessRule::allow(AccessMatcher::allow_all())],
                rename: vec![AccessRule::allow(AccessMatcher::allow_all())],
                r#move: vec![AccessRule::allow(AccessMatcher::allow_all())],
                delete: vec![AccessRule::allow(AccessMatcher::allow_all())],
            },
            ..AccessPolicy::default()
        }
    }

    fn move_and_edit_policy_with_tags() -> AccessPolicy {
        let mut policy = move_and_edit_policy();
        policy.tag = vec![AccessRule::allow(AccessMatcher {
            tag_patterns: vec!["space/*".to_string()],
            ..AccessMatcher::default()
        })];
        policy
    }

    fn tag_policy() -> AccessPolicy {
        AccessPolicy {
            read: vec![AccessRule::allow(AccessMatcher::allow_all())],
            tag: vec![
                AccessRule::deny(AccessMatcher {
                    path_prefix: Some("Private".to_string()),
                    ..Default::default()
                }),
                AccessRule::allow(AccessMatcher {
                    tag_patterns: vec!["space/*".to_string()],
                    ..Default::default()
                }),
            ],
            edit: vec![AccessRule {
                allow: Some(AccessMatcher {
                    tags_all: vec!["pinned".to_string()],
                    ..AccessMatcher::default()
                }),
                preserve_tags: vec!["pinned".to_string()],
                ..AccessRule::default()
            }],
            ..AccessPolicy::default()
        }
    }

    async fn tag_fixture(policy: AccessPolicy) -> Fixture {
        let fixture = fixture(policy).await;
        add_file(
            &fixture,
            "Notes/Inbox/Note.md",
            "---\ntags:\n  - space/old\ncreated: 2026-01-01T00:00:00+00:00\nupdated: 2026-01-02T00:00:00+00:00\n---\n\n# Note\n\nBody with #inline tag.\n",
        )
        .await;
        fixture
    }

    fn tag_request(
        id: &str,
        add: &[&str],
        remove: &[&str],
        revision: Option<&str>,
    ) -> crate::new_note::UpdateVaultFileTagsRequest {
        crate::new_note::UpdateVaultFileTagsRequest {
            id: id.to_string(),
            add: add.iter().map(|tag| tag.to_string()).collect(),
            remove: remove.iter().map(|tag| tag.to_string()).collect(),
            expected_revision: revision.map(str::to_string),
        }
    }

    async fn revision_of(fixture: &Fixture, path: &str) -> String {
        crate::store::whole_file_revision(&fixture.source.read(path).await.unwrap().content)
    }

    #[tokio::test]
    async fn tags_can_be_added_and_removed_without_edit_rights() {
        let fixture = tag_fixture(tag_policy()).await;
        let revision = revision_of(&fixture, "Notes/Inbox/Note.md").await;

        let response = fixture
            .service
            .update_vault_file_tags(
                &fixture.auth,
                tag_request(
                    "Notes/Inbox/Note.md",
                    &["space/work"],
                    &["space/old"],
                    Some(&revision),
                ),
            )
            .await
            .expect("tag update");

        assert_eq!(response.tags, vec!["space/work".to_string()]);
        let content =
            std::fs::read_to_string(fixture.root.path().join("Notes/Inbox/Note.md")).unwrap();
        // Only the tags list changed: body, other keys and `updated` are intact.
        assert!(
            content.contains("updated: 2026-01-02T00:00:00+00:00"),
            "{content}"
        );
        assert!(content.contains("created: 2026-01-01T00:00:00+00:00"));
        assert!(
            content.ends_with("# Note\n\nBody with #inline tag.\n"),
            "{content}"
        );
        assert!(content.contains("  - space/work"));
        assert!(!content.contains("space/old"));
        assert!(crate::markdown::only_tags_changed(
            &format!(
                "---\ntags:\n  - space/old\ncreated: 2026-01-01T00:00:00+00:00\nupdated: 2026-01-02T00:00:00+00:00\n---\n\n# Note\n\nBody with #inline tag.\n"
            ),
            &content
        ));
    }

    #[tokio::test]
    async fn a_tag_outside_the_granted_patterns_is_refused() {
        let fixture = tag_fixture(tag_policy()).await;
        let revision = revision_of(&fixture, "Notes/Inbox/Note.md").await;
        let error = fixture
            .service
            .update_vault_file_tags(
                &fixture.auth,
                tag_request(
                    "Notes/Inbox/Note.md",
                    &["review/next"],
                    &[],
                    Some(&revision),
                ),
            )
            .await
            .expect_err("pattern outside the right");
        assert!(matches!(
            error,
            ServiceError::Write(WriteError::PolicyDenied {
                operation: "tag",
                ..
            })
        ));
    }

    #[tokio::test]
    async fn a_denied_path_cannot_be_retagged() {
        let fixture = tag_fixture(tag_policy()).await;
        add_file(
            &fixture,
            "Private/Hidden.md",
            "---\ntags:\n  - space/old\n---\n\nHidden\n",
        )
        .await;
        let revision = revision_of(&fixture, "Private/Hidden.md").await;
        let error = fixture
            .service
            .update_vault_file_tags(
                &fixture.auth,
                tag_request("Private/Hidden.md", &["space/work"], &[], Some(&revision)),
            )
            .await
            .expect_err("denied path");
        assert!(matches!(
            error,
            ServiceError::Write(WriteError::PolicyDenied {
                operation: "tag",
                ..
            })
        ));
    }

    #[tokio::test]
    async fn an_unreadable_file_is_not_found() {
        let fixture = tag_fixture(AccessPolicy {
            read: vec![
                AccessRule::deny(AccessMatcher {
                    path_prefix: Some("Private".to_string()),
                    ..Default::default()
                }),
                AccessRule::allow(AccessMatcher::allow_all()),
            ],
            ..tag_policy()
        })
        .await;
        add_file(
            &fixture,
            "Private/Hidden.md",
            "---\ntags:\n  - space/old\n---\n\nHidden\n",
        )
        .await;
        let revision = revision_of(&fixture, "Private/Hidden.md").await;
        let error = fixture
            .service
            .update_vault_file_tags(
                &fixture.auth,
                tag_request("Private/Hidden.md", &["space/work"], &[], Some(&revision)),
            )
            .await
            .expect_err("unreadable file");
        assert!(matches!(error, ServiceError::NotFound), "{error:?}");
    }

    #[tokio::test]
    async fn removing_an_inline_only_tag_is_refused_with_a_clear_message() {
        let fixture = tag_fixture(AccessPolicy {
            tag: vec![AccessRule::allow(AccessMatcher {
                tag_patterns: vec!["**".to_string()],
                ..Default::default()
            })],
            ..tag_policy()
        })
        .await;
        let revision = revision_of(&fixture, "Notes/Inbox/Note.md").await;
        let error = fixture
            .service
            .update_vault_file_tags(
                &fixture.auth,
                tag_request("Notes/Inbox/Note.md", &[], &["inline"], Some(&revision)),
            )
            .await
            .expect_err("inline-only tag");
        let message = format!("{error:?}");
        assert!(message.contains("inline"), "{message}");
        assert!(matches!(
            error,
            ServiceError::Write(WriteError::InvalidUpdate { .. })
        ));
    }

    #[tokio::test]
    async fn tag_updates_require_the_matching_revision() {
        let fixture = tag_fixture(tag_policy()).await;
        let missing = fixture
            .service
            .update_vault_file_tags(
                &fixture.auth,
                tag_request("Notes/Inbox/Note.md", &["space/work"], &[], None),
            )
            .await
            .expect_err("missing revision");
        assert!(matches!(
            missing,
            ServiceError::Write(WriteError::PreconditionRequired)
        ));

        let stale = fixture
            .service
            .update_vault_file_tags(
                &fixture.auth,
                tag_request(
                    "Notes/Inbox/Note.md",
                    &["space/work"],
                    &[],
                    Some("v1:sha256:0000"),
                ),
            )
            .await
            .expect_err("stale revision");
        assert!(matches!(
            stale,
            ServiceError::Write(WriteError::RevisionMismatch)
        ));
    }

    #[tokio::test]
    async fn protected_tags_cannot_be_removed_by_a_tag_write() {
        let fixture = tag_fixture(AccessPolicy {
            tag: vec![AccessRule::allow(AccessMatcher {
                tag_patterns: vec!["**".to_string()],
                ..Default::default()
            })],
            edit: vec![AccessRule {
                allow: Some(AccessMatcher {
                    tags_all: vec!["pinned".to_string()],
                    ..AccessMatcher::default()
                }),
                preserve_tags: vec!["pinned".to_string()],
                ..AccessRule::default()
            }],
            ..tag_policy()
        })
        .await;
        add_file(
            &fixture,
            "Notes/Pinned.md",
            "---\ntags:\n  - pinned\n---\n\nPinned\n",
        )
        .await;
        let revision = revision_of(&fixture, "Notes/Pinned.md").await;
        let error = fixture
            .service
            .update_vault_file_tags(
                &fixture.auth,
                tag_request("Notes/Pinned.md", &[], &["pinned"], Some(&revision)),
            )
            .await
            .expect_err("protected tag");
        assert!(matches!(
            error,
            ServiceError::Write(WriteError::PolicyDenied {
                operation: "tag",
                ..
            })
        ));
    }

    #[tokio::test]
    async fn a_tag_rule_protects_its_own_preserve_tags() {
        // The protection is declared on the `tag` rule itself, not on an `edit`
        // rule: a `**` grant may add tags but never strip a pinned one.
        let fixture = tag_fixture(AccessPolicy {
            tag: vec![AccessRule {
                allow: Some(AccessMatcher {
                    tag_patterns: vec!["**".to_string()],
                    ..AccessMatcher::default()
                }),
                preserve_tags: vec!["pinned".to_string()],
                ..AccessRule::default()
            }],
            edit: Vec::new(),
            ..tag_policy()
        })
        .await;
        add_file(
            &fixture,
            "Notes/Pinned.md",
            "---\ntags:\n  - pinned\n---\n\nPinned\n",
        )
        .await;
        let revision = revision_of(&fixture, "Notes/Pinned.md").await;

        let error = fixture
            .service
            .update_vault_file_tags(
                &fixture.auth,
                tag_request("Notes/Pinned.md", &[], &["pinned"], Some(&revision)),
            )
            .await
            .expect_err("the tag rule protects pinned");
        assert!(
            matches!(
                error,
                ServiceError::Write(WriteError::PolicyDenied {
                    operation: "tag",
                    ..
                })
            ),
            "{error:?}"
        );

        // Adding a different tag through the same rule still works and keeps it.
        let revision = revision_of(&fixture, "Notes/Pinned.md").await;
        fixture
            .service
            .update_vault_file_tags(
                &fixture.auth,
                tag_request("Notes/Pinned.md", &["space/work"], &[], Some(&revision)),
            )
            .await
            .expect("adding a tag is allowed");
        let content = std::fs::read_to_string(fixture.root.path().join("Notes/Pinned.md")).unwrap();
        assert!(content.contains("pinned"), "{content}");
        assert!(content.contains("space/work"), "{content}");
    }

    #[tokio::test]
    async fn canvas_tags_are_updated_in_metadata_frontmatter() {
        let fixture = tag_fixture(tag_policy()).await;
        add_file(
            &fixture,
            "Notes/Board.canvas",
            "{\n\t\"nodes\":[],\n\t\"edges\":[],\n\t\"metadata\":{\n\t\t\"frontmatter\":{\n\t\t\t\"tags\":[\n\t\t\t\t\"space/old\"\n\t\t\t]\n\t\t}\n\t}\n}",
        )
        .await;
        let revision = revision_of(&fixture, "Notes/Board.canvas").await;

        let response = fixture
            .service
            .update_vault_file_tags(
                &fixture.auth,
                tag_request(
                    "Notes/Board.canvas",
                    &["space/work"],
                    &["space/old"],
                    Some(&revision),
                ),
            )
            .await
            .expect("canvas tags");

        assert_eq!(response.tags, vec!["space/work".to_string()]);
        let content =
            std::fs::read_to_string(fixture.root.path().join("Notes/Board.canvas")).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&content).unwrap();
        assert_eq!(
            parsed["metadata"]["frontmatter"]["tags"],
            serde_json::json!(["space/work"])
        );
    }

    #[tokio::test]
    async fn new_note_tags_mark_every_created_note_and_no_write_removes_them() {
        // The context names no tags of its own: the config file marks its notes.
        let mut config = tempfile::NamedTempFile::new().unwrap();
        std::io::Write::write_all(
            &mut config,
            br#"
new_note:
  add_tags: [generated]
contexts:
  agent:
    read: [{allow: {default: true}}]
    create: [{allow: {default: true}}]
    edit: [{allow: {default: true}}]
    tag: [{allow: {tag_patterns: ["**"]}}]
"#,
        )
        .unwrap();
        let mut contexts = crate::config::AppConfig::load_from_path(config.path())
            .unwrap()
            .contexts;
        let fixture = tag_fixture(contexts.remove("agent").unwrap()).await;

        for (path, content, edited) in [
            ("Notes/New.md", "# New\n", "# Edited\n"),
            (
                "Notes/New.canvas",
                r#"{"nodes":[],"edges":[]}"#,
                r#"{"nodes":[],"edges":[]}"#,
            ),
        ] {
            let created = fixture
                .service
                .create_vault_file(
                    &fixture.auth,
                    serde_json::from_value(serde_json::json!({
                        "title": "New", "content": content, "path": path,
                    }))
                    .unwrap(),
                )
                .await
                .unwrap_or_else(|error| panic!("{path}: {error:?}"));
            let on_disk = || std::fs::read_to_string(fixture.root.path().join(path)).unwrap();
            assert!(on_disk().contains("generated"), "{path}: {}", on_disk());

            // A whole-content edit that leaves the tag out: Markdown gets it back,
            // and a canvas, which is stored verbatim, is refused.
            let revision = revision_of(&fixture, path).await;
            let edit = fixture
                .service
                .edit_vault_file(
                    &fixture.auth,
                    &created.id,
                    serde_json::from_value(serde_json::json!({
                        "content": edited, "expected_revision": revision,
                    }))
                    .unwrap(),
                )
                .await;
            assert_eq!(edit.is_ok(), path.ends_with(".md"), "{path}: {edit:?}");
            assert!(on_disk().contains("generated"), "{path}: {}", on_disk());

            let revision = revision_of(&fixture, path).await;
            fixture
                .service
                .update_vault_file_tags(
                    &fixture.auth,
                    tag_request(path, &[], &["generated"], Some(&revision)),
                )
                .await
                .expect_err("no token removes the tag");
        }

        // A note written outside the bridge stays unmarked when it is edited.
        let path = "Notes/Inbox/Note.md";
        let revision = revision_of(&fixture, path).await;
        fixture
            .service
            .edit_vault_file(
                &fixture.auth,
                &crate::model::NoteId::new(path),
                serde_json::from_value(serde_json::json!({
                    "content": "# Mine\n", "expected_revision": revision,
                }))
                .unwrap(),
            )
            .await
            .expect("edit");
        let content = std::fs::read_to_string(fixture.root.path().join(path)).unwrap();
        assert!(content.contains("# Mine"), "{content}");
        assert!(!content.contains("generated"), "{content}");
    }

    fn batch_item(json: serde_json::Value) -> crate::batch_api::VaultChangeItem {
        serde_json::from_value(json).expect("item parses")
    }

    fn batch_request(
        items: Vec<crate::batch_api::VaultChangeItem>,
    ) -> crate::batch_api::ApplyVaultChangesRequest {
        crate::batch_api::ApplyVaultChangesRequest {
            dry_run: false,
            items,
        }
    }

    #[tokio::test]
    async fn a_batch_applies_every_item_kind_in_one_call() {
        // The batch grants no right of its own, so this context needs every
        // right a single item kind has.
        let mut policy = move_and_edit_policy_with_tags();
        policy.delete = vec![AccessRule::allow(AccessMatcher::allow_all())];
        let fixture = fixture(policy).await;
        add_file(&fixture, "Notes/Inbox/Note.md", "# Note\n").await;
        add_file(&fixture, "Notes/Inbox/Move.md", "# Move\n").await;
        add_file(&fixture, "Notes/Inbox/Rename.md", "# Rename\n").await;
        add_file(&fixture, "Areas/Project/Inner.md", "# Inner\n").await;
        add_file(&fixture, "Notes/Old.md", "# Old\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Archive")).unwrap();
        std::fs::create_dir_all(fixture.root.path().join("Sources/Sub")).unwrap();
        std::fs::create_dir_all(fixture.root.path().join("Trash")).unwrap();
        let revision = revision_of(&fixture, "Notes/Inbox/Note.md").await;
        let old_revision = revision_of(&fixture, "Notes/Old.md").await;

        let response = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                batch_request(vec![
                    batch_item(serde_json::json!({"op": "create_folder", "path": "Areas/New"})),
                    batch_item(serde_json::json!({"op": "delete_folder", "path": "Trash"})),
                    batch_item(serde_json::json!({
                        "op": "update_tags",
                        "id": "Notes/Inbox/Note.md",
                        "add": ["space/work"],
                        "expected_revision": revision,
                    })),
                    batch_item(serde_json::json!({
                        "op": "move_file",
                        "id": "Notes/Inbox/Move.md",
                        "to_folder": "Areas/New",
                    })),
                    batch_item(serde_json::json!({
                        "op": "rename_file",
                        "id": "Notes/Inbox/Rename.md",
                        "name": "Renamed",
                    })),
                    batch_item(serde_json::json!({
                        "op": "rename_folder",
                        "path": "Areas/Project",
                        "name": "Programme",
                    })),
                    batch_item(serde_json::json!({
                        "op": "move_folder",
                        "path": "Sources/Sub",
                        "parent": "Archive",
                    })),
                    batch_item(serde_json::json!({
                        "op": "write_file",
                        "path": "Areas/New/config.json",
                        "content": "{\"v\":1}\n",
                    })),
                    batch_item(serde_json::json!({
                        "op": "delete_file",
                        "id": "Notes/Old.md",
                        "expected_revision": old_revision,
                    })),
                ]),
            )
            .await
            .expect("batch");

        assert_eq!(response.status, "applied");
        assert_eq!(response.items_applied, 9);
        assert_eq!(response.summary.added_tags.get("space/work"), Some(&1));
        assert_eq!(
            response.summary.destination_folders.get("Areas/New"),
            Some(&1)
        );
        assert_eq!(response.commit_trailers.len(), 2);
        assert_eq!(response.commit_trailers[1].key, "Obts-Batch");
        assert_eq!(response.commit_trailers[1].value, response.batch_id);

        assert!(fixture.root.path().join("Areas/New").is_dir());
        assert!(!fixture.root.path().join("Trash").exists());
        assert!(fixture.root.path().join("Areas/New/Move.md").exists());
        assert!(fixture.root.path().join("Archive/Sub").is_dir());
        assert!(!fixture.root.path().join("Sources/Sub").exists());
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Areas/New/config.json")).unwrap(),
            "{\"v\":1}\n"
        );
        assert!(!fixture.root.path().join("Notes/Old.md").exists());
        assert!(fixture.root.path().join("Notes/Inbox/Renamed.md").exists());
        assert!(
            fixture
                .root
                .path()
                .join("Areas/Programme/Inner.md")
                .exists()
        );
        assert!(!fixture.root.path().join("Areas/Project").exists());
        let note =
            std::fs::read_to_string(fixture.root.path().join("Notes/Inbox/Note.md")).unwrap();
        assert!(note.contains("space/work"), "{note}");
        assert!(note.ends_with("# Note\n"), "{note}");
    }

    #[tokio::test]
    async fn a_dry_run_validates_and_applies_nothing() {
        let fixture = fixture(move_and_edit_policy_with_tags()).await;
        add_file(&fixture, "Notes/Inbox/Note.md", "# Note\n").await;
        add_file(&fixture, "Notes/Other.md", "# Other\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();
        let revision = revision_of(&fixture, "Notes/Inbox/Note.md").await;

        let response = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                crate::batch_api::ApplyVaultChangesRequest {
                    dry_run: true,
                    items: vec![
                        batch_item(serde_json::json!({
                            "op": "update_tags",
                            "id": "Notes/Inbox/Note.md",
                            "add": ["space/work"],
                            "expected_revision": revision,
                        })),
                        batch_item(serde_json::json!({
                            "op": "move_file",
                            "id": "Notes/Other.md",
                            "to_folder": "Areas",
                        })),
                    ],
                },
            )
            .await
            .expect("dry run");

        assert!(response.dry_run);
        assert_eq!(response.status, "validated");
        assert_eq!(response.summary.added_tags.get("space/work"), Some(&1));
        assert_eq!(response.summary.destination_folders.get("Areas"), Some(&1));
        assert_eq!(
            response.summary.readable_files,
            vec!["Notes/Inbox/Note.md".to_string()]
        );
        // Nothing was written.
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Notes/Inbox/Note.md")).unwrap(),
            "# Note\n"
        );
        assert!(fixture.root.path().join("Notes/Other.md").exists());
        assert!(!fixture.root.path().join("Areas/Other.md").exists());
    }

    #[tokio::test]
    async fn one_failing_item_fails_the_batch_and_applies_nothing() {
        let fixture = fixture(move_and_edit_policy_with_tags()).await;
        add_file(&fixture, "Notes/Inbox/Note.md", "# Note\n").await;
        add_file(&fixture, "Notes/Other.md", "# Other\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();

        let error = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                batch_request(vec![
                    batch_item(serde_json::json!({"op": "create_folder", "path": "Areas/New"})),
                    batch_item(serde_json::json!({
                        "op": "move_file",
                        "id": "Notes/Other.md",
                        "to_folder": "Missing",
                    })),
                ]),
            )
            .await
            .expect_err("the second item fails");
        let message = format!("{error:?}");
        assert!(message.contains("move_file"), "{message}");
        assert!(message.contains("Missing"), "{message}");
        // The first item was planned but nothing was applied.
        assert!(!fixture.root.path().join("Areas/New").exists());
        assert!(fixture.root.path().join("Notes/Other.md").exists());
    }

    #[tokio::test]
    async fn every_failing_item_is_reported_and_nothing_is_applied() {
        let fixture = fixture(move_and_edit_policy_with_tags()).await;
        add_file(&fixture, "Notes/Inbox/Note.md", "# Note\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();

        let error = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                batch_request(vec![
                    batch_item(serde_json::json!({"op": "create_folder", "path": "Areas/New"})),
                    batch_item(serde_json::json!({
                        "op": "move_file",
                        "id": "Notes/Inbox/Note.md",
                        "to_folder": "Missing",
                    })),
                    batch_item(serde_json::json!({
                        "op": "rename_file",
                        "id": "Notes/Inbox/Note.md",
                        "name": "bad/name",
                    })),
                ]),
            )
            .await
            .expect_err("two items fail");
        let summary = error.to_string();
        assert!(summary.contains("2 batch item(s) failed"), "{summary}");
        let detail = format!("{error:?}");
        assert!(detail.contains("move_file"), "{detail}");
        assert!(detail.contains("rename_file"), "{detail}");
        assert!(!fixture.root.path().join("Areas/New").exists());
    }

    #[tokio::test]
    async fn a_mid_apply_failure_rolls_back_to_the_original_bytes() {
        let fixture = fixture(move_and_edit_policy_with_tags()).await;
        add_file(&fixture, "Notes/Inbox/Note.md", "# Note\n").await;
        add_file(&fixture, "Notes/Other.md", "See [[Notes/Inbox/Note]].\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();
        let before: Vec<(String, Vec<u8>)> = ["Notes/Inbox/Note.md", "Notes/Other.md"]
            .iter()
            .map(|path| {
                (
                    path.to_string(),
                    std::fs::read(fixture.root.path().join(path)).unwrap(),
                )
            })
            .collect();

        // A batch rename of a folder that contains an unsupported file is
        // refused up front, so force a genuine mid-apply failure instead: the
        // destination file is created by another writer between planning and
        // the write, which the create-if-absent seam rejects.
        let plan = crate::relocation::plan_relocation(
            &fixture.store,
            &fixture.auth,
            &fixture.source,
            crate::links::RenameMap::from([(
                "Notes/Inbox/Note.md".to_string(),
                "Areas/Note.md".to_string(),
            )]),
            &std::collections::BTreeMap::new(),
            &std::collections::BTreeSet::new(),
        )
        .await
        .expect("plan");
        // Occupy the destination after planning, then apply with the same plan.
        std::fs::write(fixture.root.path().join("Areas/Note.md"), "occupied\n").unwrap();
        let mut batch = crate::batch::VaultWriteBatch::new();
        let applied = crate::relocation::apply_relocation(&plan, &mut batch, &fixture.source).await;
        assert!(
            applied.is_err(),
            "the occupied destination must fail the apply"
        );
        batch.rollback(&fixture.source).await.expect("rollback");

        for (path, bytes) in before {
            assert_eq!(
                std::fs::read(fixture.root.path().join(&path)).unwrap(),
                bytes,
                "{path} must be byte-identical after rollback"
            );
        }
        // The file that occupied the destination was there before the batch, so
        // the rollback must leave it exactly as it was.
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Areas/Note.md")).unwrap(),
            "occupied\n"
        );
    }

    #[tokio::test]
    async fn a_stale_item_revision_fails_the_batch() {
        let fixture = fixture(move_and_edit_policy_with_tags()).await;
        add_file(&fixture, "Notes/Inbox/Note.md", "# Note\n").await;
        let error = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                batch_request(vec![batch_item(serde_json::json!({
                    "op": "update_tags",
                    "id": "Notes/Inbox/Note.md",
                    "add": ["space/work"],
                    "expected_revision": "v1:sha256:0000",
                }))]),
            )
            .await
            .expect_err("stale revision");
        assert!(
            matches!(error, ServiceError::Write(WriteError::RevisionMismatch)),
            "{error:?}"
        );
    }

    #[tokio::test]
    async fn a_batch_above_the_configured_maximum_is_refused() {
        let fixture = fixture(move_and_edit_policy_with_tags()).await;
        let items = (0..201)
            .map(|index| {
                batch_item(
                    serde_json::json!({"op": "create_folder", "path": format!("Areas/{index}")}),
                )
            })
            .collect::<Vec<_>>();
        let error = fixture
            .service
            .apply_vault_changes(&fixture.auth, batch_request(items))
            .await
            .expect_err("over the limit");
        let message = format!("{error:?}");
        assert!(
            message.contains("above the configured maximum"),
            "{message}"
        );
    }

    #[tokio::test]
    async fn a_batch_rewrites_links_and_counts_unreadable_files() {
        let fixture = fixture(AccessPolicy {
            read: vec![
                AccessRule::deny(AccessMatcher {
                    path_prefix: Some("Private".to_string()),
                    ..Default::default()
                }),
                AccessRule::allow(AccessMatcher::allow_all()),
            ],
            r#move: vec![AccessRule::allow(AccessMatcher::allow_all())],
            ..move_and_edit_policy_with_tags()
        })
        .await;
        add_file(&fixture, "Notes/Alpha.md", "# Alpha\n").await;
        add_file(&fixture, "Notes/Index.md", "See [[Notes/Alpha]].\n").await;
        add_file(&fixture, "Private/Secret.md", "Also [[Notes/Alpha]].\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();

        let response = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                batch_request(vec![batch_item(serde_json::json!({
                    "op": "move_file",
                    "id": "Notes/Alpha.md",
                    "to_folder": "Areas",
                }))]),
            )
            .await
            .expect("batch move");

        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Notes/Index.md")).unwrap(),
            "See [[Areas/Alpha]].\n"
        );
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Private/Secret.md")).unwrap(),
            "Also [[Areas/Alpha]].\n"
        );
        assert_eq!(response.rewritten, vec!["Notes/Index.md".to_string()]);
        assert_eq!(response.rewritten_unreadable_count, 1);
    }

    #[tokio::test]
    async fn move_works_on_a_readable_file_without_edit_rights() {
        let fixture = fixture(AccessPolicy {
            r#move: vec![AccessRule::allow(AccessMatcher::allow_all())],
            ..readable_only()
        })
        .await;
        add_file(&fixture, "Notes/Inbox/Note.md", "# Note\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Areas/Project")).unwrap();

        let response = fixture
            .service
            .move_vault_file(
                &fixture.auth,
                MoveVaultFileRequest {
                    id: "Notes/Inbox/Note.md".to_string(),
                    to_folder: "Areas/Project".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect("a readable file may be moved without edit rights");

        assert_eq!(response.id.as_str(), "Areas/Project/Note.md");
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Areas/Project/Note.md")).unwrap(),
            "# Note\n"
        );
        assert!(!fixture.root.path().join("Notes/Inbox/Note.md").exists());
    }

    #[tokio::test]
    async fn rename_needs_its_own_right_and_edit_does_not_imply_it() {
        // `edit` and `move` together still do not grant a rename.
        let edit_and_move = fixture(AccessPolicy {
            edit: vec![AccessRule::allow(AccessMatcher::allow_all())],
            r#move: vec![AccessRule::allow(AccessMatcher::allow_all())],
            ..readable_only()
        })
        .await;
        add_file(&edit_and_move, "Notes/Inbox/Note.md", "# Note\n").await;

        let error = edit_and_move
            .service
            .rename_vault_file(
                &edit_and_move.auth,
                RenameVaultFileRequest {
                    id: "Notes/Inbox/Note.md".to_string(),
                    name: "Renamed".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect_err("edit does not imply rename");
        assert!(
            matches!(
                error,
                ServiceError::Write(WriteError::PolicyDenied {
                    operation: "rename",
                    ..
                })
            ),
            "{error:?}"
        );
        assert!(
            edit_and_move
                .root
                .path()
                .join("Notes/Inbox/Note.md")
                .exists()
        );

        // `rename` alone is enough, without `edit`.
        let rename_only = fixture(AccessPolicy {
            rename: vec![AccessRule::allow(AccessMatcher::allow_all())],
            ..readable_only()
        })
        .await;
        add_file(&rename_only, "Notes/Inbox/Note.md", "# Note\n").await;
        let renamed = rename_only
            .service
            .rename_vault_file(
                &rename_only.auth,
                RenameVaultFileRequest {
                    id: "Notes/Inbox/Note.md".to_string(),
                    name: "Renamed".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect("the rename right alone renames");
        assert_eq!(renamed.id.as_str(), "Notes/Inbox/Renamed.md");
    }

    #[tokio::test]
    async fn a_rename_deny_rule_refuses_alone_and_inside_a_batch() {
        let fixture = fixture(AccessPolicy {
            rename: vec![
                AccessRule::deny(AccessMatcher {
                    path_prefix: Some("Notes/Locked".to_string()),
                    ..Default::default()
                }),
                AccessRule::allow(AccessMatcher::allow_all()),
            ],
            // `edit` everywhere does not override a rename deny rule.
            edit: vec![AccessRule::allow(AccessMatcher::allow_all())],
            ..readable_only()
        })
        .await;
        add_file(&fixture, "Notes/Open.md", "# Open\n").await;
        add_file(&fixture, "Notes/Locked/Kept.md", "# Kept\n").await;

        let error = fixture
            .service
            .rename_vault_file(
                &fixture.auth,
                RenameVaultFileRequest {
                    id: "Notes/Locked/Kept.md".to_string(),
                    name: "Renamed".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect_err("the deny rule wins");
        assert!(
            matches!(
                error,
                ServiceError::Write(WriteError::PolicyDenied {
                    operation: "rename",
                    ..
                })
            ),
            "{error:?}"
        );

        // One allowed and one refused rename: the batch applies neither.
        let error = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                batch_request(vec![
                    batch_item(serde_json::json!({
                        "op": "rename_file",
                        "id": "Notes/Open.md",
                        "name": "Opened",
                    })),
                    batch_item(serde_json::json!({
                        "op": "rename_file",
                        "id": "Notes/Locked/Kept.md",
                        "name": "Renamed",
                    })),
                ]),
            )
            .await
            .expect_err("one refused item refuses the batch");
        let detail = format!("{error:?}");
        assert!(detail.contains("rename denied"), "{detail}");
        assert!(fixture.root.path().join("Notes/Open.md").exists());
        assert!(!fixture.root.path().join("Notes/Opened.md").exists());
        assert!(fixture.root.path().join("Notes/Locked/Kept.md").exists());
    }

    #[tokio::test]
    async fn rename_keeps_the_folder_and_preserves_the_extension() {
        let fixture = fixture(move_and_edit_policy()).await;
        add_file(&fixture, "Notes/Inbox/draft.md", "# Draft\n").await;

        let response = fixture
            .service
            .rename_vault_file(
                &fixture.auth,
                RenameVaultFileRequest {
                    id: "Notes/Inbox/draft.md".to_string(),
                    name: "Inbox plan".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect("rename");

        assert_eq!(response.id.as_str(), "Notes/Inbox/Inbox plan.md");
        assert_eq!(response.status, "renamed");
        assert!(!fixture.root.path().join("Notes/Inbox/draft.md").exists());
    }

    #[tokio::test]
    async fn move_refuses_a_missing_destination_folder_and_a_collision() {
        let fixture = fixture(move_and_edit_policy()).await;
        add_file(&fixture, "Notes/Note.md", "# Note\n").await;
        add_file(&fixture, "Areas/Note.md", "# Other\n").await;

        let missing = fixture
            .service
            .move_vault_file(
                &fixture.auth,
                MoveVaultFileRequest {
                    id: "Notes/Note.md".to_string(),
                    to_folder: "Missing".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect_err("missing folder");
        assert!(matches!(
            missing,
            ServiceError::Write(WriteError::InvalidUpdate { .. })
        ));

        let collision = fixture
            .service
            .move_vault_file(
                &fixture.auth,
                MoveVaultFileRequest {
                    id: "Notes/Note.md".to_string(),
                    to_folder: "Areas".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect_err("collision");
        assert!(matches!(
            collision,
            ServiceError::Write(WriteError::AlreadyExists { .. })
        ));
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Notes/Note.md")).unwrap(),
            "# Note\n"
        );
    }

    #[tokio::test]
    async fn a_move_onto_a_case_variant_is_refused() {
        let fixture = fixture(move_and_edit_policy()).await;
        add_file(&fixture, "Notes/Note.md", "# Existing\n").await;
        add_file(&fixture, "Notes/Other.md", "[[Notes/Note]]\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Notes/Lower")).unwrap();

        // `Other.md` renamed to `note` collides with the existing `Note.md` once
        // case is folded, before anything is written.
        let error = fixture
            .service
            .rename_vault_file(
                &fixture.auth,
                crate::service::RenameVaultFileRequest {
                    id: "Notes/Other.md".to_string(),
                    name: "note".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect_err("case-folded collision");
        assert!(
            matches!(error, ServiceError::Write(WriteError::AlreadyExists { .. })),
            "{error:?}"
        );
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Notes/Note.md")).unwrap(),
            "# Existing\n"
        );
        assert!(fixture.root.path().join("Notes/Other.md").exists());

        // A case-only rename of the file itself is not a collision.
        fixture
            .service
            .rename_vault_file(
                &fixture.auth,
                crate::service::RenameVaultFileRequest {
                    id: "Notes/Other.md".to_string(),
                    name: "other".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect("a case-only rename of the same file is allowed");
    }

    #[tokio::test]
    async fn two_batch_destinations_that_fold_together_are_refused() {
        let fixture = fixture(move_and_edit_policy()).await;
        add_file(&fixture, "Notes/Alpha.md", "# Alpha\n").await;
        add_file(&fixture, "Notes/Beta.md", "# Beta\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();

        let error = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                batch_request(vec![
                    batch_item(serde_json::json!({
                        "op": "rename_file",
                        "id": "Notes/Alpha.md",
                        "name": "Shared",
                    })),
                    batch_item(serde_json::json!({
                        "op": "rename_file",
                        "id": "Notes/Beta.md",
                        "name": "shared",
                    })),
                ]),
            )
            .await
            .expect_err("the two destinations fold together");
        assert!(format!("{error:?}").contains("AlreadyExists"), "{error:?}");
        assert!(fixture.root.path().join("Notes/Alpha.md").exists());
        assert!(fixture.root.path().join("Notes/Beta.md").exists());
        assert!(!fixture.root.path().join("Notes/Shared.md").exists());
    }

    #[tokio::test]
    async fn relocation_plans_rewrites_for_encoded_and_angle_bracket_links() {
        // The planner's candidate prefilter must not skip a file whose only
        // reference to the moved path is percent-encoded.
        let fixture = fixture(move_and_edit_policy()).await;
        add_file(&fixture, "dir/Q: what?.md", "# Alpha\n").await;
        add_file(
            &fixture,
            "dir/index.md",
            "[a](Q%3A%20what%3F.md)\n[b](</dir/Q: what?.md#Top>)\n[[Q: what?]]\n",
        )
        .await;

        let plan = crate::relocation::plan_relocation(
            &fixture.store,
            &fixture.auth,
            &fixture.source,
            crate::links::RenameMap::from([(
                "dir/Q: what?.md".to_string(),
                "dir/Q - what.md".to_string(),
            )]),
            &std::collections::BTreeMap::new(),
            &std::collections::BTreeSet::new(),
        )
        .await
        .expect("plan");

        let update = plan
            .updates
            .iter()
            .find(|update| update.path == "dir/index.md")
            .expect("the linking file must be planned for rewrite");
        assert_eq!(
            update.content,
            // The wikilink was a suffix-form reference and stays the shortest
            // form that still resolves after the rename.
            "[a](Q%20-%20what.md)\n[b](</dir/Q - what.md#Top>)\n[[Q - what]]\n"
        );
        let create = plan
            .creates
            .iter()
            .find(|create| create.path == "dir/Q - what.md")
            .expect("the renamed file is created at its new path");
        assert_eq!(create.content, "# Alpha\n");
    }

    #[tokio::test]
    async fn move_rewrites_links_everywhere_including_unreadable_files() {
        let fixture = fixture(AccessPolicy {
            read: vec![
                AccessRule::deny(AccessMatcher {
                    path_prefix: Some("Private".to_string()),
                    ..Default::default()
                }),
                AccessRule::allow(AccessMatcher::allow_all()),
            ],
            r#move: vec![AccessRule::allow(AccessMatcher::allow_all())],
            folders: crate::authorization::FolderPolicy {
                create: vec![AccessRule::allow(AccessMatcher::allow_all())],
                ..Default::default()
            },
            ..AccessPolicy::default()
        })
        .await;
        add_file(&fixture, "Notes/Alpha.md", "# Alpha\n").await;
        add_file(
            &fixture,
            "Notes/Index.md",
            "See [[Notes/Alpha]] and [x](../Notes/Alpha.md).\n",
        )
        .await;
        add_file(&fixture, "Private/Secret.md", "Also [[Notes/Alpha]].\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();

        let response = fixture
            .service
            .move_vault_file(
                &fixture.auth,
                MoveVaultFileRequest {
                    id: "Notes/Alpha.md".to_string(),
                    to_folder: "Areas".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect("move");

        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Notes/Index.md")).unwrap(),
            "See [[Areas/Alpha]] and [x](../Areas/Alpha.md).\n"
        );
        assert_eq!(response.rewritten, vec!["Notes/Index.md".to_string()]);
        // The unreadable file is rewritten, but disclosed only as a count.
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Private/Secret.md")).unwrap(),
            "Also [[Areas/Alpha]].\n"
        );
        assert_eq!(response.rewritten_unreadable_count, 1);
    }

    #[tokio::test]
    async fn canvas_files_move_and_rewrite_references() {
        let fixture = fixture(move_and_edit_policy()).await;
        let canvas = |file: &str| {
            format!(
                "{{\n\t\"nodes\":[\n\t\t{{\"id\":\"n1\",\"type\":\"file\",\"file\":\"{file}\",\"x\":0,\"y\":0,\"width\":400,\"height\":400}}\n\t],\n\t\"edges\":[]\n}}"
            )
        };
        add_file(&fixture, "Notes/Note?.md", "# Note\n").await;
        add_file(&fixture, "Notes/Board.canvas", &canvas("Notes/Note?.md")).await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();

        let response = fixture
            .service
            .move_vault_file(
                &fixture.auth,
                MoveVaultFileRequest {
                    id: "Notes/Note?.md".to_string(),
                    to_folder: "Areas".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect("canvas move");

        assert_eq!(response.id.as_str(), "Areas/Note?.md");
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Notes/Board.canvas")).unwrap(),
            canvas("Areas/Note?.md")
        );
    }

    #[tokio::test]
    async fn folder_create_uses_depth_rules_and_refuses_top_level() {
        let fixture = fixture(AccessPolicy {
            folders: crate::authorization::FolderPolicy {
                create: vec![AccessRule::allow(AccessMatcher {
                    min_depth: Some(2),
                    ..Default::default()
                })],
                ..Default::default()
            },
            ..AccessPolicy::default()
        })
        .await;

        let refused = fixture
            .service
            .create_vault_folder(
                &fixture.auth,
                CreateVaultFolderRequest {
                    path: "Projects".to_string(),
                },
            )
            .await
            .expect_err("a top-level folder is refused by min_depth");
        assert!(matches!(
            refused,
            ServiceError::Write(WriteError::PolicyDenied {
                operation: "folders:create",
                ..
            })
        ));

        std::fs::create_dir_all(fixture.root.path().join("Projects")).unwrap();
        let created = fixture
            .service
            .create_vault_folder(
                &fixture.auth,
                CreateVaultFolderRequest {
                    path: "Projects/2026".to_string(),
                },
            )
            .await
            .expect("a subfolder is allowed");
        assert_eq!(created.status, "created");
        assert!(fixture.root.path().join("Projects/2026").is_dir());
    }

    #[tokio::test]
    async fn a_created_folder_is_usable_as_a_move_destination_and_for_create() {
        let fixture = fixture(move_and_edit_policy()).await;
        add_file(&fixture, "Notes/Note.md", "# Note\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();
        fixture
            .service
            .create_vault_folder(
                &fixture.auth,
                CreateVaultFolderRequest {
                    path: "Areas/Project".to_string(),
                },
            )
            .await
            .expect("create folder");

        let moved = fixture
            .service
            .move_vault_file(
                &fixture.auth,
                MoveVaultFileRequest {
                    id: "Notes/Note.md".to_string(),
                    to_folder: "Areas/Project".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect("move into the created folder");
        assert_eq!(moved.id.as_str(), "Areas/Project/Note.md");

        let created = fixture
            .service
            .create_vault_file(
                &fixture.auth,
                NewNoteRequest {
                    path: None,
                    content_encoding: Default::default(),
                    title: "From agent".to_string(),
                    content: "# New\n".to_string(),
                    template_id: None,
                    file_type: NewNoteFileType::Md,
                    folder: Some("Areas/Project".to_string()),
                },
            )
            .await
            .expect("create in the created folder");
        assert!(created.id.as_str().starts_with("Areas/Project/"));
    }

    #[tokio::test]
    async fn create_in_a_missing_folder_is_refused() {
        let fixture = fixture(move_and_edit_policy()).await;
        let error = fixture
            .service
            .create_vault_file(
                &fixture.auth,
                NewNoteRequest {
                    path: None,
                    content_encoding: Default::default(),
                    title: "Note".to_string(),
                    content: "# New\n".to_string(),
                    template_id: None,
                    file_type: NewNoteFileType::Md,
                    folder: Some("Missing".to_string()),
                },
            )
            .await
            .expect_err("the folder must exist");
        assert!(
            matches!(
                error,
                ServiceError::Write(WriteError::InvalidUpdate { .. })
                    | ServiceError::Write(WriteError::PathNotAllowed { .. })
            ),
            "{error:?}"
        );
    }

    #[tokio::test]
    async fn folder_delete_refuses_a_folder_with_content() {
        let fixture = fixture(move_and_edit_policy()).await;
        add_file(&fixture, "Areas/Project/Note.md", "# Note\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Areas/Empty")).unwrap();

        let refused = fixture
            .service
            .delete_vault_folder(&fixture.auth, "Areas/Project")
            .await
            .expect_err("a folder with a file is not empty");
        assert!(matches!(
            refused,
            ServiceError::Write(WriteError::InvalidUpdate { .. })
        ));

        fixture
            .service
            .delete_vault_folder(&fixture.auth, "Areas/Empty")
            .await
            .expect("an empty folder is deleted");
        assert!(!fixture.root.path().join("Areas/Empty").exists());
    }

    #[tokio::test]
    async fn folder_rename_moves_every_file_and_rewrites_links() {
        let fixture = fixture(move_and_edit_policy()).await;
        add_file(&fixture, "Areas/Project/Note.md", "# Note\n").await;
        add_file(&fixture, "Areas/Project/Deep/Idea.md", "Up: [[../Note]]\n").await;
        add_file(&fixture, "Notes/Index.md", "Link [[Areas/Project/Note]].\n").await;

        let response = fixture
            .service
            .rename_vault_folder(
                &fixture.auth,
                RenameVaultFolderRequest {
                    path: "Areas/Project".to_string(),
                    name: "Programme".to_string(),
                },
            )
            .await
            .expect("folder rename");

        assert_eq!(response.path, "Areas/Programme");
        assert!(fixture.root.path().join("Areas/Programme/Note.md").exists());
        assert!(
            fixture
                .root
                .path()
                .join("Areas/Programme/Deep/Idea.md")
                .exists()
        );
        assert!(!fixture.root.path().join("Areas/Project").exists());
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Notes/Index.md")).unwrap(),
            "Link [[Areas/Programme/Note]].\n"
        );
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Areas/Programme/Deep/Idea.md"))
                .unwrap(),
            "Up: [[../Note]]\n"
        );
    }

    #[tokio::test]
    async fn folder_move_refuses_when_the_destination_rules_fail() {
        let fixture = fixture(AccessPolicy {
            read: vec![AccessRule::allow(AccessMatcher::allow_all())],
            folders: crate::authorization::FolderPolicy {
                r#move: vec![
                    AccessRule::deny(AccessMatcher {
                        path_prefix: Some("Archive".to_string()),
                        ..Default::default()
                    }),
                    AccessRule::allow(AccessMatcher::allow_all()),
                ],
                ..Default::default()
            },
            ..AccessPolicy::default()
        })
        .await;
        add_file(&fixture, "Areas/Project/Note.md", "# Note\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Archive")).unwrap();

        let error = fixture
            .service
            .move_vault_folder(
                &fixture.auth,
                MoveVaultFolderRequest {
                    path: "Areas/Project".to_string(),
                    parent: "Archive".to_string(),
                },
            )
            .await
            .expect_err("the destination rule denies the move");
        assert!(matches!(
            error,
            ServiceError::Write(WriteError::PolicyDenied {
                operation: "folders:move",
                ..
            })
        ));
        assert!(fixture.root.path().join("Areas/Project/Note.md").exists());
    }

    #[tokio::test]
    async fn folder_rename_is_refused_without_naming_an_unreadable_file() {
        let fixture = fixture(AccessPolicy {
            read: vec![
                AccessRule::deny(AccessMatcher {
                    path_prefix: Some("Areas/Project/Private".to_string()),
                    ..Default::default()
                }),
                AccessRule::allow(AccessMatcher::allow_all()),
            ],
            r#move: vec![AccessRule::allow(AccessMatcher::allow_all())],
            folders: crate::authorization::FolderPolicy {
                rename: vec![AccessRule::allow(AccessMatcher::allow_all())],
                ..Default::default()
            },
            ..AccessPolicy::default()
        })
        .await;
        add_file(&fixture, "Areas/Project/Note.md", "# Note\n").await;
        add_file(&fixture, "Areas/Project/Private/Hidden.md", "# Hidden\n").await;

        let error = fixture
            .service
            .rename_vault_folder(
                &fixture.auth,
                RenameVaultFolderRequest {
                    path: "Areas/Project".to_string(),
                    name: "Programme".to_string(),
                },
            )
            .await
            .expect_err("an unreadable file inside refuses the rename");
        let message = format!("{error:?}");
        assert!(!message.contains("Hidden.md"), "{message}");
        assert!(matches!(
            error,
            ServiceError::Write(WriteError::PolicyDenied { .. })
        ));
        assert!(fixture.root.path().join("Areas/Project/Note.md").exists());
    }

    const MOVED_UID: &str = "01JF8Z3T9K4Q7X2V6MB1NC5RTC";
    const LINKED_UID: &str = "01JF8Z3T9K4Q7X2V6MB1NC5RTD";

    /// A note whose frontmatter carries a uid, so surfaces can name it by it.
    fn noting(uid: &str, body: &str) -> String {
        format!("---\nuid: {uid}\n---\n\n{body}")
    }

    fn uid_link(uid: &str) -> String {
        format!("obsidian://obts?uid={uid}")
    }

    /// Every reference form that selects part of a file: the whole-line form the
    /// bridge has always read, the exact character range, canvas node text, and a
    /// character range on a path spelled with a redundant separator and a `.`
    /// segment, which names the same file as the spellings around it.
    fn selection_links(uid: &str, spelled_path: &str) -> Vec<String> {
        vec![
            format!("obsidian://obts?uid={uid}&lines=1-2"),
            format!("obsidian://obts?uid={uid}&lines=1:1-2:3"),
            format!("obsidian://obts?uid={uid}&nodes=card&lines=1"),
            format!("obsidian://obts?path={spelled_path}&lines=1:1-2:3"),
        ]
    }

    #[tokio::test]
    async fn move_and_rename_accept_a_uid_and_a_link() {
        let fixture = fixture(move_and_edit_policy()).await;
        add_file(
            &fixture,
            "Notes/Inbox/ByUid.md",
            &noting(MOVED_UID, "# By uid\n"),
        )
        .await;
        add_file(
            &fixture,
            "Notes/Inbox/ByLink.md",
            &noting(LINKED_UID, "# By link\n"),
        )
        .await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();

        let moved = fixture
            .service
            .move_vault_file(
                &fixture.auth,
                MoveVaultFileRequest {
                    id: MOVED_UID.to_string(),
                    to_folder: "Areas".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect("a uid names the file to move");
        assert_eq!(moved.id.as_str(), "Areas/ByUid.md");
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Areas/ByUid.md")).unwrap(),
            noting(MOVED_UID, "# By uid\n")
        );

        let renamed = fixture
            .service
            .rename_vault_file(
                &fixture.auth,
                RenameVaultFileRequest {
                    id: uid_link(LINKED_UID),
                    name: "Renamed by link".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect("a reference names the file to rename");
        assert_eq!(renamed.id.as_str(), "Notes/Inbox/Renamed by link.md");
        assert!(!fixture.root.path().join("Notes/Inbox/ByLink.md").exists());
        assert!(!fixture.root.path().join("Notes/Inbox/ByUid.md").exists());
    }

    #[tokio::test]
    async fn update_tags_accepts_a_uid_and_a_link() {
        let fixture = tag_fixture(tag_policy()).await;
        add_file(
            &fixture,
            "Notes/ByUid.md",
            &noting(MOVED_UID, "Tagged by uid\n"),
        )
        .await;
        add_file(
            &fixture,
            "Notes/ByLink.md",
            &noting(LINKED_UID, "Tagged by link\n"),
        )
        .await;

        let revision = revision_of(&fixture, "Notes/ByUid.md").await;
        let by_uid = fixture
            .service
            .update_vault_file_tags(
                &fixture.auth,
                tag_request(MOVED_UID, &["space/work"], &[], Some(&revision)),
            )
            .await
            .expect("a uid names the file to retag");
        assert_eq!(by_uid.id.as_str(), "Notes/ByUid.md");
        assert_eq!(by_uid.tags, vec!["space/work".to_string()]);

        let revision = revision_of(&fixture, "Notes/ByLink.md").await;
        let by_link = fixture
            .service
            .update_vault_file_tags(
                &fixture.auth,
                tag_request(&uid_link(LINKED_UID), &["space/work"], &[], Some(&revision)),
            )
            .await
            .expect("a reference names the file to retag");
        assert_eq!(by_link.id.as_str(), "Notes/ByLink.md");
        let content = std::fs::read_to_string(fixture.root.path().join("Notes/ByLink.md")).unwrap();
        assert!(content.contains("  - space/work"), "{content}");
    }

    #[tokio::test]
    async fn a_selection_less_uid_still_needs_the_write_right() {
        let fixture = fixture(readable_only()).await;
        add_file(
            &fixture,
            "Notes/Locked.md",
            &noting(MOVED_UID, "# Locked\n"),
        )
        .await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();

        let error = fixture
            .service
            .move_vault_file(
                &fixture.auth,
                MoveVaultFileRequest {
                    id: MOVED_UID.to_string(),
                    to_folder: "Areas".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect_err("a uid inherits the move right of the file it names");
        assert!(
            matches!(
                error,
                ServiceError::Write(WriteError::PolicyDenied {
                    operation: "move",
                    ..
                })
            ),
            "{error:?}"
        );
        assert!(fixture.root.path().join("Notes/Locked.md").exists());
    }

    #[tokio::test]
    async fn batch_file_items_accept_a_uid_and_a_link() {
        let fixture = fixture(move_and_edit_policy_with_tags()).await;
        add_file(
            &fixture,
            "Notes/Inbox/ByUid.md",
            &noting(MOVED_UID, "# By uid\n"),
        )
        .await;
        add_file(
            &fixture,
            "Notes/Inbox/ByLink.md",
            &noting(LINKED_UID, "# By link\n"),
        )
        .await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();
        let revision = revision_of(&fixture, "Notes/Inbox/ByLink.md").await;

        let response = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                batch_request(vec![
                    batch_item(serde_json::json!({
                        "op": "move_file",
                        "id": MOVED_UID,
                        "to_folder": "Areas",
                    })),
                    batch_item(serde_json::json!({
                        "op": "rename_file",
                        "id": uid_link(LINKED_UID),
                        "name": "Renamed by uid",
                    })),
                    batch_item(serde_json::json!({
                        "op": "update_tags",
                        "id": uid_link(LINKED_UID),
                        "add": ["space/work"],
                        "expected_revision": revision,
                    })),
                ]),
            )
            .await
            .expect("batch items take file ids");

        assert_eq!(response.status, "applied");
        assert_eq!(response.items_applied, 3);
        assert_eq!(response.summary.added_tags.get("space/work"), Some(&1));
        assert_eq!(response.summary.destination_folders.get("Areas"), Some(&1));
        assert!(fixture.root.path().join("Areas/ByUid.md").exists());
        assert!(!fixture.root.path().join("Notes/Inbox/ByUid.md").exists());
        // The rename and the tag both named file B by its uid: the tag lands on
        // the renamed file, not on the path it left behind.
        assert!(!fixture.root.path().join("Notes/Inbox/ByLink.md").exists());
        let tagged =
            std::fs::read_to_string(fixture.root.path().join("Notes/Inbox/Renamed by uid.md"))
                .unwrap();
        assert!(tagged.contains("  - space/work"), "{tagged}");
        assert!(tagged.ends_with("# By link\n"), "{tagged}");
    }

    /// The first line of a note may be blank and the note may carry no
    /// frontmatter at all: adding frontmatter keeps every body byte, so the
    /// batch tags it like any other note, and asking again changes nothing.
    #[tokio::test]
    async fn a_batch_tags_a_note_without_frontmatter_that_starts_with_a_blank_line() {
        const BODY: &str = "\n#alpha #beta\n\nProse with a [[Target]] link.\n\n- one\n- two";
        const PATH: &str = "Notes/Inbox/Leading blank line.md";
        let fixture = fixture(move_and_edit_policy_with_tags()).await;
        add_file(
            &fixture,
            "Notes/Inbox/Plain.md",
            "---\ntags:\n  - space/old\n---\n\n# Plain\n\nBody\n",
        )
        .await;
        add_file(&fixture, PATH, BODY).await;

        async fn tag_both(
            fixture: &Fixture,
            plain: &str,
            leading_blank_line: &str,
        ) -> crate::batch_api::ApplyVaultChangesResponse {
            let mut items = Vec::new();
            for path in [plain, leading_blank_line] {
                items.push(batch_item(serde_json::json!({
                    "op": "update_tags",
                    "id": path,
                    "add": ["space/work"],
                    "expected_revision": revision_of(fixture, path).await,
                })));
            }
            fixture
                .service
                .apply_vault_changes(&fixture.auth, batch_request(items))
                .await
                .expect("the batch tags both notes")
        }

        let response = tag_both(&fixture, "Notes/Inbox/Plain.md", PATH).await;
        assert_eq!(response.status, "applied");
        assert_eq!(response.items_applied, 2);
        assert_eq!(response.summary.added_tags.get("space/work"), Some(&2));
        let plain =
            std::fs::read_to_string(fixture.root.path().join("Notes/Inbox/Plain.md")).unwrap();
        assert!(plain.contains("  - space/work"), "{plain}");
        let tagged = std::fs::read_to_string(fixture.root.path().join(PATH)).unwrap();
        assert_eq!(tagged, format!("---\ntags:\n  - space/work\n---\n{BODY}"));

        // The same batch again is a no-op: both files keep the bytes the first
        // one wrote.
        let again = tag_both(&fixture, "Notes/Inbox/Plain.md", PATH).await;
        assert_eq!(again.status, "applied");
        assert_eq!(again.items_applied, 2);
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Notes/Inbox/Plain.md")).unwrap(),
            plain
        );
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join(PATH)).unwrap(),
            tagged
        );
    }

    #[tokio::test]
    async fn a_single_file_tag_update_accepts_a_note_that_starts_with_a_blank_line() {
        const BODY: &str = "\n\n#alpha #beta\n\nProse with a [[Target]] link.";
        const PATH: &str = "Notes/Inbox/Leading blank lines.md";
        let fixture = fixture(move_and_edit_policy_with_tags()).await;
        add_file(&fixture, PATH, BODY).await;
        let revision = revision_of(&fixture, PATH).await;

        let response = fixture
            .service
            .update_vault_file_tags(
                &fixture.auth,
                tag_request(PATH, &["space/work"], &[], Some(&revision)),
            )
            .await
            .expect("the tag update keeps every body byte");

        assert_eq!(response.tags, vec!["space/work".to_string()]);
        let tagged = std::fs::read_to_string(fixture.root.path().join(PATH)).unwrap();
        assert_eq!(tagged, format!("---\ntags:\n  - space/work\n---\n{BODY}"));
    }

    #[tokio::test]
    async fn a_selection_is_refused_on_every_rights_write() {
        let fixture = fixture(delete_policy()).await;
        add_file(
            &fixture,
            "Notes/Inbox/ByUid.md",
            &noting(MOVED_UID, "# By uid\n"),
        )
        .await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();
        let revision = revision_of(&fixture, "Notes/Inbox/ByUid.md").await;

        for id in selection_links(MOVED_UID, "Notes//Inbox/./ByUid.md") {
            let moved = fixture
                .service
                .move_vault_file(
                    &fixture.auth,
                    MoveVaultFileRequest {
                        id: id.clone(),
                        to_folder: "Areas".to_string(),
                        expected_revision: None,
                    },
                )
                .await
                .expect_err("a move takes the whole file");
            assert!(
                matches!(moved, ServiceError::BadRequest(_)),
                "{id}: {moved:?}"
            );

            let renamed = fixture
                .service
                .rename_vault_file(
                    &fixture.auth,
                    RenameVaultFileRequest {
                        id: id.clone(),
                        name: "Renamed".to_string(),
                        expected_revision: None,
                    },
                )
                .await
                .expect_err("a rename takes the whole file");
            assert!(
                matches!(renamed, ServiceError::BadRequest(_)),
                "{id}: {renamed:?}"
            );

            let tagged = fixture
                .service
                .update_vault_file_tags(
                    &fixture.auth,
                    tag_request(&id, &["space/work"], &[], Some(&revision)),
                )
                .await
                .expect_err("a tag write takes the whole file");
            assert!(
                matches!(tagged, ServiceError::BadRequest(_)),
                "{id}: {tagged:?}"
            );

            let deleted = fixture
                .service
                .delete_vault_file(&fixture.auth, delete_request(&id, Some(&revision)))
                .await
                .expect_err("a delete takes the whole file");
            assert!(
                matches!(deleted, ServiceError::BadRequest(_)),
                "{id}: {deleted:?}"
            );

            for item in [
                serde_json::json!({"op": "move_file", "id": id, "to_folder": "Areas"}),
                serde_json::json!({
                    "op": "delete_file",
                    "id": id,
                    "expected_revision": revision,
                }),
            ] {
                let batch = fixture
                    .service
                    .apply_vault_changes(&fixture.auth, batch_request(vec![batch_item(item)]))
                    .await
                    .expect_err("a batch item takes the whole file");
                let message = format!("{batch:?}");
                assert!(message.contains("drop lines="), "{id}: {message}");
            }
        }

        assert!(fixture.root.path().join("Notes/Inbox/ByUid.md").exists());
        assert!(!fixture.root.path().join("Areas/ByUid.md").exists());
        assert!(!fixture.root.path().join("Notes/Inbox/Renamed.md").exists());
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Notes/Inbox/ByUid.md")).unwrap(),
            noting(MOVED_UID, "# By uid\n"),
            "a refused selection must leave the file exactly as it was"
        );
    }

    // File deletes.

    fn delete_policy() -> AccessPolicy {
        AccessPolicy {
            delete: vec![AccessRule::allow(AccessMatcher::allow_all())],
            ..move_and_edit_policy_with_tags()
        }
    }

    fn delete_request(id: &str, revision: Option<&str>) -> super::DeleteVaultFileRequest {
        super::DeleteVaultFileRequest {
            id: id.to_string(),
            expected_revision: revision.map(str::to_string),
        }
    }

    fn is_delete_denied(error: &ServiceError) -> bool {
        matches!(
            error,
            ServiceError::Write(WriteError::PolicyDenied {
                operation: "delete",
                ..
            })
        )
    }

    #[tokio::test]
    async fn a_delete_removes_the_file_and_its_projection_and_leaves_links() {
        let fixture = fixture(delete_policy()).await;
        add_file(&fixture, "Notes/Old.md", "# Old\n").await;
        add_file(
            &fixture,
            "Notes/Index.md",
            "See [[Notes/Old]] and [x](Old.md).\n",
        )
        .await;
        let revision = revision_of(&fixture, "Notes/Old.md").await;

        let response = fixture
            .service
            .delete_vault_file(
                &fixture.auth,
                delete_request("Notes/Old.md", Some(&revision)),
            )
            .await
            .expect("delete");

        assert_eq!(response.id.as_str(), "Notes/Old.md");
        assert_eq!(response.status, "deleted");
        assert_eq!(response.local_projection, "applied");
        assert!(!response.operation_id.is_empty());
        assert!(!fixture.root.path().join("Notes/Old.md").exists());
        assert!(
            fixture
                .store
                .get_note_for_policy(
                    &fixture.auth,
                    &crate::model::NoteId::new("Notes/Old.md".to_string())
                )
                .await
                .is_none(),
            "the deleted note must leave the projection"
        );
        // Links to a deleted file are left as they are, as Obsidian leaves them.
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Notes/Index.md")).unwrap(),
            "See [[Notes/Old]] and [x](Old.md).\n"
        );
    }

    #[tokio::test]
    async fn a_delete_is_bound_to_the_revision_the_caller_read() {
        let fixture = fixture(delete_policy()).await;
        add_file(&fixture, "Notes/Old.md", "# Old\n").await;

        let missing = fixture
            .service
            .delete_vault_file(&fixture.auth, delete_request("Notes/Old.md", None))
            .await
            .expect_err("a delete needs the revision");
        assert!(
            matches!(
                missing,
                ServiceError::Write(WriteError::PreconditionRequired)
            ),
            "{missing:?}"
        );
        let stale = fixture
            .service
            .delete_vault_file(
                &fixture.auth,
                delete_request("Notes/Old.md", Some("v1:sha256:0000")),
            )
            .await
            .expect_err("a stale revision is refused");
        assert!(
            matches!(stale, ServiceError::Write(WriteError::RevisionMismatch)),
            "{stale:?}"
        );
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Notes/Old.md")).unwrap(),
            "# Old\n"
        );
    }

    #[tokio::test]
    async fn a_delete_needs_the_delete_right_and_a_readable_file() {
        // Every other write right does not add up to a delete.
        let without = fixture(move_and_edit_policy_with_tags()).await;
        add_file(&without, "Notes/Old.md", "# Old\n").await;
        let revision = revision_of(&without, "Notes/Old.md").await;
        let error = without
            .service
            .delete_vault_file(
                &without.auth,
                delete_request("Notes/Old.md", Some(&revision)),
            )
            .await
            .expect_err("no delete rule");
        assert!(is_delete_denied(&error), "{error:?}");
        assert!(without.root.path().join("Notes/Old.md").exists());

        // A deny rule on note state wins over the allow rule.
        let guarded = fixture(AccessPolicy {
            read: vec![
                AccessRule::deny(AccessMatcher {
                    path_prefix: Some("Private".to_string()),
                    ..Default::default()
                }),
                AccessRule::allow(AccessMatcher::allow_all()),
            ],
            delete: vec![
                AccessRule::deny(AccessMatcher {
                    tags_any: vec!["keep".to_string()],
                    ..Default::default()
                }),
                AccessRule::allow(AccessMatcher::allow_all()),
            ],
            ..AccessPolicy::default()
        })
        .await;
        add_file(
            &guarded,
            "Notes/Kept.md",
            "---\ntags:\n  - keep\n---\n\nKept\n",
        )
        .await;
        add_file(&guarded, "Notes/Loose.md", "# Loose\n").await;
        add_file(&guarded, "Private/Hidden.md", "# Hidden\n").await;
        let kept = revision_of(&guarded, "Notes/Kept.md").await;
        let error = guarded
            .service
            .delete_vault_file(&guarded.auth, delete_request("Notes/Kept.md", Some(&kept)))
            .await
            .expect_err("the deny rule wins");
        assert!(is_delete_denied(&error), "{error:?}");
        assert!(guarded.root.path().join("Notes/Kept.md").exists());

        let loose = revision_of(&guarded, "Notes/Loose.md").await;
        guarded
            .service
            .delete_vault_file(
                &guarded.auth,
                delete_request("Notes/Loose.md", Some(&loose)),
            )
            .await
            .expect("the allow rule deletes an untagged note");
        assert!(!guarded.root.path().join("Notes/Loose.md").exists());

        // An unreadable file is answered as missing, never as a policy denial.
        let hidden = revision_of(&guarded, "Private/Hidden.md").await;
        let error = guarded
            .service
            .delete_vault_file(
                &guarded.auth,
                delete_request("Private/Hidden.md", Some(&hidden)),
            )
            .await
            .expect_err("unreadable");
        assert!(matches!(error, ServiceError::NotFound), "{error:?}");
        assert!(guarded.root.path().join("Private/Hidden.md").exists());
    }

    #[tokio::test]
    async fn excluded_and_ignored_paths_cannot_be_deleted() {
        let fixture = fixture(delete_policy()).await;
        std::fs::create_dir_all(fixture.root.path().join("Notes")).unwrap();
        std::fs::create_dir_all(fixture.root.path().join("Scratch")).unwrap();
        std::fs::create_dir_all(fixture.root.path().join(".obsidian")).unwrap();
        std::fs::write(fixture.root.path().join(".obsidian/workspace.json"), "{}").unwrap();
        std::fs::write(fixture.root.path().join(".gitignore"), "Scratch/\n").unwrap();
        std::fs::write(fixture.root.path().join("Scratch/Draft.md"), "# Draft\n").unwrap();

        for (path, bytes, expected) in [
            (".obsidian/workspace.json", b"{}".to_vec(), "excluded"),
            ("Scratch/Draft.md", b"# Draft\n".to_vec(), ".gitignore"),
        ] {
            let revision = crate::store::whole_file_revision_bytes(&bytes);
            let error = fixture
                .service
                .delete_vault_file(&fixture.auth, delete_request(path, Some(&revision)))
                .await
                .expect_err("not deletable");
            assert!(
                matches!(&error, ServiceError::Write(WriteError::InvalidUpdate { reason }) if reason.contains(expected)),
                "{path}: {error:?}"
            );
            assert!(fixture.root.path().join(path).exists(), "{path}");
        }
    }

    #[tokio::test]
    async fn an_opaque_file_is_deleted_under_an_extension_rule() {
        let fixture = fixture(AccessPolicy {
            read: vec![AccessRule::allow(AccessMatcher::allow_all())],
            delete: vec![AccessRule::allow(AccessMatcher {
                path_prefix: Some(".obsidian/plugins/sample/".to_string()),
                extensions: vec!["js".to_string()],
                ..Default::default()
            })],
            ..AccessPolicy::default()
        })
        .await;
        let plugin = fixture.root.path().join(".obsidian/plugins/sample");
        std::fs::create_dir_all(&plugin).unwrap();
        std::fs::write(plugin.join("main.js"), "module.exports = {};\n").unwrap();
        std::fs::write(plugin.join("styles.css"), "body {}\n").unwrap();

        let main = crate::store::whole_file_revision_bytes(b"module.exports = {};\n");
        let response = fixture
            .service
            .delete_vault_file(
                &fixture.auth,
                delete_request(".obsidian/plugins/sample/main.js", Some(&main)),
            )
            .await
            .expect("the js file is covered by the rule");
        assert_eq!(response.local_projection, "applied");
        assert!(!plugin.join("main.js").exists());

        let styles = crate::store::whole_file_revision_bytes(b"body {}\n");
        let error = fixture
            .service
            .delete_vault_file(
                &fixture.auth,
                delete_request(".obsidian/plugins/sample/styles.css", Some(&styles)),
            )
            .await
            .expect_err("the extension condition narrows the rule");
        assert!(is_delete_denied(&error), "{error:?}");
        assert!(plugin.join("styles.css").exists());
    }

    #[tokio::test]
    async fn a_batch_deletes_files_and_the_folder_they_emptied_in_one_commit() {
        let fixture = fixture(delete_policy()).await;
        add_file(&fixture, "Areas/Done/A.md", "# A\n").await;
        add_file(&fixture, "Areas/Done/B.md", "# B\n").await;
        add_file(&fixture, "Notes/Keep.md", "Links [[Areas/Done/A]].\n").await;
        let a = revision_of(&fixture, "Areas/Done/A.md").await;
        let b = revision_of(&fixture, "Areas/Done/B.md").await;
        let items = || {
            vec![
                // Sent first, applied last: folder deletes wait for the files.
                batch_item(serde_json::json!({"op": "delete_folder", "path": "Areas/Done"})),
                batch_item(serde_json::json!({
                    "op": "delete_file",
                    "id": "Areas/Done/A.md",
                    "expected_revision": a,
                })),
                batch_item(serde_json::json!({
                    "op": "delete_file",
                    "id": "Areas/Done/B.md",
                    "expected_revision": b,
                })),
            ]
        };

        let dry_run = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                crate::batch_api::ApplyVaultChangesRequest {
                    dry_run: true,
                    items: items(),
                },
            )
            .await
            .expect("dry run");
        assert_eq!(dry_run.status, "validated");
        assert_eq!(
            dry_run.summary.deleted_files,
            vec!["Areas/Done/A.md".to_string(), "Areas/Done/B.md".to_string()]
        );
        assert!(fixture.root.path().join("Areas/Done/A.md").exists());
        assert!(fixture.root.path().join("Areas/Done/B.md").exists());

        let applied = fixture
            .service
            .apply_vault_changes(&fixture.auth, batch_request(items()))
            .await
            .expect("batch");
        assert_eq!(applied.status, "applied");
        assert_eq!(applied.items_applied, 3);
        assert_eq!(applied.summary.deleted_files.len(), 2);
        assert_eq!(applied.commit_trailers[1].value, applied.batch_id);
        assert!(!fixture.root.path().join("Areas/Done").exists());
        assert!(fixture.root.path().join("Areas").is_dir());
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Notes/Keep.md")).unwrap(),
            "Links [[Areas/Done/A]].\n"
        );
    }

    #[tokio::test]
    async fn a_batch_delete_needs_a_revision_and_a_file_no_other_item_touches() {
        let fixture = fixture(delete_policy()).await;
        add_file(&fixture, "Notes/Old.md", "# Old\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();
        let revision = revision_of(&fixture, "Notes/Old.md").await;

        let missing = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                batch_request(vec![batch_item(
                    serde_json::json!({"op": "delete_file", "id": "Notes/Old.md"}),
                )]),
            )
            .await
            .expect_err("a batch delete needs the revision");
        assert!(
            matches!(
                missing,
                ServiceError::Write(WriteError::PreconditionRequired)
            ),
            "{missing:?}"
        );

        for other in [
            serde_json::json!({"op": "move_file", "id": "Notes/Old.md", "to_folder": "Areas"}),
            serde_json::json!({"op": "rename_file", "id": "Notes/Old.md", "name": "New"}),
            serde_json::json!({
                "op": "update_tags",
                "id": "Notes/Old.md",
                "add": ["space/work"],
                "expected_revision": revision,
            }),
            serde_json::json!({
                "op": "delete_file",
                "id": "Notes/Old.md",
                "expected_revision": revision,
            }),
        ] {
            let error = fixture
                .service
                .apply_vault_changes(
                    &fixture.auth,
                    batch_request(vec![
                        batch_item(other.clone()),
                        batch_item(serde_json::json!({
                            "op": "delete_file",
                            "id": "Notes/Old.md",
                            "expected_revision": revision,
                        })),
                    ]),
                )
                .await
                .expect_err("one file, two items");
            let detail = format!("{error:?}");
            assert!(detail.contains("another item"), "{other}: {detail}");
            assert_eq!(
                std::fs::read_to_string(fixture.root.path().join("Notes/Old.md")).unwrap(),
                "# Old\n",
                "{other}"
            );
            assert!(!fixture.root.path().join("Areas/Old.md").exists());
        }
    }

    #[tokio::test]
    async fn a_batch_mixing_allowed_and_refused_deletes_applies_nothing() {
        let fixture = fixture(AccessPolicy {
            delete: vec![
                AccessRule::deny(AccessMatcher {
                    path_prefix: Some("Notes/Locked".to_string()),
                    ..Default::default()
                }),
                AccessRule::allow(AccessMatcher::allow_all()),
            ],
            ..move_and_edit_policy_with_tags()
        })
        .await;
        add_file(&fixture, "Notes/Free.md", "# Free\n").await;
        add_file(&fixture, "Notes/Locked/Kept.md", "# Kept\n").await;
        add_file(&fixture, "Notes/Mover.md", "# Mover\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();
        let free = revision_of(&fixture, "Notes/Free.md").await;
        let kept = revision_of(&fixture, "Notes/Locked/Kept.md").await;

        let error = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                batch_request(vec![
                    batch_item(serde_json::json!({
                        "op": "delete_file",
                        "id": "Notes/Free.md",
                        "expected_revision": free,
                    })),
                    batch_item(serde_json::json!({
                        "op": "delete_file",
                        "id": "Notes/Locked/Kept.md",
                        "expected_revision": kept,
                    })),
                    batch_item(serde_json::json!({
                        "op": "move_file",
                        "id": "Notes/Mover.md",
                        "to_folder": "Areas",
                    })),
                ]),
            )
            .await
            .expect_err("the refused delete refuses the batch");
        let detail = format!("{error:?}");
        assert!(detail.contains("delete denied"), "{detail}");
        assert!(detail.contains("Notes/Locked/Kept.md"), "{detail}");
        for path in ["Notes/Free.md", "Notes/Locked/Kept.md", "Notes/Mover.md"] {
            assert!(fixture.root.path().join(path).exists(), "{path}");
        }
        assert!(!fixture.root.path().join("Areas/Mover.md").exists());
    }

    #[tokio::test]
    async fn a_delete_refuses_bytes_that_changed_after_planning() {
        let fixture = fixture(delete_policy()).await;
        add_file(&fixture, "Notes/Old.md", "# Old\n").await;
        add_file(&fixture, "Notes/Other.md", "# Other\n").await;
        let old = revision_of(&fixture, "Notes/Old.md").await;
        let other = revision_of(&fixture, "Notes/Other.md").await;
        let now = Utc::now();
        let mut deletes = Vec::new();
        for (path, revision) in [("Notes/Other.md", &other), ("Notes/Old.md", &old)] {
            deletes.push(
                fixture
                    .service
                    .plan_vault_file_delete(
                        &fixture.auth,
                        &fixture.source,
                        path,
                        Some(revision),
                        now,
                    )
                    .await
                    .expect("plan"),
            );
        }
        // Another writer changes one file between validation and removal.
        std::fs::write(fixture.root.path().join("Notes/Old.md"), "# Newer\n").unwrap();

        let error = fixture
            .service
            .apply_relocation(
                crate::relocation::RelocationPlan {
                    deletes,
                    ..Default::default()
                },
                false,
                &[],
                fixture.service.write_deadline(),
            )
            .await
            .err()
            .expect("the changed bytes are not removed");
        assert!(
            matches!(error, ServiceError::Write(WriteError::RevisionMismatch)),
            "{error:?}"
        );
        // The batch is rolled back: the delete that did apply is undone too.
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Notes/Old.md")).unwrap(),
            "# Newer\n"
        );
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Notes/Other.md")).unwrap(),
            "# Other\n"
        );
    }

    #[test]
    fn a_change_whose_hint_is_over_the_message_limit_is_refused() {
        let long = "x".repeat(200);
        let deletes = (0..6000)
            .map(|index| crate::relocation::PlannedDelete {
                path: format!("Bulk/{long}/{index}.md"),
                expected_revision: "sha256:0".to_string(),
                opaque: false,
            })
            .collect::<Vec<_>>();
        let plan = crate::relocation::RelocationPlan {
            deletes,
            ..Default::default()
        };
        let error = super::one_message_hint(&plan, true, &[]).expect_err("over the limit");
        let message = format!("{error:?}");
        assert!(message.contains("headless message limit"), "{message}");

        let small = crate::relocation::RelocationPlan {
            deletes: plan.deletes[..10].to_vec(),
            ..Default::default()
        };
        let hint = super::one_message_hint(&small, true, &[]).expect("fits");
        assert_eq!(hint.paths.len(), 10);
    }

    /// A headless child that answers `read-queue` with `queue` and appends every
    /// `queue-local-changes` request line to `captured`.
    async fn queue_scripted_client(
        directory: &std::path::Path,
        queue: serde_json::Value,
        captured: &std::path::Path,
    ) -> crate::headless::HeadlessClient {
        let queue = serde_json::to_string(&queue).unwrap();
        let script = format!(
            r#"while read -r request; do
  id=$(printf '%s' "$request" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$request" in
    *'"command":"read-queue"'*)
      printf '{{"type":"response","id":%s,"ok":true,"result":%s}}\n' "$id" '{queue}' ;;
    *'"command":"queue-local-changes"'*)
      printf '%s\n' "$request" >> '{captured}'
      printf '{{"type":"response","id":%s,"ok":true,"result":{{"status":"queued_local"}}}}\n' "$id" ;;
    *) exit 3 ;;
  esac
done"#,
            captured = captured.display()
        );
        crate::headless::test_support::spawn_scripted_client(directory, true, &script, 5).await
    }

    fn captured_hints(captured: &std::path::Path) -> Vec<serde_json::Value> {
        std::fs::read_to_string(captured)
            .unwrap_or_default()
            .lines()
            .map(|line| serde_json::from_str(line).expect("captured request is JSON"))
            .collect()
    }

    #[tokio::test]
    async fn a_delete_waits_for_the_capture_of_an_uncaptured_write() {
        let fixture = fixture(delete_policy()).await;
        let child = tempdir().unwrap();
        let captured = child.path().join("captured");
        let headless = queue_scripted_client(
            child.path(),
            serde_json::json!({
                "status": "queued_local",
                "changed_paths": ["Notes/Fresh.md"],
                "pending_commit": null
            }),
            &captured,
        )
        .await;
        let service = VaultBridgeService::new_with_filesystem(
            fixture.store.clone(),
            fixture.source.clone(),
            Some(headless),
        );
        add_file(&fixture, "Notes/Fresh.md", "# Fresh\n").await;
        add_file(&fixture, "Notes/Settled.md", "# Settled\n").await;

        let fresh = revision_of(&fixture, "Notes/Fresh.md").await;
        let error = service
            .delete_vault_file(
                &fixture.auth,
                delete_request("Notes/Fresh.md", Some(&fresh)),
            )
            .await
            .expect_err("the write is not in history yet");
        assert!(
            matches!(
                error,
                ServiceError::Write(WriteError::DeleteRefused {
                    work: UnsettledLocalWork::UncapturedChange,
                    ..
                })
            ),
            "{error:?}"
        );
        let metadata = crate::error_metadata::service_error_metadata(&error, None);
        assert_eq!(metadata.http_status(), Some(409));
        assert_eq!(metadata.retry_after_seconds(), Some(2));
        assert!(fixture.root.path().join("Notes/Fresh.md").exists());
        assert!(captured_hints(&captured).is_empty());

        // A captured file deletes normally, with one hint for the path.
        let settled = revision_of(&fixture, "Notes/Settled.md").await;
        service
            .delete_vault_file(
                &fixture.auth,
                delete_request("Notes/Settled.md", Some(&settled)),
            )
            .await
            .expect("settled history");
        assert!(!fixture.root.path().join("Notes/Settled.md").exists());
        let hints = captured_hints(&captured);
        assert_eq!(hints.len(), 1);
        assert_eq!(hints[0]["paths"], serde_json::json!(["Notes/Settled.md"]));
    }

    #[tokio::test]
    async fn a_delete_is_refused_while_the_device_awaits_review_or_recovery() {
        for (status, cached_error, work) in [
            ("conflicted", None, UnsettledLocalWork::ConflictReview),
            (
                "blocked_recovery",
                None,
                UnsettledLocalWork::RecoveryRequired,
            ),
            (
                "idle",
                Some("catchup_local_changes"),
                UnsettledLocalWork::RecoveryRequired,
            ),
        ] {
            let fixture = fixture(delete_policy()).await;
            let child = tempdir().unwrap();
            let captured = child.path().join("captured");
            let headless = queue_scripted_client(
                child.path(),
                serde_json::json!({"status": status, "changed_paths": []}),
                &captured,
            )
            .await;
            if let Some(code) = cached_error {
                crate::headless::test_support::set_cached_error(&headless, code);
            }
            let service = VaultBridgeService::new_with_filesystem(
                fixture.store.clone(),
                fixture.source.clone(),
                Some(headless),
            );
            add_file(&fixture, "Notes/Unrelated.md", "# Unrelated\n").await;
            let revision = revision_of(&fixture, "Notes/Unrelated.md").await;

            let error = service
                .delete_vault_file(
                    &fixture.auth,
                    delete_request("Notes/Unrelated.md", Some(&revision)),
                )
                .await
                .expect_err("unsettled device work refuses every delete");
            assert!(
                matches!(&error, ServiceError::Write(WriteError::DeleteRefused { work: refused, .. }) if *refused == work),
                "{status}: {error:?}"
            );
            let metadata = crate::error_metadata::service_error_metadata(&error, None);
            assert_eq!(metadata.http_status(), Some(409), "{status}");
            assert_eq!(metadata.retry_after_seconds(), None, "{status}");
            assert!(fixture.root.path().join("Notes/Unrelated.md").exists());
            assert!(captured_hints(&captured).is_empty());
        }
    }

    #[tokio::test]
    async fn a_batch_of_thousands_of_mixed_items_is_one_hint_and_one_commit() {
        const DELETES: usize = 1000;
        const MOVES: usize = 1000;
        const RENAMES: usize = 500;
        const TAGS: usize = 400;
        const WRITES: usize = 50;
        let fixture = fixture(delete_policy()).await;
        fixture
            .store
            .set_writes_settings(crate::config::WritesConfig {
                max_batch_items: 5000,
                ..Default::default()
            })
            .await;
        let child = tempdir().unwrap();
        let captured = child.path().join("captured");
        let headless = queue_scripted_client(
            child.path(),
            serde_json::json!({"status": "idle", "changed_paths": []}),
            &captured,
        )
        .await;
        let service = VaultBridgeService::new_with_filesystem(
            fixture.store.clone(),
            fixture.source.clone(),
            Some(headless),
        );
        std::fs::create_dir_all(fixture.root.path().join("Bulk/Files")).unwrap();

        let mut items = Vec::new();
        for index in 0..DELETES {
            let path = format!("Bulk/Old/d{index:04}.md");
            let content = format!("# Old {index}\n");
            add_file(&fixture, &path, &content).await;
            items.push(batch_item(serde_json::json!({
                "op": "delete_file",
                "id": path,
                "expected_revision": crate::store::whole_file_revision(&content),
            })));
        }
        for index in 0..MOVES {
            let path = format!("Bulk/Move/m{index:04}.md");
            add_file(&fixture, &path, &format!("# Move {index}\n")).await;
            items.push(batch_item(
                serde_json::json!({"op": "move_file", "id": path, "to_folder": "Bulk/Moved"}),
            ));
        }
        for index in 0..RENAMES {
            let path = format!("Bulk/Rename/r{index:04}.md");
            add_file(&fixture, &path, &format!("# Rename {index}\n")).await;
            items.push(batch_item(serde_json::json!({
                "op": "rename_file",
                "id": path,
                "name": format!("renamed {index:04}"),
            })));
        }
        for index in 0..TAGS {
            let path = format!("Bulk/Tag/t{index:04}.md");
            let content = format!("# Tag {index}\n");
            add_file(&fixture, &path, &content).await;
            items.push(batch_item(serde_json::json!({
                "op": "update_tags",
                "id": path,
                "add": ["space/bulk"],
                "expected_revision": crate::store::whole_file_revision(&content),
            })));
        }
        for index in 0..WRITES {
            items.push(batch_item(serde_json::json!({
                "op": "write_file",
                "path": format!("Bulk/Files/f{index:04}.json"),
                "content": format!("{{\"index\":{index}}}\n"),
            })));
        }
        items.push(batch_item(
            serde_json::json!({"op": "create_folder", "path": "Bulk/Moved"}),
        ));
        items.push(batch_item(
            serde_json::json!({"op": "delete_folder", "path": "Bulk/Old"}),
        ));
        let total = items.len();
        assert!(total > 2900, "{total}");

        let response = service
            .apply_vault_changes(&fixture.auth, batch_request(items))
            .await
            .expect("one batch");

        assert_eq!(response.status, "applied");
        assert_eq!(response.items_applied, total);
        assert_eq!(response.summary.deleted_files.len(), DELETES);
        assert_eq!(response.summary.written_files.len(), WRITES);
        assert_eq!(response.summary.added_tags.get("space/bulk"), Some(&TAGS));
        assert_eq!(
            response.summary.destination_folders.get("Bulk/Moved"),
            Some(&MOVES)
        );

        // One queue entry for the whole batch, so one commit carries it.
        let hints = captured_hints(&captured);
        assert_eq!(hints.len(), 1, "one local-change hint for the whole batch");
        let hint = &hints[0];
        assert_eq!(hint["command"], "queue-local-changes");
        let paths = hint["paths"].as_array().unwrap();
        assert_eq!(
            paths.len(),
            DELETES + 2 * MOVES + 2 * RENAMES + TAGS + WRITES
        );
        assert!(paths.contains(&serde_json::json!("Bulk/Old/d0999.md")));
        assert_eq!(
            hint["rename_pairs"].as_array().unwrap().len(),
            MOVES + RENAMES
        );
        assert_eq!(
            hint["commit_trailers"],
            serde_json::json!([
                {"key": "Obts-Origin", "value": "bridge batch"},
                {"key": "Obts-Batch", "value": response.batch_id},
            ])
        );

        assert!(!fixture.root.path().join("Bulk/Old").exists());
        assert!(!fixture.root.path().join("Bulk/Move/m0000.md").exists());
        assert!(fixture.root.path().join("Bulk/Moved/m0999.md").exists());
        assert!(
            fixture
                .root
                .path()
                .join("Bulk/Rename/renamed 0499.md")
                .exists()
        );
        assert!(
            std::fs::read_to_string(fixture.root.path().join("Bulk/Tag/t0399.md"))
                .unwrap()
                .contains("space/bulk")
        );
        assert!(fixture.root.path().join("Bulk/Files/f0049.json").exists());
    }

    // Every write right on its own: granted, absent, and refused by a deny rule,
    // alone and inside a batch that mixes an allowed and a refused item.

    #[derive(Clone, Copy, Debug)]
    enum WriteRight {
        Create,
        Edit,
        Move,
        Rename,
        Delete,
        Tag,
        FolderCreate,
        FolderRename,
        FolderMove,
        FolderDelete,
    }

    const WRITE_RIGHTS: [WriteRight; 10] = [
        WriteRight::Create,
        WriteRight::Edit,
        WriteRight::Move,
        WriteRight::Rename,
        WriteRight::Delete,
        WriteRight::Tag,
        WriteRight::FolderCreate,
        WriteRight::FolderRename,
        WriteRight::FolderMove,
        WriteRight::FolderDelete,
    ];

    /// The deny rule of a case refuses everything under `Notes` (files) or
    /// `Archive` (folders); `Open` is the target a deny case still allows.
    const DENIED_FILE: &str = "Notes/Note.md";
    const ALLOWED_FILE: &str = "Open/Free.md";
    const DENIED_FOLDER: &str = "Archive/Old";
    const ALLOWED_FOLDER: &str = "Open/Sub";

    impl WriteRight {
        fn operation(self) -> &'static str {
            match self {
                Self::Create => "create",
                Self::Edit => "edit",
                Self::Move => "move",
                Self::Rename => "rename",
                Self::Delete => "delete",
                Self::Tag => "tag",
                Self::FolderCreate => "folders:create",
                Self::FolderRename => "folders:rename",
                Self::FolderMove => "folders:move",
                Self::FolderDelete => "folders:delete",
            }
        }

        fn denied_prefix(self) -> &'static str {
            match self {
                Self::FolderCreate | Self::FolderRename | Self::FolderMove | Self::FolderDelete => {
                    "Archive"
                }
                _ => "Notes",
            }
        }

        fn grant(self) -> AccessRule {
            match self {
                Self::Tag => AccessRule::allow(AccessMatcher {
                    tag_patterns: vec!["**".to_string()],
                    ..Default::default()
                }),
                _ => AccessRule::allow(AccessMatcher::allow_all()),
            }
        }

        fn rules(self, policy: &mut AccessPolicy) -> &mut Vec<AccessRule> {
            match self {
                Self::Create => &mut policy.create,
                Self::Edit => &mut policy.edit,
                Self::Move => &mut policy.r#move,
                Self::Rename => &mut policy.rename,
                Self::Delete => &mut policy.delete,
                Self::Tag => &mut policy.tag,
                Self::FolderCreate => &mut policy.folders.create,
                Self::FolderRename => &mut policy.folders.rename,
                Self::FolderMove => &mut policy.folders.r#move,
                Self::FolderDelete => &mut policy.folders.delete,
            }
        }

        /// Every right granted, and this one replaced by `rules`, so a refusal
        /// cannot come from any other right.
        fn policy(self, rules: Vec<AccessRule>) -> AccessPolicy {
            let mut policy = AccessPolicy::admin();
            *self.rules(&mut policy) = rules;
            policy
        }

        fn deny_rules(self) -> Vec<AccessRule> {
            vec![
                AccessRule::deny(AccessMatcher {
                    path_prefix: Some(self.denied_prefix().to_string()),
                    ..Default::default()
                }),
                self.grant(),
            ]
        }
    }

    /// Notes and folders every case starts from.
    async fn rights_fixture(policy: AccessPolicy) -> Fixture {
        let fixture = fixture(policy).await;
        add_file(&fixture, DENIED_FILE, "# Note\n").await;
        add_file(&fixture, ALLOWED_FILE, "# Free\n").await;
        for folder in ["Areas", DENIED_FOLDER, ALLOWED_FOLDER] {
            std::fs::create_dir_all(fixture.root.path().join(folder)).unwrap();
        }
        for opaque in ["Notes/data.json", "Open/data.json"] {
            std::fs::write(fixture.root.path().join(opaque), "{}\n").unwrap();
        }
        fixture
    }

    /// Every file and folder under the vault root with its bytes, to show that a
    /// refused batch changed nothing.
    fn vault_snapshot(root: &std::path::Path) -> BTreeMap<String, Option<Vec<u8>>> {
        fn walk(
            root: &std::path::Path,
            dir: &std::path::Path,
            out: &mut BTreeMap<String, Option<Vec<u8>>>,
        ) {
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                let relative = path
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .to_string();
                if path.is_dir() {
                    out.insert(relative, None);
                    walk(root, &path, out);
                } else {
                    out.insert(relative, Some(std::fs::read(&path).unwrap()));
                }
            }
        }
        let mut out = BTreeMap::new();
        walk(root, root, &mut out);
        out
    }

    /// Runs the single-item operation of `right` on its denied target, the one a
    /// deny case refuses.
    async fn exercise(fixture: &Fixture, right: WriteRight) -> Result<(), ServiceError> {
        let service = &fixture.service;
        let auth = &fixture.auth;
        let revision = revision_of(fixture, DENIED_FILE).await;
        match right {
            WriteRight::Create => service
                .create_vault_file(
                    auth,
                    serde_json::from_value(serde_json::json!({
                        "title": "New",
                        "content": "# New\n",
                        "path": "Notes/New.md",
                    }))
                    .unwrap(),
                )
                .await
                .map(drop),
            WriteRight::Edit => service
                .edit_vault_file(
                    auth,
                    &crate::model::NoteId::new(DENIED_FILE.to_string()),
                    serde_json::from_value(serde_json::json!({
                        "content": "# Edited\n",
                        "expected_revision": revision,
                    }))
                    .unwrap(),
                )
                .await
                .map(drop),
            WriteRight::Move => service
                .move_vault_file(
                    auth,
                    MoveVaultFileRequest {
                        id: DENIED_FILE.to_string(),
                        to_folder: "Areas".to_string(),
                        expected_revision: None,
                    },
                )
                .await
                .map(drop),
            WriteRight::Rename => service
                .rename_vault_file(
                    auth,
                    RenameVaultFileRequest {
                        id: DENIED_FILE.to_string(),
                        name: "Renamed".to_string(),
                        expected_revision: None,
                    },
                )
                .await
                .map(drop),
            WriteRight::Delete => service
                .delete_vault_file(auth, delete_request(DENIED_FILE, Some(&revision)))
                .await
                .map(drop),
            WriteRight::Tag => service
                .update_vault_file_tags(
                    auth,
                    tag_request(DENIED_FILE, &["space/work"], &[], Some(&revision)),
                )
                .await
                .map(drop),
            WriteRight::FolderCreate => service
                .create_vault_folder(
                    auth,
                    CreateVaultFolderRequest {
                        path: "Archive/Made".to_string(),
                    },
                )
                .await
                .map(drop),
            WriteRight::FolderRename => service
                .rename_vault_folder(
                    auth,
                    RenameVaultFolderRequest {
                        path: DENIED_FOLDER.to_string(),
                        name: "Renamed".to_string(),
                    },
                )
                .await
                .map(drop),
            WriteRight::FolderMove => service
                .move_vault_folder(
                    auth,
                    MoveVaultFolderRequest {
                        path: DENIED_FOLDER.to_string(),
                        parent: "Areas".to_string(),
                    },
                )
                .await
                .map(drop),
            WriteRight::FolderDelete => service
                .delete_vault_folder(auth, DENIED_FOLDER)
                .await
                .map(drop),
        }
    }

    /// The batch item of `right` on `target`, `true` for the allowed target.
    async fn right_batch_item(
        fixture: &Fixture,
        right: WriteRight,
        allowed: bool,
    ) -> crate::batch_api::VaultChangeItem {
        let (file, folder, dir) = if allowed {
            (ALLOWED_FILE, ALLOWED_FOLDER, "Open")
        } else {
            (DENIED_FILE, DENIED_FOLDER, right.denied_prefix())
        };
        let revision = revision_of(fixture, file).await;
        let json_revision = crate::store::whole_file_revision_bytes(b"{}\n");
        batch_item(match right {
            WriteRight::Create => serde_json::json!({
                "op": "write_file",
                "path": format!("{dir}/new.json"),
                "content": "{}\n",
            }),
            WriteRight::Edit => serde_json::json!({
                "op": "write_file",
                "path": format!("{dir}/data.json"),
                "content": "{\"v\":2}\n",
                "expected_revision": json_revision,
            }),
            WriteRight::Move => {
                serde_json::json!({"op": "move_file", "id": file, "to_folder": "Areas"})
            }
            WriteRight::Rename => {
                serde_json::json!({"op": "rename_file", "id": file, "name": "Renamed"})
            }
            WriteRight::Delete => serde_json::json!({
                "op": "delete_file",
                "id": file,
                "expected_revision": revision,
            }),
            WriteRight::Tag => serde_json::json!({
                "op": "update_tags",
                "id": file,
                "add": ["space/work"],
                "expected_revision": revision,
            }),
            WriteRight::FolderCreate => {
                serde_json::json!({"op": "create_folder", "path": format!("{dir}/Made")})
            }
            WriteRight::FolderRename => {
                serde_json::json!({"op": "rename_folder", "path": folder, "name": "Renamed"})
            }
            WriteRight::FolderMove => {
                serde_json::json!({"op": "move_folder", "path": folder, "parent": "Areas"})
            }
            WriteRight::FolderDelete => {
                serde_json::json!({"op": "delete_folder", "path": folder})
            }
        })
    }

    fn denied_by(error: &ServiceError, right: WriteRight) -> bool {
        matches!(
            error,
            ServiceError::Write(WriteError::PolicyDenied { operation, .. })
                if *operation == right.operation()
        )
    }

    #[tokio::test]
    async fn every_write_right_is_granted_absent_or_denied_on_its_own() {
        for right in WRITE_RIGHTS {
            // Granted: the operation succeeds.
            let granted = rights_fixture(right.policy(vec![right.grant()])).await;
            exercise(&granted, right)
                .await
                .unwrap_or_else(|error| panic!("{right:?} granted: {error:?}"));

            // Absent: every other right is granted and none of them stands in.
            let absent = rights_fixture(right.policy(Vec::new())).await;
            let before = vault_snapshot(absent.root.path());
            let error = exercise(&absent, right)
                .await
                .expect_err("an absent rule list denies");
            assert!(denied_by(&error, right), "{right:?} absent: {error:?}");
            assert_eq!(vault_snapshot(absent.root.path()), before, "{right:?}");

            // Denied: the deny rule wins over the allow rule.
            let denied = rights_fixture(right.policy(right.deny_rules())).await;
            let before = vault_snapshot(denied.root.path());
            let error = exercise(&denied, right)
                .await
                .expect_err("the deny rule refuses");
            assert!(denied_by(&error, right), "{right:?} denied: {error:?}");
            assert_eq!(vault_snapshot(denied.root.path()), before, "{right:?}");

            // A batch with one allowed and one refused item applies neither.
            let items = vec![
                right_batch_item(&denied, right, true).await,
                right_batch_item(&denied, right, false).await,
            ];
            let error = denied
                .service
                .apply_vault_changes(&denied.auth, batch_request(items))
                .await
                .expect_err("the refused item refuses the batch");
            let ServiceError::Write(WriteError::BatchItemsFailed { failures, .. }) = &error else {
                panic!("{right:?} batch: {error:?}");
            };
            assert_eq!(failures.len(), 1, "{right:?} batch: {failures:?}");
            assert_eq!(failures[0].index, 1, "{right:?} batch: {failures:?}");
            assert!(
                failures[0]
                    .reason
                    .contains(&format!("{} denied", right.operation())),
                "{right:?} batch: {failures:?}"
            );
            assert_eq!(vault_snapshot(denied.root.path()), before, "{right:?}");
        }
    }

    // The vault root as a target.

    fn root_policy(rule: AccessMatcher) -> AccessPolicy {
        AccessPolicy {
            read: vec![AccessRule::allow(AccessMatcher::allow_all())],
            r#move: vec![AccessRule::allow(rule.clone())],
            folders: crate::authorization::FolderPolicy {
                create: vec![AccessRule::allow(rule.clone())],
                rename: vec![AccessRule::allow(rule.clone())],
                r#move: vec![AccessRule::allow(rule.clone())],
                delete: vec![AccessRule::allow(rule)],
            },
            ..AccessPolicy::default()
        }
    }

    #[tokio::test]
    async fn a_file_moves_to_the_vault_root_when_policy_allows_it() {
        let fixture = fixture(root_policy(AccessMatcher::allow_all())).await;
        add_file(&fixture, "Notes/Alpha.md", "# Alpha\n").await;
        add_file(&fixture, "Notes/Beta.md", "# Beta\n").await;
        add_file(&fixture, "Notes/Index.md", "See [[Notes/Alpha]].\n").await;

        let moved = fixture
            .service
            .move_vault_file(
                &fixture.auth,
                MoveVaultFileRequest {
                    id: "Notes/Alpha.md".to_string(),
                    to_folder: String::new(),
                    expected_revision: None,
                },
            )
            .await
            .expect("the root is a destination");
        assert_eq!(moved.id.as_str(), "Alpha.md");
        assert!(fixture.root.path().join("Alpha.md").exists());
        assert!(!fixture.root.path().join("Notes/Alpha.md").exists());
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join("Notes/Index.md")).unwrap(),
            "See [[Alpha]].\n"
        );

        // `/` names the root too.
        let moved = fixture
            .service
            .move_vault_file(
                &fixture.auth,
                MoveVaultFileRequest {
                    id: "Notes/Beta.md".to_string(),
                    to_folder: "/".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect("the root spelled as a slash");
        assert_eq!(moved.id.as_str(), "Beta.md");
    }

    #[tokio::test]
    async fn min_depth_keeps_a_context_off_the_vault_root() {
        let fixture = fixture(root_policy(AccessMatcher {
            min_depth: Some(1),
            ..Default::default()
        }))
        .await;
        add_file(&fixture, "Notes/Alpha.md", "# Alpha\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();

        let error = fixture
            .service
            .move_vault_file(
                &fixture.auth,
                MoveVaultFileRequest {
                    id: "Notes/Alpha.md".to_string(),
                    to_folder: String::new(),
                    expected_revision: None,
                },
            )
            .await
            .expect_err("the root is depth 0");
        assert!(
            matches!(
                &error,
                ServiceError::Write(WriteError::PolicyDenied { operation: "move", reason, .. })
                    if reason.contains("vault root")
            ),
            "{error:?}"
        );
        assert!(fixture.root.path().join("Notes/Alpha.md").exists());

        // The same rule still moves the file into a top-level folder.
        fixture
            .service
            .move_vault_file(
                &fixture.auth,
                MoveVaultFileRequest {
                    id: "Notes/Alpha.md".to_string(),
                    to_folder: "Areas".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect("a top-level folder is depth 1");
    }

    #[tokio::test]
    async fn top_level_folder_operations_follow_policy() {
        // Allowed everywhere: a folder moves to the top level, and top-level
        // folders are created, renamed and deleted.
        let fixture = fixture(root_policy(AccessMatcher::allow_all())).await;
        add_file(&fixture, "Areas/Project/Note.md", "# Note\n").await;
        let moved = fixture
            .service
            .move_vault_folder(
                &fixture.auth,
                MoveVaultFolderRequest {
                    path: "Areas/Project".to_string(),
                    parent: String::new(),
                },
            )
            .await
            .expect("a folder moves to the top level");
        assert_eq!(moved.path, "Project");
        assert!(fixture.root.path().join("Project/Note.md").exists());
        fixture
            .service
            .create_vault_folder(
                &fixture.auth,
                CreateVaultFolderRequest {
                    path: "Inbox".to_string(),
                },
            )
            .await
            .expect("top-level create");
        let renamed = fixture
            .service
            .rename_vault_folder(
                &fixture.auth,
                RenameVaultFolderRequest {
                    path: "Inbox".to_string(),
                    name: "Intake".to_string(),
                },
            )
            .await
            .expect("top-level rename");
        assert_eq!(renamed.path, "Intake");
        fixture
            .service
            .delete_vault_folder(&fixture.auth, "Intake")
            .await
            .expect("top-level delete");
        assert!(!fixture.root.path().join("Intake").exists());

        // `min_depth: 2` refuses each of them, because a top-level folder is
        // depth 1.
        let locked = fixture_with_top_level_locked().await;
        add_file(&locked, "Areas/Project/Note.md", "# Note\n").await;
        std::fs::create_dir_all(locked.root.path().join("Top")).unwrap();
        let refusals = [
            (
                "folders:move",
                locked
                    .service
                    .move_vault_folder(
                        &locked.auth,
                        MoveVaultFolderRequest {
                            path: "Areas/Project".to_string(),
                            parent: "/".to_string(),
                        },
                    )
                    .await
                    .map(drop),
            ),
            (
                "folders:create",
                locked
                    .service
                    .create_vault_folder(
                        &locked.auth,
                        CreateVaultFolderRequest {
                            path: "Inbox".to_string(),
                        },
                    )
                    .await
                    .map(drop),
            ),
            (
                "folders:rename",
                locked
                    .service
                    .rename_vault_folder(
                        &locked.auth,
                        RenameVaultFolderRequest {
                            path: "Top".to_string(),
                            name: "Renamed".to_string(),
                        },
                    )
                    .await
                    .map(drop),
            ),
            (
                "folders:delete",
                locked
                    .service
                    .delete_vault_folder(&locked.auth, "Top")
                    .await
                    .map(drop),
            ),
        ];
        for (operation, result) in refusals {
            let error = result.expect_err(operation);
            assert!(
                matches!(&error, ServiceError::Write(WriteError::PolicyDenied { operation: denied, .. }) if *denied == operation),
                "{operation}: {error:?}"
            );
        }
        assert!(locked.root.path().join("Areas/Project/Note.md").exists());
        assert!(locked.root.path().join("Top").is_dir());
        assert!(!locked.root.path().join("Inbox").exists());
    }

    async fn fixture_with_top_level_locked() -> Fixture {
        fixture(root_policy(AccessMatcher {
            min_depth: Some(2),
            ..Default::default()
        }))
        .await
    }

    #[tokio::test]
    async fn a_batch_moves_files_and_folders_to_the_vault_root() {
        let fixture = fixture(root_policy(AccessMatcher::allow_all())).await;
        add_file(&fixture, "Notes/Alpha.md", "# Alpha\n").await;
        add_file(&fixture, "Areas/Project/Note.md", "# Note\n").await;
        let items = || {
            vec![
                batch_item(serde_json::json!({
                    "op": "move_file",
                    "id": "Notes/Alpha.md",
                    "to_folder": "",
                })),
                batch_item(serde_json::json!({
                    "op": "move_folder",
                    "path": "Areas/Project",
                    "parent": "/",
                })),
            ]
        };

        let dry_run = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                crate::batch_api::ApplyVaultChangesRequest {
                    dry_run: true,
                    items: items(),
                },
            )
            .await
            .expect("dry run");
        assert_eq!(dry_run.summary.destination_folders.get(""), Some(&1));

        fixture
            .service
            .apply_vault_changes(&fixture.auth, batch_request(items()))
            .await
            .expect("batch");
        assert!(fixture.root.path().join("Alpha.md").exists());
        assert!(fixture.root.path().join("Project/Note.md").exists());
        assert!(!fixture.root.path().join("Areas/Project").exists());
    }
}

#[cfg(test)]
mod path_spelling_tests {
    //! A request may spell a path with a redundant separator, a `.` segment or a
    //! trailing separator. Such a spelling names the file the vault holds, so no
    //! right may answer differently for it: a deny rule protects the file it
    //! names, and an allow rule applies to the path it selects.

    use std::collections::BTreeMap;
    use std::sync::Arc;

    use chrono::Utc;
    use tempfile::tempdir;

    use super::{
        CreateVaultFolderRequest, DeleteVaultFileRequest, MoveVaultFileRequest,
        MoveVaultFolderRequest, RenameVaultFileRequest, RenameVaultFolderRequest, ServiceError,
        VaultBridgeService, VaultFileReadOptions,
    };
    use crate::authorization::{
        AccessMatcher, AccessPolicy, AccessRule, AuthContext, ContextName, FolderPolicy,
    };
    use crate::filesystem::FilesystemSource;
    use crate::model::{NoteId, SelectionResult};
    use crate::new_note::{
        NewNoteFileType, NewNoteRequest, UpdateVaultFileTagsRequest, WriteError,
    };
    use crate::store::{RecoveredVaultFileState, VaultStore};

    /// The folder every right's deny rule names, two segments deep so a spelling
    /// can put its redundancy inside the prefix.
    const SENSITIVE: &str = "Protected/Sensitive";

    struct Fixture {
        root: tempfile::TempDir,
        source: Arc<FilesystemSource>,
        store: VaultStore,
        service: VaultBridgeService,
        auth: AuthContext,
    }

    async fn fixture(policy: AccessPolicy) -> Fixture {
        let store = VaultStore::new(10);
        store
            .set_authorization_config(BTreeMap::from([("agent".to_string(), policy)]))
            .await;
        let root = tempdir().unwrap();
        let source = Arc::new(FilesystemSource::new(root.path()).unwrap());
        let service = VaultBridgeService::new_with_filesystem(store.clone(), source.clone(), None);
        let auth = AuthContext::new(ContextName::new("agent"), "test:agent".into());
        Fixture {
            root,
            source,
            store,
            service,
            auth,
        }
    }

    async fn add_file(fixture: &Fixture, path: &str, content: &str) {
        if let Some(parent) = std::path::Path::new(path).parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(fixture.root.path().join(parent)).unwrap();
        }
        let revision = fixture.source.create(path, content).await.unwrap();
        fixture
            .store
            .project_filesystem_file(RecoveredVaultFileState {
                path: path.to_string(),
                content: content.to_string(),
                file_type: NewNoteFileType::from_path(path).unwrap(),
                couchdb_rev: revision,
                created_at: Some(Utc::now()),
                updated_at: Utc::now(),
            })
            .await
            .unwrap();
    }

    async fn revision_of(fixture: &Fixture, path: &str) -> String {
        crate::store::whole_file_revision(&fixture.source.read(path).await.unwrap().content)
    }

    fn allow() -> AccessRule {
        AccessRule::allow(AccessMatcher::allow_all())
    }

    /// Denies the sensitive folder in every right and grants everything else, so
    /// a request that reaches the file behind the deny is the only failure.
    fn protected_policy() -> AccessPolicy {
        let deny = || {
            AccessRule::deny(AccessMatcher {
                path_prefix: Some(SENSITIVE.to_string()),
                ..Default::default()
            })
        };
        AccessPolicy {
            read: vec![deny(), allow()],
            create: vec![deny(), allow()],
            edit: vec![deny(), allow()],
            r#move: vec![deny(), allow()],
            rename: vec![deny(), allow()],
            delete: vec![deny(), allow()],
            tag: vec![
                deny(),
                AccessRule::allow(AccessMatcher {
                    tag_patterns: vec!["space/*".to_string()],
                    ..Default::default()
                }),
            ],
            folders: FolderPolicy {
                create: vec![deny(), allow()],
                rename: vec![deny(), allow()],
                r#move: vec![deny(), allow()],
                delete: vec![deny(), allow()],
            },
        }
    }

    /// Every right granted, so a spelling that fails here names the wrong file
    /// rather than meeting a rule.
    fn all_rights_policy() -> AccessPolicy {
        AccessPolicy::admin()
    }

    /// The protected policy with `read` opened, so a test can see the right it is
    /// about rather than the read refusal in front of it.
    fn protected_policy_with_read() -> AccessPolicy {
        AccessPolicy {
            read: vec![allow()],
            ..protected_policy()
        }
    }

    /// The three redundant spellings of one vault path: the doubled separator
    /// and the `.` segment fall inside the parent folder, where the deny rule
    /// spans the boundary the spelling moves; the trailing separator names the
    /// same file.
    fn spellings(path: &str) -> Vec<String> {
        let (first, rest) = path.split_once('/').expect("a nested path");
        vec![
            format!("{first}//{rest}"),
            format!("{first}/./{rest}"),
            format!("{path}/"),
        ]
    }

    fn delete_request(id: &str, revision: Option<&str>) -> DeleteVaultFileRequest {
        DeleteVaultFileRequest {
            id: id.to_string(),
            expected_revision: revision.map(str::to_string),
        }
    }

    fn is_denied(error: &ServiceError, operation: &str) -> bool {
        matches!(
            error,
            ServiceError::Write(WriteError::PolicyDenied {
                operation: denied,
                ..
            }) if *denied == operation
        )
    }

    fn is_refused(error: &ServiceError) -> bool {
        matches!(
            error,
            ServiceError::Write(WriteError::InvalidUpdate { .. })
                | ServiceError::Write(WriteError::InvalidCreate { .. })
                | ServiceError::BadRequest(_)
        )
    }

    fn batch_item(json: serde_json::Value) -> crate::batch_api::VaultChangeItem {
        serde_json::from_value(json).expect("item parses")
    }

    fn batch_request(
        items: Vec<crate::batch_api::VaultChangeItem>,
    ) -> crate::batch_api::ApplyVaultChangesRequest {
        crate::batch_api::ApplyVaultChangesRequest {
            dry_run: false,
            items,
        }
    }

    fn create_request(value: serde_json::Value) -> NewNoteRequest {
        serde_json::from_value(value).expect("request parses")
    }

    fn edit_request(content: &str, revision: Option<&str>) -> crate::new_note::UpdateNoteRequest {
        serde_json::from_value(serde_json::json!({
            "content": content,
            "expected_revision": revision,
        }))
        .expect("request parses")
    }

    #[tokio::test]
    async fn a_read_is_decided_on_the_file_a_redundant_spelling_names() {
        let allowed = fixture(all_rights_policy()).await;
        add_file(&allowed, "Protected/Sensitive/Note.md", "# Note\n").await;
        for spelling in spellings("Protected/Sensitive/Note.md") {
            let id = allowed
                .service
                .resolve_file_id(&allowed.auth, &spelling)
                .await
                .unwrap_or_else(|error| panic!("{spelling}: {error:?}"));
            let file = allowed
                .service
                .get_vault_file(&allowed.auth, &id)
                .await
                .unwrap_or_else(|error| panic!("{spelling}: {error:?}"));
            assert_eq!(file.path, "Protected/Sensitive/Note.md", "{spelling}");
        }

        let denied = fixture(protected_policy()).await;
        add_file(&denied, "Protected/Sensitive/Note.md", "# Note\n").await;
        for spelling in spellings("Protected/Sensitive/Note.md") {
            let id = denied
                .service
                .resolve_file_id(&denied.auth, &spelling)
                .await
                .expect("the spelling names the file");
            let error = denied
                .service
                .get_vault_file(&denied.auth, &id)
                .await
                .expect_err("the deny rule hides the file");
            assert!(
                matches!(error, ServiceError::NotFound),
                "{spelling}: {error:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_read_selection_is_decided_on_the_file_a_redundant_spelling_names() {
        // The reference grammar decides which characters, or which canvas node
        // text, a read returns; the spelling of the path must not decide which
        // file those characters come from.
        let note = "one\ntwo\nthree\n";
        let canvas = serde_json::json!({
            "nodes": [
                {"id": "n1", "type": "text", "text": "hello world", "x": 0, "y": 0, "width": 10, "height": 10}
            ],
            "edges": []
        })
        .to_string();

        let allowed = fixture(all_rights_policy()).await;
        add_file(&allowed, "Protected/Sensitive/Note.md", note).await;
        add_file(&allowed, "Protected/Sensitive/Board.canvas", &canvas).await;
        for spelling in spellings("Protected/Sensitive/Note.md") {
            let reference = format!("obsidian://obts?path={spelling}&lines=2:1-2:3");
            let resolved = allowed
                .service
                .resolve_file_reference(&allowed.auth, &reference)
                .await
                .unwrap_or_else(|error| panic!("{spelling}: {error:?}"));
            assert_eq!(
                resolved.id.as_str(),
                "Protected/Sensitive/Note.md",
                "{spelling}"
            );
            let read = allowed
                .service
                .read_vault_file(&allowed.auth, resolved, VaultFileReadOptions::default())
                .await
                .unwrap_or_else(|error| panic!("{spelling}: {error:?}"));
            let Some(SelectionResult::Lines {
                start,
                end,
                start_column,
                end_column,
                text,
                truncated,
            }) = read.read.selection
            else {
                panic!("{spelling}: expected a character range");
            };
            assert_eq!(
                (start, end, start_column, end_column, truncated),
                (2, 2, Some(1), Some(3), false),
                "{spelling}"
            );
            assert_eq!(text, "two", "{spelling}");
        }
        for spelling in spellings("Protected/Sensitive/Board.canvas") {
            let reference = format!("obsidian://obts?path={spelling}&nodes=n1&lines=1:1-1:5");
            let resolved = allowed
                .service
                .resolve_file_reference(&allowed.auth, &reference)
                .await
                .unwrap_or_else(|error| panic!("{spelling}: {error:?}"));
            assert_eq!(
                resolved.id.as_str(),
                "Protected/Sensitive/Board.canvas",
                "{spelling}"
            );
            let read = allowed
                .service
                .read_vault_file(&allowed.auth, resolved, VaultFileReadOptions::default())
                .await
                .unwrap_or_else(|error| panic!("{spelling}: {error:?}"));
            let Some(SelectionResult::NodeText {
                node_id,
                start,
                end,
                start_column,
                end_column,
                text,
                truncated,
            }) = read.read.selection
            else {
                panic!("{spelling}: expected canvas node text");
            };
            assert_eq!(
                (start, end, start_column, end_column, truncated),
                (1, 1, Some(1), Some(5), false),
                "{spelling}"
            );
            assert_eq!(
                (node_id.as_str(), text.as_str()),
                ("n1", "hello"),
                "{spelling}"
            );
        }

        let denied = fixture(protected_policy()).await;
        add_file(&denied, "Protected/Sensitive/Note.md", note).await;
        add_file(&denied, "Protected/Sensitive/Board.canvas", &canvas).await;
        for reference in [
            "obsidian://obts?path=Protected//Sensitive/Note.md&lines=2:1-2:3".to_string(),
            "obsidian://obts?path=Protected/./Sensitive/Note.md&lines=2:1-2:3".to_string(),
            "obsidian://obts?path=Protected//Sensitive/Board.canvas&nodes=n1&lines=1:1-1:5"
                .to_string(),
        ] {
            let resolved = denied
                .service
                .resolve_file_reference(&denied.auth, &reference)
                .await
                .expect("the spelling names the file");
            let error = denied
                .service
                .read_vault_file(&denied.auth, resolved, VaultFileReadOptions::default())
                .await
                .expect_err("the deny rule hides the file");
            assert!(
                matches!(error, ServiceError::NotFound),
                "{reference}: {error:?}"
            );
        }
    }

    #[tokio::test]
    async fn an_opaque_read_is_decided_on_the_file_a_redundant_spelling_names() {
        // A file the bridge does not parse is read straight from disk, so this is
        // the only read path that decides its policy without the note index.
        let allowed = fixture(all_rights_policy()).await;
        std::fs::create_dir_all(allowed.root.path().join("Protected/Sensitive")).unwrap();
        std::fs::write(
            allowed.root.path().join("Protected/Sensitive/data.json"),
            "{\"a\":1}\n",
        )
        .unwrap();
        for spelling in spellings("Protected/Sensitive/data.json") {
            let id = allowed
                .service
                .resolve_file_id(&allowed.auth, &spelling)
                .await
                .unwrap_or_else(|error| panic!("{spelling}: {error:?}"));
            let file = allowed
                .service
                .get_vault_file(&allowed.auth, &id)
                .await
                .unwrap_or_else(|error| panic!("{spelling}: {error:?}"));
            assert_eq!(file.path, "Protected/Sensitive/data.json", "{spelling}");
        }

        let denied = fixture(protected_policy()).await;
        std::fs::create_dir_all(denied.root.path().join("Protected/Sensitive")).unwrap();
        std::fs::write(
            denied.root.path().join("Protected/Sensitive/data.json"),
            "{\"a\":1}\n",
        )
        .unwrap();
        for spelling in spellings("Protected/Sensitive/data.json") {
            let id = denied
                .service
                .resolve_file_id(&denied.auth, &spelling)
                .await
                .expect("the spelling names the file");
            let error = denied
                .service
                .get_vault_file(&denied.auth, &id)
                .await
                .expect_err("the deny rule hides the file");
            assert!(
                matches!(error, ServiceError::NotFound),
                "{spelling}: {error:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_create_refuses_a_spelling_that_names_a_denied_folder() {
        let fixture = fixture(protected_policy()).await;

        // An exact path is validated, so a redundant separator never reaches the
        // create rule as a path of its own.
        let by_path = fixture
            .service
            .create_vault_file(
                &fixture.auth,
                create_request(serde_json::json!({
                    "title": "New",
                    "content": "# New\n",
                    "path": "Protected//Sensitive/New.md",
                })),
            )
            .await
            .expect_err("the spelling is not a vault path");
        assert!(is_refused(&by_path), "{by_path:?}");

        // A chosen folder trims its separators before the policy sees it, and the
        // deny rule still refuses the folder it names.
        let by_folder = fixture
            .service
            .create_vault_file(
                &fixture.auth,
                create_request(serde_json::json!({
                    "title": "New",
                    "content": "# New\n",
                    "folder": "/Protected/Sensitive/",
                })),
            )
            .await
            .expect_err("the deny rule protects the folder");
        assert!(is_denied(&by_folder, "create"), "{by_folder:?}");
        assert!(
            !fixture
                .root
                .path()
                .join("Protected/Sensitive/New.md")
                .exists()
        );
    }

    #[tokio::test]
    async fn a_delete_is_denied_however_the_request_spells_the_path() {
        let fixture = fixture(protected_policy_with_read()).await;
        add_file(&fixture, "Protected/Sensitive/Note.md", "# Note\n").await;
        let revision = revision_of(&fixture, "Protected/Sensitive/Note.md").await;

        for spelling in spellings("Protected/Sensitive/Note.md") {
            let error = fixture
                .service
                .delete_vault_file(&fixture.auth, delete_request(&spelling, Some(&revision)))
                .await
                .expect_err("the deny rule protects the file");
            assert!(is_denied(&error, "delete"), "{spelling}: {error:?}");
            assert!(
                fixture
                    .root
                    .path()
                    .join("Protected/Sensitive/Note.md")
                    .exists(),
                "{spelling} deleted the file the deny rule protects"
            );
        }
    }

    #[tokio::test]
    async fn a_delete_of_an_unreadable_file_is_missing_however_the_path_is_spelled() {
        // Delete is allowed everywhere; read is not, and an unreadable file is
        // answered as missing rather than as a policy refusal.
        let fixture = fixture(AccessPolicy {
            delete: vec![allow()],
            ..protected_policy()
        })
        .await;
        add_file(&fixture, "Protected/Sensitive/Note.md", "# Note\n").await;
        let revision = revision_of(&fixture, "Protected/Sensitive/Note.md").await;

        for spelling in spellings("Protected/Sensitive/Note.md") {
            let error = fixture
                .service
                .delete_vault_file(&fixture.auth, delete_request(&spelling, Some(&revision)))
                .await
                .expect_err("an unreadable file is not deleted");
            assert!(
                matches!(error, ServiceError::NotFound),
                "{spelling}: {error:?}"
            );
            assert!(
                fixture
                    .root
                    .path()
                    .join("Protected/Sensitive/Note.md")
                    .exists(),
                "{spelling} deleted a file the context cannot read"
            );
        }
    }

    #[tokio::test]
    async fn a_batch_delete_is_denied_however_the_item_spells_the_path() {
        let fixture = fixture(protected_policy_with_read()).await;
        add_file(&fixture, "Protected/Sensitive/Note.md", "# Note\n").await;
        let revision = revision_of(&fixture, "Protected/Sensitive/Note.md").await;

        for spelling in spellings("Protected/Sensitive/Note.md") {
            let error = fixture
                .service
                .apply_vault_changes(
                    &fixture.auth,
                    batch_request(vec![batch_item(serde_json::json!({
                        "op": "delete_file",
                        "id": spelling,
                        "expected_revision": revision,
                    }))]),
                )
                .await
                .expect_err("the deny rule protects the file");
            let detail = format!("{error:?}");
            assert!(detail.contains("denied"), "{spelling}: {detail}");
            assert!(
                fixture
                    .root
                    .path()
                    .join("Protected/Sensitive/Note.md")
                    .exists(),
                "{spelling} deleted the file the deny rule protects"
            );
        }
    }

    #[tokio::test]
    async fn a_delete_applies_to_the_file_a_redundant_spelling_names() {
        let fixture = fixture(all_rights_policy()).await;
        add_file(&fixture, "Protected/Sensitive/Note.md", "# Note\n").await;
        let revision = revision_of(&fixture, "Protected/Sensitive/Note.md").await;

        let response = fixture
            .service
            .delete_vault_file(
                &fixture.auth,
                delete_request("Protected//Sensitive/Note.md", Some(&revision)),
            )
            .await
            .expect("the spelling names the file");

        assert_eq!(response.id.as_str(), "Protected/Sensitive/Note.md");
        assert!(
            !fixture
                .root
                .path()
                .join("Protected/Sensitive/Note.md")
                .exists()
        );
    }

    #[tokio::test]
    async fn an_edit_is_denied_however_the_path_is_spelled_and_writes_the_real_path() {
        let denied = fixture(protected_policy_with_read()).await;
        add_file(&denied, "Protected/Sensitive/Note.md", "# Note\n").await;
        let revision = revision_of(&denied, "Protected/Sensitive/Note.md").await;
        let id = denied
            .service
            .resolve_file_id(&denied.auth, "Protected//Sensitive/Note.md")
            .await
            .expect("the spelling names the file");
        let error = denied
            .service
            .edit_vault_file(
                &denied.auth,
                &id,
                edit_request("# Changed\n", Some(&revision)),
            )
            .await
            .expect_err("the deny rule protects the file");
        assert!(is_denied(&error, "edit"), "{error:?}");
        assert_eq!(
            std::fs::read_to_string(denied.root.path().join("Protected/Sensitive/Note.md"))
                .unwrap(),
            "# Note\n"
        );

        let allowed = fixture(all_rights_policy()).await;
        add_file(&allowed, "Protected/Sensitive/Note.md", "# Note\n").await;
        let revision = revision_of(&allowed, "Protected/Sensitive/Note.md").await;
        let id = allowed
            .service
            .resolve_file_id(&allowed.auth, "Protected//Sensitive/Note.md")
            .await
            .expect("the spelling names the file");
        let response = allowed
            .service
            .edit_vault_file(
                &allowed.auth,
                &id,
                edit_request("# Changed\n", Some(&revision)),
            )
            .await
            .expect("edit");
        assert_eq!(response.id.as_str(), "Protected/Sensitive/Note.md");
        let content =
            std::fs::read_to_string(allowed.root.path().join("Protected/Sensitive/Note.md"))
                .unwrap();
        assert!(content.contains("# Changed"), "{content}");
        // The edit must not project a second file under the request spelling.
        assert!(
            allowed
                .store
                .get_vault_file_for_policy(
                    &allowed.auth,
                    &NoteId::new("Protected//Sensitive/Note.md".to_string())
                )
                .await
                .is_none(),
            "the request spelling became a projection row"
        );
    }

    #[tokio::test]
    async fn an_opaque_edit_is_denied_however_the_path_is_spelled() {
        let denied = fixture(protected_policy()).await;
        std::fs::create_dir_all(denied.root.path().join("Protected/Sensitive")).unwrap();
        std::fs::write(
            denied.root.path().join("Protected/Sensitive/data.json"),
            "{\"a\":1}\n",
        )
        .unwrap();
        let revision = crate::store::whole_file_revision_bytes(b"{\"a\":1}\n");

        for spelling in spellings("Protected/Sensitive/data.json") {
            let error = denied
                .service
                .edit_vault_file(
                    &denied.auth,
                    &NoteId::new(spelling.clone()),
                    edit_request("{\"a\":2}\n", Some(&revision)),
                )
                .await
                .expect_err("the deny rule protects the file");
            assert!(
                matches!(error, ServiceError::NotFound) || is_denied(&error, "edit"),
                "{spelling}: {error:?}"
            );
            assert_eq!(
                std::fs::read_to_string(denied.root.path().join("Protected/Sensitive/data.json"))
                    .unwrap(),
                "{\"a\":1}\n",
                "{spelling} rewrote a file the deny rule protects"
            );
        }

        // An edit right over the whole vault does not let the same spelling
        // rewrite a file the context cannot read.
        let read_denied = fixture(AccessPolicy {
            edit: vec![allow()],
            ..protected_policy()
        })
        .await;
        std::fs::create_dir_all(read_denied.root.path().join("Protected/Sensitive")).unwrap();
        std::fs::write(
            read_denied
                .root
                .path()
                .join("Protected/Sensitive/data.json"),
            "{\"a\":1}\n",
        )
        .unwrap();
        let error = read_denied
            .service
            .edit_vault_file(
                &read_denied.auth,
                &NoteId::new("Protected//Sensitive/data.json".to_string()),
                edit_request("{\"a\":2}\n", Some(&revision)),
            )
            .await
            .expect_err("an unreadable file is not editable");
        assert!(matches!(error, ServiceError::NotFound), "{error:?}");
        assert_eq!(
            std::fs::read_to_string(
                read_denied
                    .root
                    .path()
                    .join("Protected/Sensitive/data.json")
            )
            .unwrap(),
            "{\"a\":1}\n"
        );
    }

    #[tokio::test]
    async fn a_rename_is_denied_however_the_path_is_spelled() {
        let denied = fixture(protected_policy_with_read()).await;
        add_file(&denied, "Protected/Sensitive/Note.md", "# Note\n").await;
        for spelling in spellings("Protected/Sensitive/Note.md") {
            let error = denied
                .service
                .rename_vault_file(
                    &denied.auth,
                    RenameVaultFileRequest {
                        id: spelling.clone(),
                        name: "Renamed".to_string(),
                        expected_revision: None,
                    },
                )
                .await
                .expect_err("the deny rule protects the file");
            assert!(is_denied(&error, "rename"), "{spelling}: {error:?}");
            assert!(
                denied
                    .root
                    .path()
                    .join("Protected/Sensitive/Note.md")
                    .exists()
            );
            assert!(
                !denied
                    .root
                    .path()
                    .join("Protected/Sensitive/Renamed.md")
                    .exists()
            );
        }

        let allowed = fixture(all_rights_policy()).await;
        add_file(&allowed, "Protected/Sensitive/Note.md", "# Note\n").await;
        let response = allowed
            .service
            .rename_vault_file(
                &allowed.auth,
                RenameVaultFileRequest {
                    id: "Protected//Sensitive/Note.md".to_string(),
                    name: "Renamed".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect("rename");
        assert_eq!(response.id.as_str(), "Protected/Sensitive/Renamed.md");
    }

    #[tokio::test]
    async fn a_move_is_denied_however_the_source_and_destination_are_spelled() {
        let fixture = fixture(protected_policy_with_read()).await;
        add_file(&fixture, "Protected/Sensitive/Note.md", "# Note\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();
        std::fs::create_dir_all(fixture.root.path().join("Protected/Sensitive/Inner")).unwrap();
        add_file(&fixture, "Areas/Mover.md", "# Mover\n").await;

        for spelling in spellings("Protected/Sensitive/Note.md") {
            let error = fixture
                .service
                .move_vault_file(
                    &fixture.auth,
                    MoveVaultFileRequest {
                        id: spelling.clone(),
                        to_folder: "Areas".to_string(),
                        expected_revision: None,
                    },
                )
                .await
                .expect_err("the deny rule protects the file");
            assert!(is_denied(&error, "move"), "{spelling}: {error:?}");
            assert!(
                fixture
                    .root
                    .path()
                    .join("Protected/Sensitive/Note.md")
                    .exists()
            );
            assert!(!fixture.root.path().join("Areas/Note.md").exists());
        }

        // A destination folder is validated, so a redundant separator cannot
        // reach inside the folder the deny rule protects.
        let error = fixture
            .service
            .move_vault_file(
                &fixture.auth,
                MoveVaultFileRequest {
                    id: "Areas/Mover.md".to_string(),
                    to_folder: "Protected//Sensitive/Inner".to_string(),
                    expected_revision: None,
                },
            )
            .await
            .expect_err("the destination is not a vault folder path");
        assert!(is_refused(&error), "{error:?}");
        assert!(fixture.root.path().join("Areas/Mover.md").exists());
    }

    #[tokio::test]
    async fn a_tag_update_is_denied_however_the_path_is_spelled() {
        let fixture = fixture(protected_policy_with_read()).await;
        add_file(&fixture, "Protected/Sensitive/Note.md", "# Note\n").await;
        let revision = revision_of(&fixture, "Protected/Sensitive/Note.md").await;

        for spelling in spellings("Protected/Sensitive/Note.md") {
            let error = fixture
                .service
                .update_vault_file_tags(
                    &fixture.auth,
                    UpdateVaultFileTagsRequest {
                        id: spelling.clone(),
                        add: vec!["space/work".to_string()],
                        remove: Vec::new(),
                        expected_revision: Some(revision.clone()),
                    },
                )
                .await
                .expect_err("the deny rule protects the file");
            assert!(is_denied(&error, "tag"), "{spelling}: {error:?}");
            assert_eq!(
                std::fs::read_to_string(fixture.root.path().join("Protected/Sensitive/Note.md"))
                    .unwrap(),
                "# Note\n"
            );
        }
    }

    #[tokio::test]
    async fn folder_operations_refuse_a_spelling_that_names_a_denied_folder() {
        let fixture = fixture(protected_policy()).await;
        std::fs::create_dir_all(fixture.root.path().join("Protected/Sensitive/Empty")).unwrap();

        let created = fixture
            .service
            .create_vault_folder(
                &fixture.auth,
                CreateVaultFolderRequest {
                    path: "Protected//Sensitive/New".to_string(),
                },
            )
            .await
            .expect_err("the spelling is not a vault folder path");
        assert!(is_refused(&created), "{created:?}");
        let renamed = fixture
            .service
            .rename_vault_folder(
                &fixture.auth,
                RenameVaultFolderRequest {
                    path: "Protected//Sensitive/Empty".to_string(),
                    name: "Renamed".to_string(),
                },
            )
            .await
            .expect_err("the spelling is not a vault folder path");
        assert!(is_refused(&renamed), "{renamed:?}");
        let moved = fixture
            .service
            .move_vault_folder(
                &fixture.auth,
                MoveVaultFolderRequest {
                    path: "Protected//Sensitive/Empty".to_string(),
                    parent: String::new(),
                },
            )
            .await
            .expect_err("the spelling is not a vault folder path");
        assert!(is_refused(&moved), "{moved:?}");
        let deleted = fixture
            .service
            .delete_vault_folder(&fixture.auth, "Protected//Sensitive/Empty")
            .await
            .expect_err("the spelling is not a vault folder path");
        assert!(is_refused(&deleted), "{deleted:?}");
        assert!(
            fixture
                .root
                .path()
                .join("Protected/Sensitive/Empty")
                .is_dir()
        );

        // The separators a folder operation trims are a spelling of the same
        // denied folder, and the deny rule still refuses it.
        let trimmed = fixture
            .service
            .delete_vault_folder(&fixture.auth, "/Protected/Sensitive/Empty/")
            .await
            .expect_err("the deny rule protects the folder");
        assert!(is_denied(&trimmed, "folders:delete"), "{trimmed:?}");
        assert!(
            fixture
                .root
                .path()
                .join("Protected/Sensitive/Empty")
                .is_dir()
        );
    }

    #[tokio::test]
    async fn batch_items_that_take_an_id_are_denied_however_the_id_is_spelled() {
        let fixture = fixture(protected_policy_with_read()).await;
        add_file(&fixture, "Protected/Sensitive/Note.md", "# Note\n").await;
        add_file(&fixture, "Protected/Sensitive/Mover.md", "# Mover\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();
        let revision = revision_of(&fixture, "Protected/Sensitive/Note.md").await;

        for item in [
            serde_json::json!({
                "op": "move_file",
                "id": "Protected//Sensitive/Mover.md",
                "to_folder": "Areas",
            }),
            serde_json::json!({
                "op": "rename_file",
                "id": "Protected//Sensitive/Note.md",
                "name": "Renamed",
            }),
            serde_json::json!({
                "op": "update_tags",
                "id": "Protected//Sensitive/Note.md",
                "add": ["space/work"],
                "expected_revision": revision,
            }),
            serde_json::json!({
                "op": "delete_file",
                "id": "Protected//Sensitive/Note.md",
                "expected_revision": revision,
            }),
        ] {
            let error = fixture
                .service
                .apply_vault_changes(&fixture.auth, batch_request(vec![batch_item(item.clone())]))
                .await
                .expect_err("the deny rule protects the file");
            let detail = format!("{error:?}");
            assert!(detail.contains("denied"), "{item}: {detail}");
            assert!(
                fixture
                    .root
                    .path()
                    .join("Protected/Sensitive/Mover.md")
                    .exists()
            );
            assert!(
                fixture
                    .root
                    .path()
                    .join("Protected/Sensitive/Note.md")
                    .exists()
            );
            assert!(!fixture.root.path().join("Areas/Mover.md").exists());
            assert!(
                !fixture
                    .root
                    .path()
                    .join("Protected/Sensitive/Renamed.md")
                    .exists()
            );
        }
    }

    #[tokio::test]
    async fn batch_items_that_take_a_path_refuse_a_spelling_inside_a_denied_folder() {
        let fixture = fixture(protected_policy()).await;
        std::fs::create_dir_all(fixture.root.path().join("Protected/Sensitive/Empty")).unwrap();
        std::fs::create_dir_all(fixture.root.path().join("Areas/Mover")).unwrap();

        for item in [
            serde_json::json!({
                "op": "write_file",
                "path": "Protected//Sensitive/new.json",
                "content": "{}\n",
            }),
            serde_json::json!({"op": "create_folder", "path": "Protected//Sensitive/New"}),
            serde_json::json!({
                "op": "rename_folder",
                "path": "Protected//Sensitive/Empty",
                "name": "Renamed",
            }),
            serde_json::json!({"op": "move_folder", "path": "Areas//Mover", "parent": ""}),
            serde_json::json!({"op": "delete_folder", "path": "Protected//Sensitive/Empty"}),
        ] {
            let error = fixture
                .service
                .apply_vault_changes(&fixture.auth, batch_request(vec![batch_item(item.clone())]))
                .await
                .expect_err("the spelling is not a vault path");
            let detail = format!("{error:?}");
            assert!(detail.contains("not a valid vault"), "{item}: {detail}");
        }
        assert!(
            !fixture
                .root
                .path()
                .join("Protected/Sensitive/new.json")
                .exists()
        );
        assert!(!fixture.root.path().join("Protected/Sensitive/New").exists());
        assert!(
            fixture
                .root
                .path()
                .join("Protected/Sensitive/Empty")
                .is_dir()
        );
        assert!(fixture.root.path().join("Areas/Mover").is_dir());
    }

    #[tokio::test]
    async fn a_batch_move_and_rename_apply_to_the_file_a_redundant_spelling_names() {
        let fixture = fixture(all_rights_policy()).await;
        add_file(&fixture, "Protected/Sensitive/Mover.md", "# Mover\n").await;
        add_file(&fixture, "Protected/Sensitive/Renamed.md", "# Rename\n").await;
        std::fs::create_dir_all(fixture.root.path().join("Areas")).unwrap();

        let response = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                batch_request(vec![
                    batch_item(serde_json::json!({
                        "op": "move_file",
                        "id": "Protected//Sensitive/Mover.md",
                        "to_folder": "Areas",
                    })),
                    batch_item(serde_json::json!({
                        "op": "rename_file",
                        "id": "Protected//Sensitive/Renamed.md",
                        "name": "Done",
                    })),
                ]),
            )
            .await
            .expect("the spelling names the file");

        assert_eq!(response.items_applied, 2);
        assert!(fixture.root.path().join("Areas/Mover.md").exists());
        assert!(
            !fixture
                .root
                .path()
                .join("Protected/Sensitive/Mover.md")
                .exists()
        );
        assert!(
            fixture
                .root
                .path()
                .join("Protected/Sensitive/Done.md")
                .exists()
        );
        assert!(
            !fixture
                .root
                .path()
                .join("Protected/Sensitive/Renamed.md")
                .exists()
        );
    }

    #[tokio::test]
    async fn a_batch_tag_update_applies_to_the_file_a_redundant_spelling_names() {
        let fixture = fixture(all_rights_policy()).await;
        add_file(&fixture, "Protected/Sensitive/Note.md", "# Note\n").await;
        let revision = revision_of(&fixture, "Protected/Sensitive/Note.md").await;

        let response = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                batch_request(vec![batch_item(serde_json::json!({
                    "op": "update_tags",
                    "id": "Protected//Sensitive/Note.md",
                    "add": ["space/work"],
                    "expected_revision": revision,
                }))]),
            )
            .await
            .expect("the spelling names the file");

        assert_eq!(response.items_applied, 1);
        assert_eq!(response.summary.added_tags.get("space/work"), Some(&1));
        let content =
            std::fs::read_to_string(fixture.root.path().join("Protected/Sensitive/Note.md"))
                .unwrap();
        assert!(content.contains("space/work"), "{content}");
    }
}

#[cfg(test)]
mod obts_tests {
    use std::collections::BTreeMap;
    use std::sync::Arc;

    use chrono::Utc;
    use tempfile::tempdir;

    use super::{ServiceError, VaultBridgeService, maintenance_status};
    use crate::authorization::{AccessMatcher, AccessPolicy, AccessRule, AuthContext, ContextName};
    use crate::config::AppConfig;
    use crate::filesystem::FilesystemSource;
    use crate::model::NoteId;
    use crate::new_note::{
        NewNoteFileType, NewNotePathSettings, NewNoteRequest, UpdateNoteRequest, WriteError,
    };
    use crate::runtime_config::RuntimeConfigState;
    use crate::store::{RecoveredVaultFileState, VaultStore};

    #[tokio::test]
    async fn ignored_note_and_vault_file_writes_remain_local() {
        let store = VaultStore::new(10);
        store
            .set_authorization_config(BTreeMap::from([
                ("admin".into(), AccessPolicy::admin()),
                (
                    "reader".into(),
                    AccessPolicy {
                        read: vec![
                            AccessRule::deny(AccessMatcher {
                                tags_any: vec!["private".into()],
                                ..Default::default()
                            }),
                            AccessRule::allow(AccessMatcher::allow_all()),
                        ],
                        ..Default::default()
                    },
                ),
            ]))
            .await;
        let root = tempdir().unwrap();
        let source = Arc::new(FilesystemSource::new(root.path()).unwrap());
        for (path, content, file_type) in [
            ("Note.md", "# Note\n", NewNoteFileType::Md),
            ("Data.base", "views: []\n", NewNoteFileType::Base),
        ] {
            let revision = source.create(path, content).await.unwrap();
            store
                .project_filesystem_file(RecoveredVaultFileState {
                    path: path.into(),
                    content: content.into(),
                    file_type,
                    couchdb_rev: revision,
                    created_at: Some(Utc::now()),
                    updated_at: Utc::now(),
                })
                .await
                .unwrap();
        }
        let service = VaultBridgeService::new_with_filesystem(store.clone(), source.clone(), None);
        let auth = AuthContext::new(ContextName::new("admin"), "test:admin".into());
        std::fs::write(root.path().join(".gitignore"), "*.md\n*.base\n").unwrap();
        let new_request = |file_type| NewNoteRequest {
            path: None,
            content_encoding: Default::default(),
            title: "new".into(),
            content: if file_type == NewNoteFileType::Base {
                "views: []\n"
            } else {
                "new"
            }
            .into(),
            template_id: None,
            file_type,
            folder: None,
        };
        let note = service
            .create_note(&auth, new_request(NewNoteFileType::Md))
            .await
            .unwrap();
        let file = service
            .create_vault_file(&auth, new_request(NewNoteFileType::Base))
            .await
            .unwrap();
        assert!(
            std::fs::read_to_string(root.path().join(note.id.as_str()))
                .unwrap()
                .ends_with("\nnew\n")
        );
        assert_eq!(
            std::fs::read_to_string(root.path().join(file.id.as_str())).unwrap(),
            "views: []\n"
        );
        assert!(store.get_note_for_policy(&auth, &note.id).await.is_none());
        let note_before = std::fs::read_to_string(root.path().join(note.id.as_str())).unwrap();
        let note_read = service.get_vault_file(&auth, &note.id).await.unwrap();
        assert_eq!(
            note_read.revision,
            crate::store::whole_file_revision(&note_before)
        );
        let reader = AuthContext::new(ContextName::new("reader"), "test:reader".into());
        source
            .create("Private.md", "---\ntags:\n- private\n---\n\nprivate body\n")
            .await
            .unwrap();
        assert!(matches!(
            service
                .get_vault_file(&reader, &NoteId::new("Private.md"))
                .await,
            Err(ServiceError::NotFound)
        ));
        assert!(
            service
                .get_vault_file(&auth, &NoteId::new("Private.md"))
                .await
                .is_ok()
        );
        assert!(matches!(
            service
                .update_note(
                    &reader,
                    &note.id,
                    UpdateNoteRequest {
                        content_encoding: Default::default(),
                        content: Some("forbidden".into()),
                        content_patch: None,
                        tags: None,
                        metadata: None,
                        expected_revision: Some(crate::store::whole_file_revision(&note_before)),
                    }
                )
                .await,
            Err(ServiceError::Write(WriteError::PolicyDenied { .. }))
        ));
        assert_eq!(
            std::fs::read_to_string(root.path().join(note.id.as_str())).unwrap(),
            note_before
        );
        service
            .update_note(
                &auth,
                &note.id,
                UpdateNoteRequest {
                    content_encoding: Default::default(),
                    content: Some("local edit".into()),
                    content_patch: None,
                    tags: None,
                    metadata: None,
                    expected_revision: Some(crate::store::whole_file_revision(&note_before)),
                },
            )
            .await
            .unwrap();
        let base_before = std::fs::read_to_string(root.path().join(file.id.as_str())).unwrap();
        service
            .edit_vault_file(
                &auth,
                &file.id,
                UpdateNoteRequest {
                    content_encoding: Default::default(),
                    content: Some("views: []\nfilters: []\n".into()),
                    content_patch: None,
                    tags: None,
                    metadata: None,
                    expected_revision: Some(crate::store::whole_file_revision(&base_before)),
                },
            )
            .await
            .unwrap();
        assert!(
            std::fs::read_to_string(root.path().join(note.id.as_str()))
                .unwrap()
                .ends_with("\nlocal edit\n")
        );
        assert_eq!(
            std::fs::read_to_string(root.path().join(file.id.as_str())).unwrap(),
            "views: []\nfilters: []\n"
        );
        assert!(store.get_note_for_policy(&auth, &note.id).await.is_none());
        assert!(
            store
                .get_vault_file_for_policy(&auth, &file.id)
                .await
                .is_none()
        );
        std::fs::write(root.path().join(".gitignore"), [0xff]).unwrap();
        let note_revision =
            crate::store::whole_file_revision(&source.read("Note.md").await.unwrap().content);
        let edit = UpdateNoteRequest {
            content_encoding: Default::default(),
            content: Some("changed".into()),
            content_patch: None,
            tags: None,
            metadata: None,
            expected_revision: Some(note_revision),
        };
        let accepted = service
            .update_note(&auth, &NoteId::new("Note.md"), edit)
            .await
            .unwrap();
        assert_eq!(accepted.local_projection, "pending");
        assert_eq!(store.status().await.write_projection.pending, 1);
        assert!(
            std::fs::read_to_string(root.path().join("Note.md"))
                .unwrap()
                .ends_with("\nchanged\n")
        );
        std::fs::write(root.path().join(".gitignore"), "*.md\n*.base\n").unwrap();
        crate::filesystem::synchronize_snapshot(&store, &source)
            .await
            .unwrap();
        assert_eq!(store.status().await.write_projection.pending, 0);
        assert!(
            store
                .get_note_for_policy(&auth, &NoteId::new("Note.md"))
                .await
                .is_none()
        );
    }

    #[tokio::test]
    async fn filesystem_backed_reads_fail_closed_when_visible_content_drifts() {
        let store = VaultStore::new(10);
        store
            .set_authorization_config(BTreeMap::from([(
                "admin".to_string(),
                AccessPolicy::admin(),
            )]))
            .await;
        let root = tempdir().expect("vault root");
        let source = Arc::new(FilesystemSource::new(root.path()).expect("filesystem source"));
        let path = "11New/service-test.md";
        let content = "# Service test\n\nOriginal.\n";
        let revision = source
            .create(path, content)
            .await
            .expect("create source file");
        store
            .project_filesystem_file(RecoveredVaultFileState {
                path: path.to_string(),
                content: content.to_string(),
                file_type: NewNoteFileType::Md,
                couchdb_rev: revision.clone(),
                created_at: Some(Utc::now()),
                updated_at: Utc::now(),
            })
            .await
            .expect("project source file");
        let service = VaultBridgeService::new_with_filesystem(store, source.clone(), None);
        let admin = AuthContext::new(ContextName::new("admin"), "test:admin".to_string());
        let file = service
            .get_vault_file(&admin, &NoteId::new(path))
            .await
            .expect("filesystem-backed read");
        assert_eq!(file.content, content);

        source
            .update(path, "# Drifted\n", Some(&revision))
            .await
            .expect("external drift");
        assert!(matches!(
            service.get_vault_file(&admin, &NoteId::new(path)).await,
            Err(ServiceError::IndexCatchingUp)
        ));
    }

    #[tokio::test]
    async fn filesystem_backed_reads_fail_closed_when_indexed_file_disappears() {
        let store = VaultStore::new(10);
        store
            .set_authorization_config(BTreeMap::from([(
                "admin".to_string(),
                AccessPolicy::admin(),
            )]))
            .await;
        let root = tempdir().expect("vault root");
        let source = Arc::new(FilesystemSource::new(root.path()).expect("filesystem source"));
        let path = "11New/deleted-during-read.md";
        let content = "# Delete race\n";
        let revision = source
            .create(path, content)
            .await
            .expect("create source file");
        store
            .project_filesystem_file(RecoveredVaultFileState {
                path: path.to_string(),
                content: content.to_string(),
                file_type: NewNoteFileType::Md,
                couchdb_rev: revision,
                created_at: Some(Utc::now()),
                updated_at: Utc::now(),
            })
            .await
            .expect("project source file");
        let service = VaultBridgeService::new_with_filesystem(store, source.clone(), None);
        tokio::fs::remove_file(root.path().join(path))
            .await
            .expect("remove source file");
        let admin = AuthContext::new(ContextName::new("admin"), "test:admin".to_string());
        assert!(matches!(
            service.get_vault_file(&admin, &NoteId::new(path)).await,
            Err(ServiceError::IndexCatchingUp)
        ));
    }

    #[tokio::test]
    async fn operational_status_is_redacted_and_includes_admission_budget() {
        let service = VaultBridgeService::new_for_tests(VaultStore::new(10))
            .with_foreground_write_timeout(std::time::Duration::from_secs(7));
        let status = service.operational_status().await;
        assert_eq!(status["headless"]["status"], "disabled");
        assert_eq!(status["headless"]["admissionTimeoutSeconds"], 7);
        assert_eq!(status["maintenance"]["status"], "idle");
        assert!(status.get("context_stats").is_none());
        assert!(status.get("config_path").is_none());
    }

    #[test]
    fn maintenance_status_distinguishes_progress_from_safe_catchup_actions() {
        assert_eq!(
            maintenance_status(true, None),
            serde_json::json!({"status":"progressing"})
        );
        assert_eq!(
            maintenance_status(false, Some("catchup_local_changes")),
            serde_json::json!({
                "status":"blocked", "category":"preserved_local_edits",
                "action":"preserve_local_edits_and_review_recovery"
            })
        );
        assert_eq!(
            maintenance_status(true, Some("catchup_recovery_required")),
            serde_json::json!({
                "status":"blocked", "category":"catchup_evidence_unverified",
                "action":"preserve_local_files_and_recovery_evidence"
            })
        );
        let unknown = maintenance_status(true, Some("secret path /private/vault"));
        assert_eq!(unknown, serde_json::json!({"status":"progressing"}));
        assert!(!unknown.to_string().contains("private"));
    }

    #[tokio::test]
    async fn existing_file_edits_require_and_advance_whole_file_revisions() {
        let store = VaultStore::new(10);
        store
            .set_authorization_config(BTreeMap::from([(
                "admin".to_string(),
                AccessPolicy::admin(),
            )]))
            .await;
        let root = tempdir().expect("vault root");
        let source = Arc::new(FilesystemSource::new(root.path()).expect("filesystem source"));
        let path = "Revision.md";
        let original_content = "# Original\n";
        let source_revision = source
            .create(path, original_content)
            .await
            .expect("create source file");
        store
            .project_filesystem_file(RecoveredVaultFileState {
                path: path.to_string(),
                content: original_content.to_string(),
                file_type: NewNoteFileType::Md,
                couchdb_rev: source_revision,
                created_at: Some(Utc::now()),
                updated_at: Utc::now(),
            })
            .await
            .expect("project source file");
        let service = VaultBridgeService::new_with_filesystem(store, source.clone(), None);
        let admin = AuthContext::new(ContextName::new("admin"), "test:admin".to_string());
        let id = NoteId::new(path);
        let original = service
            .get_vault_file(&admin, &id)
            .await
            .expect("read original file");
        assert!(original.revision.starts_with("v1:sha256:"));

        let missing = UpdateNoteRequest {
            content_encoding: Default::default(),
            content: Some("# Missing precondition\n".to_string()),
            content_patch: None,
            tags: None,
            metadata: None,
            expected_revision: None,
        };
        assert!(matches!(
            service.edit_vault_file(&admin, &id, missing).await,
            Err(ServiceError::Write(WriteError::PreconditionRequired))
        ));

        let stale_revision = original.revision;
        let response = service
            .edit_vault_file(
                &admin,
                &id,
                UpdateNoteRequest {
                    content_encoding: Default::default(),
                    content: Some("# Updated\n".to_string()),
                    content_patch: None,
                    tags: None,
                    metadata: None,
                    expected_revision: Some(stale_revision.clone()),
                },
            )
            .await
            .expect("update with current revision");
        assert_ne!(response.revision, stale_revision);

        assert!(matches!(
            service
                .update_note(
                    &admin,
                    &id,
                    UpdateNoteRequest {
                        content_encoding: Default::default(),
                        content: Some("# Stale overwrite\n".to_string()),
                        content_patch: None,
                        tags: None,
                        metadata: Some(serde_json::Value::String("invalid".to_string())),
                        expected_revision: Some(stale_revision),
                    },
                )
                .await,
            Err(ServiceError::Write(WriteError::RevisionMismatch))
        ));
        let source_file = source.read(path).await.expect("read committed source");
        assert!(source_file.content.contains("# Updated\n"));
        assert!(!source_file.content.contains("Stale overwrite"));
        let projected = service
            .store
            .get_vault_file_for_policy(&admin, &id)
            .await
            .expect("read projected source");
        assert_eq!(projected.content, source_file.content);
        assert_eq!(projected.revision, response.revision);
    }

    #[tokio::test]
    async fn source_committed_writes_enforce_the_per_file_runtime_limit() {
        let store = VaultStore::new(10);
        store
            .project_filesystem_file(RecoveredVaultFileState {
                path: "First.md".to_string(),
                content: "1234".to_string(),
                file_type: NewNoteFileType::Md,
                couchdb_rev: "1-a".to_string(),
                created_at: Some(Utc::now()),
                updated_at: Utc::now(),
            })
            .await
            .expect("project first file");
        let root = tempdir().expect("vault root");
        let source = Arc::new(
            FilesystemSource::new_with_max_text_bytes(root.path(), 5).expect("filesystem source"),
        );
        source
            .create("First.md", "1234")
            .await
            .expect("create first source file");
        let service = VaultBridgeService::new_with_filesystem(store, source.clone(), None);

        service
            .ensure_projected_write_within_limit(&source, "Second.md", 2)
            .await
            .expect("a second file is independent of the corpus total");
        assert!(matches!(
            service
                .ensure_projected_write_within_limit(&source, "First.md", 6)
                .await,
            Err(ServiceError::FilesystemWrite(
                crate::filesystem::FilesystemError::ProjectionLimitExceeded { limit: 5 }
            ))
        ));
    }

    #[tokio::test]
    async fn only_admin_can_reset_the_derived_projection_cursor() {
        let config = AppConfig::default();
        let runtime_config = RuntimeConfigState::for_tests(&config);
        let store = VaultStore::new_with_auth_config(10, runtime_config.auth_config());
        let root = tempdir().expect("vault root");
        let source = Arc::new(FilesystemSource::new(root.path()).expect("filesystem source"));
        let service = VaultBridgeService::new_with_filesystem(store, source, None);
        let non_admin =
            AuthContext::new(ContextName::new("non_personal"), "test:agent".to_string());
        assert!(matches!(
            service
                .headless_command(
                    &non_admin,
                    "reset-index-projection",
                    serde_json::Value::Null
                )
                .await,
            Err(ServiceError::Forbidden)
        ));
        let admin = AuthContext::new(ContextName::new("admin"), "test:admin".to_string());
        assert_eq!(
            service
                .headless_command(&admin, "reset-index-projection", serde_json::Value::Null)
                .await
                .expect("reset projection"),
            serde_json::json!({ "status": "index_projection_reset" })
        );
    }

    // Regression for OBTS issue #36: a paired device whose child is quarantined
    // or restarting is temporarily unavailable, not unpaired.
    #[tokio::test]
    async fn unavailable_paired_child_is_retryable_rather_than_unpaired() {
        let directory = tempdir().expect("script directory");
        let headless = crate::headless::test_support::spawn_scripted_client(
            directory.path(),
            true,
            "read -r _\nsleep 5",
            1,
        )
        .await;
        let root = tempdir().expect("vault root");
        let source = Arc::new(FilesystemSource::new(root.path()).expect("filesystem source"));
        let service =
            VaultBridgeService::new_with_filesystem(VaultStore::new(10), source, Some(headless));
        let headless = service.headless.as_ref().expect("headless client");
        crate::headless::test_support::quarantine_by_timeout(headless).await;

        assert!(matches!(
            service.ensure_index_current(),
            Err(ServiceError::Headless(
                crate::headless::HeadlessError::Unavailable
            ))
        ));
        let status = service.status().await;
        assert_eq!(status.status, "degraded");
        assert_eq!(status.dependencies.obts_client, "unavailable");
    }

    #[tokio::test]
    async fn unpaired_available_child_still_requires_pairing() {
        let directory = tempdir().expect("script directory");
        let headless = crate::headless::test_support::spawn_scripted_client(
            directory.path(),
            false,
            "read -r _\nsleep 5",
            1,
        )
        .await;
        let root = tempdir().expect("vault root");
        let source = Arc::new(FilesystemSource::new(root.path()).expect("filesystem source"));
        let service =
            VaultBridgeService::new_with_filesystem(VaultStore::new(10), source, Some(headless));

        assert!(matches!(
            service.ensure_index_current(),
            Err(ServiceError::HeadlessNotPaired)
        ));
        assert_eq!(
            service.status().await.dependencies.obts_client,
            "not_paired"
        );
    }

    #[tokio::test]
    async fn create_receipts_report_final_title_and_truncation() {
        let store = VaultStore::new(10);
        store
            .set_authorization_config(BTreeMap::from([("admin".into(), AccessPolicy::admin())]))
            .await;
        store
            .set_new_note_path_settings(NewNotePathSettings {
                base_path: "00New".to_string(),
                path_template: "{base}/{title}.md".to_string(),
                date_format: "%Y-%m-%d".to_string(),
                max_title_slug_length: 60,
                max_title_length: 60,
            })
            .await;
        let root = tempdir().unwrap();
        let source = Arc::new(FilesystemSource::new(root.path()).unwrap());
        let service = VaultBridgeService::new_with_filesystem(store, source, None);
        let auth = AuthContext::new(ContextName::new("admin"), "test:admin".into());
        let new_request = |title: &str| NewNoteRequest {
            path: None,
            content_encoding: Default::default(),
            title: title.into(),
            content: "Body".into(),
            template_id: None,
            file_type: NewNoteFileType::Md,
            folder: None,
        };

        let long = service
            .create_vault_file(
                &auth,
                new_request(
                    "Weekly review of reading notes - what I learned about distributed systems",
                ),
            )
            .await
            .unwrap();
        assert_eq!(
            long.id.as_str(),
            "00New/Weekly review of reading notes - what I learned about.md"
        );
        assert_eq!(
            long.title,
            "Weekly review of reading notes - what I learned about"
        );
        assert!(long.title_truncated);
        assert!(root.path().join(long.id.as_str()).exists());

        let short = service
            .create_vault_file(&auth, new_request("Short"))
            .await
            .unwrap();
        assert_eq!(short.title, "Short");
        assert!(!short.title_truncated);

        let note = service
            .create_note(
                &auth,
                new_request(
                    "Another long title that keeps going well past the configured sixty byte limit",
                ),
            )
            .await
            .unwrap();
        assert_eq!(
            note.id.as_str(),
            "00New/Another long title that keeps going well past the configured.md"
        );
        assert_eq!(
            note.title,
            "Another long title that keeps going well past the configured"
        );
        assert!(note.title_truncated);
    }

    #[tokio::test]
    async fn agents_edit_only_canvases_they_created() {
        let store = VaultStore::new(10);
        store
            .set_authorization_config(BTreeMap::from([(
                "agent".into(),
                AccessPolicy::default_agent(),
            )]))
            .await;
        let root = tempdir().unwrap();
        let source = Arc::new(FilesystemSource::new(root.path()).unwrap());
        let user_canvas = r#"{"nodes":[{"id":"u1","type":"text","text":"mine","x":0,"y":0,"width":100,"height":60}],"edges":[]}"#;
        let user_revision = source.create("User.canvas", user_canvas).await.unwrap();
        store
            .project_filesystem_file(RecoveredVaultFileState {
                path: "User.canvas".into(),
                content: user_canvas.into(),
                file_type: NewNoteFileType::Canvas,
                couchdb_rev: user_revision,
                created_at: Some(Utc::now()),
                updated_at: Utc::now(),
            })
            .await
            .unwrap();
        let service = VaultBridgeService::new_with_filesystem(store, source, None);
        let agent = AuthContext::new(ContextName::new("agent"), "mcp_token:planner".into());
        let other = AuthContext::new(ContextName::new("agent"), "mcp_token:other".into());
        let replace = |revision: &str, content: String| UpdateNoteRequest {
            content_encoding: Default::default(),
            content: Some(content),
            content_patch: None,
            tags: None,
            metadata: None,
            expected_revision: Some(revision.to_string()),
        };

        assert!(matches!(
            service
                .create_vault_file(
                    &agent,
                    NewNoteRequest {
                        path: None,
                        content_encoding: Default::default(),
                        title: "Broken".into(),
                        content: r#"{"nodes":[{"id":"a"}]}"#.into(),
                        template_id: None,
                        file_type: NewNoteFileType::Canvas,
                        folder: None,
                    },
                )
                .await,
            Err(ServiceError::Write(WriteError::InvalidCreate { .. }))
        ));
        let created = service
            .create_vault_file(
                &agent,
                NewNoteRequest {
                    path: None,
                    content_encoding: Default::default(),
                    title: "Plan".into(),
                    content: r#"{"nodes":[{"id":"a1","type":"text","text":"Step one","x":0,"y":0,"width":200,"height":60}],"edges":[]}"#.into(),
                    template_id: None,
                    file_type: NewNoteFileType::Canvas,
                folder: None,
            },
            )
            .await
            .unwrap();
        assert!(created.id.as_str().ends_with("-plan.canvas"));
        assert_eq!(created.file_type, NewNoteFileType::Canvas);
        assert!(!created.indexed_as_note);
        let file = service.get_vault_file(&agent, &created.id).await.unwrap();
        assert_eq!(file.file_type, NewNoteFileType::Canvas);
        assert!(file.content.contains(r#""created_by":"mcp_token:planner""#));
        assert!(file.content.contains(r#""tags":["ai-created"]"#));

        let moved = file.content.replace(r#""x":0"#, r#""x":240"#);
        let edited = service
            .edit_vault_file(&agent, &created.id, replace(&file.revision, moved.clone()))
            .await
            .unwrap();
        let file = service.get_vault_file(&agent, &created.id).await.unwrap();
        assert_eq!(file.revision, edited.revision);
        assert_eq!(file.content, moved);

        assert!(matches!(
            service
                .edit_vault_file(&other, &created.id, replace(&file.revision, moved.clone()))
                .await,
            Err(ServiceError::Write(WriteError::PolicyDenied { .. }))
        ));
        let user = NoteId::new("User.canvas");
        let user_file = service.get_vault_file(&agent, &user).await.unwrap();
        assert!(matches!(
            service
                .edit_vault_file(
                    &agent,
                    &user,
                    replace(&user_file.revision, user_canvas.replace("mine", "taken"))
                )
                .await,
            Err(ServiceError::Write(WriteError::PolicyDenied { .. }))
        ));
        for (candidate, expected) in [
            (
                moved.replace(r#""tags":["ai-created"]"#, r#""tags":[]"#),
                "ai-created",
            ),
            (
                moved.replace("mcp_token:planner", "mcp_token:other"),
                "created_by",
            ),
            (moved.replace(r#""edges":[]"#, r#""edges":{}"#), "edges"),
        ] {
            let error = service
                .edit_vault_file(&agent, &created.id, replace(&file.revision, candidate))
                .await
                .unwrap_err();
            assert!(
                matches!(&error, ServiceError::Write(WriteError::InvalidUpdate { reason }) if reason.contains(expected)),
                "{error:?}"
            );
        }
        let mut with_tags = replace(&file.revision, moved.clone());
        with_tags.tags = Some(vec!["extra".into()]);
        assert!(matches!(
            service
                .edit_vault_file(&agent, &created.id, with_tags)
                .await,
            Err(ServiceError::Write(WriteError::InvalidUpdate { .. }))
        ));
        let unchanged = service.get_vault_file(&agent, &created.id).await.unwrap();
        assert_eq!(unchanged.content, moved);
    }
}

#[cfg(test)]
mod reference_tests {
    use std::collections::BTreeMap;
    use std::sync::Arc;

    use chrono::Utc;
    use tempfile::tempdir;

    use super::{
        ReferenceSelection, ResolvedFileReference, ServiceError, VaultBridgeService,
        VaultFileReadOptions,
    };
    use crate::authorization::{AccessMatcher, AccessPolicy, AccessRule, AuthContext, ContextName};
    use crate::filesystem::FilesystemSource;
    use crate::model::SelectionResult;
    use crate::new_note::UpdateNoteRequest;
    use crate::store::{RecoveredVaultFileState, VaultStore};

    const NOTE_UID: &str = "01JF8Z3T9K4Q7X2V6MB1NC5RTA";
    const CANVAS_UID: &str = "01JF8Z3T9K4Q7X2V6MB1NC5RTB";

    pub(super) struct Vault {
        pub(super) root: tempfile::TempDir,
        pub(super) source: Arc<FilesystemSource>,
        pub(super) service: VaultBridgeService,
        pub(super) store: VaultStore,
    }

    pub(super) fn admin() -> AuthContext {
        AuthContext::new(ContextName::new("admin"), "test:admin".into())
    }

    pub(super) fn reader() -> AuthContext {
        AuthContext::new(ContextName::new("reader"), "test:reader".into())
    }

    pub(super) async fn policy() -> BTreeMap<String, AccessPolicy> {
        BTreeMap::from([
            ("admin".to_string(), AccessPolicy::admin()),
            (
                "reader".to_string(),
                AccessPolicy {
                    read: vec![
                        AccessRule::deny(AccessMatcher {
                            tags_any: vec!["personal".into()],
                            ..Default::default()
                        }),
                        AccessRule::deny(AccessMatcher {
                            path_prefix: Some("Vault/Private/".into()),
                            ..Default::default()
                        }),
                        AccessRule::allow(AccessMatcher::allow_all()),
                    ],
                    ..Default::default()
                },
            ),
        ])
    }

    pub(super) async fn vault() -> Vault {
        let store = VaultStore::new(10);
        store.set_authorization_config(policy().await).await;
        let root = tempdir().unwrap();
        let source = Arc::new(FilesystemSource::new(root.path()).unwrap());
        let service = VaultBridgeService::new_with_filesystem(store.clone(), source.clone(), None);
        Vault {
            root,
            source,
            service,
            store,
        }
    }

    impl Vault {
        /// Creates a vault file and projects it, the way a synced vault is.
        pub(super) async fn file(&self, path: &str, content: &str) {
            let revision = self.source.create(path, content).await.unwrap();
            self.store
                .project_filesystem_file(RecoveredVaultFileState {
                    path: path.into(),
                    content: content.into(),
                    file_type: crate::store::file_type_from_path(path),
                    couchdb_rev: revision,
                    created_at: Some(Utc::now()),
                    updated_at: Utc::now(),
                })
                .await
                .unwrap();
        }

        /// Replaces an existing projected file's content.
        pub(super) async fn rewrite(&self, path: &str, content: &str) {
            let revision = self.source.update(path, content, None).await.unwrap();
            self.store
                .project_filesystem_file(RecoveredVaultFileState {
                    path: path.into(),
                    content: content.into(),
                    file_type: crate::store::file_type_from_path(path),
                    couchdb_rev: revision,
                    created_at: Some(Utc::now()),
                    updated_at: Utc::now(),
                })
                .await
                .unwrap();
        }

        pub(super) fn image(&self, path: &str, bytes: &[u8]) {
            let target = self.root.path().join(path);
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            std::fs::write(target, bytes).unwrap();
        }
    }

    pub(super) fn png(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = Vec::new();
        image::DynamicImage::ImageRgba8(image::RgbaImage::from_fn(width, height, |x, y| {
            image::Rgba([(x % 256) as u8, (y % 256) as u8, 128, 255])
        }))
        .write_to(
            &mut std::io::Cursor::new(&mut bytes),
            image::ImageFormat::Png,
        )
        .unwrap();
        bytes
    }

    pub(super) fn note_with_uid(uid: &str, body: &str) -> String {
        format!("---\nuid: {uid}\n---\n\n{body}\n")
    }

    pub(super) fn canvas_with_uid(
        uid: &str,
        nodes: serde_json::Value,
        edges: serde_json::Value,
    ) -> String {
        serde_json::json!({
            "nodes": nodes,
            "edges": edges,
            "metadata": {"frontmatter": {"uid": uid}},
        })
        .to_string()
    }

    #[tokio::test]
    async fn reference_bare_uid_resolves_markdown_and_canvas_files() {
        let vault = vault().await;
        vault
            .file(
                "Areas/Project/Plan.md",
                &note_with_uid(NOTE_UID, "# Plan\n\nBody"),
            )
            .await;
        vault
            .file(
                "Areas/Board.canvas",
                &canvas_with_uid(CANVAS_UID, serde_json::json!([]), serde_json::json!([])),
            )
            .await;

        let resolved = vault
            .service
            .resolve_file_reference(&admin(), NOTE_UID)
            .await
            .unwrap();
        assert_eq!(resolved.id.as_str(), "Areas/Project/Plan.md");
        assert!(resolved.selection.is_none());

        let resolved = vault
            .service
            .resolve_file_reference(&admin(), &format!("obsidian://obts?uid={CANVAS_UID}"))
            .await
            .unwrap();
        assert_eq!(resolved.id.as_str(), "Areas/Board.canvas");

        let read = vault
            .service
            .read_vault_file(&admin(), resolved, VaultFileReadOptions::default())
            .await
            .unwrap();
        assert_eq!(read.read.uid.as_deref(), Some(CANVAS_UID));
        assert!(read.read.content.is_some());
    }

    #[tokio::test]
    async fn reference_path_form_and_plain_paths_still_resolve() {
        let vault = vault().await;
        vault.file("Notes/Inbox/Body.md", "# Body\n").await;
        for input in [
            "Notes/Inbox/Body.md",
            "obsidian://obts?path=Notes%2FInbox%2FBody.md",
        ] {
            let resolved = vault
                .service
                .resolve_file_reference(&admin(), input)
                .await
                .unwrap();
            assert_eq!(resolved.id.as_str(), "Notes/Inbox/Body.md", "{input}");
        }
    }

    #[tokio::test]
    async fn reference_uid_resolves_only_through_readable_targets() {
        let vault = vault().await;
        vault
            .file(
                "Vault/Private/Secret.md",
                &note_with_uid(NOTE_UID, "# Secret"),
            )
            .await;
        assert!(matches!(
            vault
                .service
                .resolve_file_reference(&reader(), NOTE_UID)
                .await,
            Err(ServiceError::NotFound)
        ));
        assert_eq!(
            vault
                .service
                .resolve_file_reference(&admin(), NOTE_UID)
                .await
                .unwrap()
                .id
                .as_str(),
            "Vault/Private/Secret.md"
        );
    }

    #[tokio::test]
    async fn reference_ambiguous_uid_lists_only_readable_candidates() {
        let vault = vault().await;
        vault
            .file("Areas/Shared/Plan.md", &note_with_uid(NOTE_UID, "# Shared"))
            .await;
        vault
            .file(
                "Vault/Private/Copy.md",
                &note_with_uid(NOTE_UID, "# Private"),
            )
            .await;

        let error = vault
            .service
            .resolve_file_reference(&admin(), NOTE_UID)
            .await
            .unwrap_err();
        let ServiceError::AmbiguousReference { candidates } = &error else {
            panic!("{error}");
        };
        assert_eq!(
            candidates,
            &vec![
                "Areas/Shared/Plan.md".to_string(),
                "Vault/Private/Copy.md".to_string(),
            ]
        );
        assert_eq!(
            crate::error_metadata::service_error_status(&error),
            axum::http::StatusCode::CONFLICT
        );

        // The same uid is unambiguous for the reader: only one target is
        // readable, and the unreadable path is not disclosed.
        let resolved = vault
            .service
            .resolve_file_reference(&reader(), NOTE_UID)
            .await
            .unwrap();
        assert_eq!(resolved.id.as_str(), "Areas/Shared/Plan.md");
    }

    #[tokio::test]
    async fn reference_line_selection_counts_the_files_own_lines() {
        let vault = vault().await;
        // The file is the frontmatter, a blank line, then the body, so line 1 is
        // the opening delimiter exactly as an Obsidian editor shows it.
        let content = note_with_uid(NOTE_UID, "# Plan\n\nline two");
        vault.file("Areas/Project/Plan.md", &content).await;

        let selected = |range: &'static str| {
            let vault = &vault;
            async move {
                let resolved = vault
                    .service
                    .resolve_file_reference(
                        &admin(),
                        &format!("obsidian://obts?uid={NOTE_UID}&lines={range}"),
                    )
                    .await
                    .unwrap();
                vault
                    .service
                    .read_vault_file(&admin(), resolved, VaultFileReadOptions::default())
                    .await
                    .unwrap()
                    .read
                    .selection
                    .expect("a selection")
            }
        };

        assert_eq!(
            selected("1-1").await,
            SelectionResult::Lines {
                start: 1,
                end: 1,
                start_column: None,
                end_column: None,
                text: "---".to_string(),
                truncated: false,
            }
        );
        assert_eq!(
            selected("2").await,
            SelectionResult::Lines {
                start: 2,
                end: 2,
                start_column: None,
                end_column: None,
                text: format!("uid: {NOTE_UID}"),
                truncated: false,
            }
        );
        // The body starts at line 5, because the frontmatter is lines 1 to 3.
        assert_eq!(
            selected("5").await,
            SelectionResult::Lines {
                start: 5,
                end: 5,
                start_column: None,
                end_column: None,
                text: "# Plan".to_string(),
                truncated: false,
            }
        );
    }

    #[tokio::test]
    async fn reference_line_selection_clamps_at_the_end_of_the_file() {
        let vault = vault().await;
        let body = "# Plan\n\nline two\nline three\nline four";
        vault
            .file("Areas/Project/Plan.md", &note_with_uid(NOTE_UID, body))
            .await;

        let resolved = vault
            .service
            .resolve_file_reference(
                &admin(),
                &format!("obsidian://obts?uid={NOTE_UID}&lines=2-99"),
            )
            .await
            .unwrap();
        // The reference keeps the requested range; clamping happens when it is
        // applied to the file, and is reported rather than rejected.
        assert_eq!(
            resolved.selection,
            Some(ReferenceSelection::Lines(
                crate::reference::LineRange::lines(2, 99)
            ))
        );
        let read = vault
            .service
            .read_vault_file(&admin(), resolved, VaultFileReadOptions::default())
            .await
            .unwrap();
        assert_eq!(
            read.read.selection,
            Some(SelectionResult::Lines {
                start: 2,
                end: 9,
                start_column: None,
                end_column: None,
                text: format!("uid: {NOTE_UID}\n---\n\n# Plan\n\nline two\nline three\nline four"),
                truncated: true,
            })
        );
        assert!(read.read.content.is_none(), "a selection omits content");
        assert!(read.read.content_sha256.is_some());
    }

    #[tokio::test]
    async fn reference_selection_returns_whole_content_with_include_content() {
        let vault = vault().await;
        let content = note_with_uid(NOTE_UID, "# Plan\n\nline two");
        vault.file("Areas/Project/Plan.md", &content).await;
        let resolved = vault
            .service
            .resolve_file_reference(&admin(), &format!("obsidian://obts?uid={NOTE_UID}&lines=1"))
            .await
            .unwrap();
        let read = vault
            .service
            .read_vault_file(
                &admin(),
                resolved,
                VaultFileReadOptions {
                    include_content: true,
                    include_images: false,
                },
            )
            .await
            .unwrap();
        assert_eq!(read.read.content.as_deref(), Some(content.as_str()));
        assert!(read.read.selection.is_some());
    }

    #[tokio::test]
    async fn reference_node_selection_reports_selected_nodes_edges_and_missing_ids() {
        let vault = vault().await;
        let canvas = canvas_with_uid(
            CANVAS_UID,
            serde_json::json!([
                {"id": "n1", "type": "text", "text": "A", "x": 0, "y": 0, "width": 10, "height": 10},
                {"id": "n2", "type": "text", "text": "B", "x": 0, "y": 0, "width": 10, "height": 10},
                {"id": "n3", "type": "text", "text": "C", "x": 0, "y": 0, "width": 10, "height": 10}
            ]),
            serde_json::json!([
                {"id": "e1", "fromNode": "n1", "fromSide": "right", "toNode": "n2", "toSide": "left"},
                {"id": "e2", "fromNode": "n1", "fromSide": "right", "toNode": "n3", "toSide": "left"}
            ]),
        );
        vault.file("Areas/Board.canvas", &canvas).await;
        let resolved = vault
            .service
            .resolve_file_reference(
                &admin(),
                &format!("obsidian://obts?uid={CANVAS_UID}&nodes=n1,n2,gone"),
            )
            .await
            .unwrap();
        let read = vault
            .service
            .read_vault_file(&admin(), resolved, VaultFileReadOptions::default())
            .await
            .unwrap();
        let Some(SelectionResult::Nodes {
            nodes,
            edges,
            missing_nodes,
        }) = read.read.selection
        else {
            panic!("expected a node selection");
        };
        assert_eq!(nodes.len(), 2);
        assert_eq!(edges.len(), 1);
        assert_eq!(missing_nodes, vec!["gone".to_string()]);
        assert!(read.read.content.is_none());
    }

    #[tokio::test]
    async fn reference_character_range_returns_the_exact_characters_it_names() {
        let vault = vault().await;
        vault
            .file(
                "Areas/Project/Plan.md",
                &note_with_uid(NOTE_UID, "The café 😀 marks the spot\nsecond line\nthird"),
            )
            .await;

        let selected = |range: &'static str| {
            let vault = &vault;
            async move {
                let resolved = vault
                    .service
                    .resolve_file_reference(
                        &admin(),
                        &format!("obsidian://obts?uid={NOTE_UID}&lines={range}"),
                    )
                    .await
                    .unwrap();
                vault
                    .service
                    .read_vault_file(&admin(), resolved, VaultFileReadOptions::default())
                    .await
                    .unwrap()
                    .read
                    .selection
                    .expect("a selection")
            }
        };

        // Line numbers are the file's own, so the note's first body line is line
        // 5: the frontmatter takes lines 1 to 3 and line 4 is blank.
        // Columns count code points, so "é" is one column and the emoji is one
        // column although it is two UTF-16 units.
        assert_eq!(
            selected("5:5-5:8").await,
            SelectionResult::Lines {
                start: 5,
                end: 5,
                start_column: Some(5),
                end_column: Some(8),
                text: "café".to_string(),
                truncated: false,
            }
        );
        assert_eq!(
            selected("5:10-6:6").await,
            SelectionResult::Lines {
                start: 5,
                end: 6,
                start_column: Some(10),
                end_column: Some(6),
                text: "😀 marks the spot\nsecond".to_string(),
                truncated: false,
            }
        );
        // A column past the line clamps and says so.
        let clamped = selected("5:8-5:99").await;
        assert_eq!(
            clamped,
            SelectionResult::Lines {
                start: 5,
                end: 5,
                start_column: Some(8),
                end_column: Some(25),
                text: "é 😀 marks the spot".to_string(),
                truncated: true,
            }
        );
        assert_eq!(
            selected("7:1-7:5").await,
            SelectionResult::Lines {
                start: 7,
                end: 7,
                start_column: Some(1),
                end_column: Some(5),
                text: "third".to_string(),
                truncated: false,
            }
        );
        // The frontmatter itself is selectable: line 1 is the opening delimiter.
        assert_eq!(
            selected("1:1-1:3").await,
            SelectionResult::Lines {
                start: 1,
                end: 1,
                start_column: Some(1),
                end_column: Some(3),
                text: "---".to_string(),
                truncated: false,
            }
        );
    }

    #[tokio::test]
    async fn reference_node_text_returns_the_selected_text_of_one_node() {
        let vault = vault().await;
        let canvas = canvas_with_uid(
            CANVAS_UID,
            serde_json::json!([
                {"id": "n1", "type": "text", "text": "First line\nsecond line here\nthird", "x": 0, "y": 0, "width": 10, "height": 10},
                {"id": "n2", "type": "text", "text": "Other", "x": 0, "y": 0, "width": 10, "height": 10}
            ]),
            serde_json::json!([]),
        );
        vault.file("Areas/Board.canvas", &canvas).await;

        let resolved = vault
            .service
            .resolve_file_reference(
                &admin(),
                &format!("obsidian://obts?uid={CANVAS_UID}&nodes=n1&lines=2:8-2:11"),
            )
            .await
            .unwrap();
        assert_eq!(
            resolved.selection,
            Some(ReferenceSelection::NodeText {
                node_id: "n1".to_string(),
                lines: crate::reference::LineRange::characters(2, 8, 2, 11),
            })
        );
        let read = vault
            .service
            .read_vault_file(&admin(), resolved, VaultFileReadOptions::default())
            .await
            .unwrap();
        assert_eq!(
            read.read.selection,
            Some(SelectionResult::NodeText {
                node_id: "n1".to_string(),
                start: 2,
                end: 2,
                start_column: Some(8),
                end_column: Some(11),
                text: "line".to_string(),
                truncated: false,
            })
        );
        assert!(read.read.content.is_none(), "a selection omits content");

        // Whole lines of the node's text, and a range past its end.
        let resolved = vault
            .service
            .resolve_file_reference(
                &admin(),
                &format!("obsidian://obts?uid={CANVAS_UID}&nodes=n1&lines=1"),
            )
            .await
            .unwrap();
        let read = vault
            .service
            .read_vault_file(&admin(), resolved, VaultFileReadOptions::default())
            .await
            .unwrap();
        assert_eq!(
            read.read.selection,
            Some(SelectionResult::NodeText {
                node_id: "n1".to_string(),
                start: 1,
                end: 1,
                start_column: None,
                end_column: None,
                text: "First line".to_string(),
                truncated: false,
            })
        );
    }

    #[tokio::test]
    async fn reference_node_text_refuses_a_missing_or_non_text_node() {
        let vault = vault().await;
        let canvas = canvas_with_uid(
            CANVAS_UID,
            serde_json::json!([
                {"id": "n1", "type": "text", "text": "A", "x": 0, "y": 0, "width": 10, "height": 10},
                {"id": "f1", "type": "file", "file": "Attachments/Diagram.png", "x": 0, "y": 0, "width": 10, "height": 10}
            ]),
            serde_json::json!([]),
        );
        vault.file("Areas/Board.canvas", &canvas).await;

        for (id, expected) in [
            ("gone", "no longer carries node 'gone'"),
            ("f1", "is not a text node"),
        ] {
            let resolved = vault
                .service
                .resolve_file_reference(
                    &admin(),
                    &format!("obsidian://obts?uid={CANVAS_UID}&nodes={id}&lines=1"),
                )
                .await
                .unwrap();
            let error = vault
                .service
                .read_vault_file(&admin(), resolved, VaultFileReadOptions::default())
                .await
                .unwrap_err();
            let ServiceError::BadRequest(message) = &error else {
                panic!("{id}: {error}");
            };
            assert!(message.contains(expected), "{id}: {message}");
        }
    }

    #[tokio::test]
    async fn reference_selection_kind_must_match_the_file_type() {
        let vault = vault().await;
        vault
            .file("Areas/Project/Plan.md", &note_with_uid(NOTE_UID, "# Plan"))
            .await;
        let resolved = vault
            .service
            .resolve_file_reference(
                &admin(),
                &format!("obsidian://obts?uid={NOTE_UID}&nodes=n1"),
            )
            .await
            .unwrap();
        let error = vault
            .service
            .read_vault_file(&admin(), resolved, VaultFileReadOptions::default())
            .await
            .unwrap_err();
        assert!(matches!(error, ServiceError::BadRequest(_)), "{error}");

        vault
            .file(
                "Areas/Board.canvas",
                &canvas_with_uid(CANVAS_UID, serde_json::json!([]), serde_json::json!([])),
            )
            .await;
        let resolved = vault
            .service
            .resolve_file_reference(
                &admin(),
                &format!("obsidian://obts?uid={CANVAS_UID}&lines=1-2"),
            )
            .await
            .unwrap();
        let error = vault
            .service
            .read_vault_file(&admin(), resolved, VaultFileReadOptions::default())
            .await
            .unwrap_err();
        assert!(matches!(error, ServiceError::BadRequest(_)), "{error}");
    }

    #[tokio::test]
    async fn reference_with_a_selection_cannot_be_edited() {
        let vault = vault().await;
        vault
            .file("Areas/Project/Plan.md", &note_with_uid(NOTE_UID, "# Plan"))
            .await;
        let error = vault
            .service
            .resolve_file_id(&admin(), &format!("obsidian://obts?uid={NOTE_UID}&lines=1"))
            .await
            .unwrap_err();
        assert!(matches!(error, ServiceError::BadRequest(_)), "{error}");
        assert_eq!(
            vault
                .service
                .resolve_file_id(&admin(), NOTE_UID)
                .await
                .unwrap()
                .as_str(),
            "Areas/Project/Plan.md"
        );
    }

    #[tokio::test]
    async fn reference_for_another_vault_is_refused() {
        let vault = vault().await;
        vault
            .file("Areas/Project/Plan.md", &note_with_uid(NOTE_UID, "# Plan"))
            .await;
        let error = vault
            .service
            .resolve_file_reference(
                &admin(),
                &format!("obsidian://obts?uid={NOTE_UID}&vault=Somewhere%20Else"),
            )
            .await
            .unwrap_err();
        let ServiceError::BadRequest(message) = &error else {
            panic!("{error}");
        };
        assert!(message.contains("belongs to vault"), "{message}");
    }

    #[tokio::test]
    async fn reference_malformed_link_is_a_bad_request() {
        let vault = vault().await;
        for input in [
            "obsidian://other?uid=01JF8Z3T9K4Q7X2V6MB1NC5RTA",
            "obsidian://obts",
            "obsidian://obts?uid=01JF8Z3T9K4Q7X2V6MB1NC5RTA&path=Areas%2FPlan.md",
        ] {
            let error = vault
                .service
                .resolve_file_reference(&admin(), input)
                .await
                .unwrap_err();
            assert!(
                matches!(error, ServiceError::BadRequest(_)),
                "{input}: {error}"
            );
        }
    }

    #[tokio::test]
    async fn reference_edit_still_requires_the_whole_file_revision() {
        let vault = vault().await;
        let content = note_with_uid(NOTE_UID, "# Plan\n");
        vault.file("Areas/Project/Plan.md", &content).await;
        let file = vault
            .service
            .get_vault_file(
                &admin(),
                &crate::model::NoteId::new("Areas/Project/Plan.md"),
            )
            .await
            .unwrap();
        let id = vault
            .service
            .resolve_file_id(&admin(), NOTE_UID)
            .await
            .unwrap();
        assert!(matches!(
            vault
                .service
                .edit_vault_file(
                    &admin(),
                    &id,
                    UpdateNoteRequest {
                        content_encoding: Default::default(),
                        content: Some(
                            "---\nuid: 01JF8Z3T9K4Q7X2V6MB1NC5RTA\n---\n\nEdited\n".into()
                        ),
                        content_patch: None,
                        tags: None,
                        metadata: None,
                        expected_revision: None,
                    },
                )
                .await,
            Err(ServiceError::Write(_))
        ));
        let edited = vault
            .service
            .edit_vault_file(
                &admin(),
                &id,
                UpdateNoteRequest {
                    content_encoding: Default::default(),
                    content: Some("---\nuid: 01JF8Z3T9K4Q7X2V6MB1NC5RTA\n---\n\nEdited\n".into()),
                    content_patch: None,
                    tags: None,
                    metadata: None,
                    expected_revision: Some(file.revision.clone()),
                },
            )
            .await
            .unwrap();
        assert_eq!(edited.id.as_str(), "Areas/Project/Plan.md");
        let _ = ResolvedFileReference {
            id,
            selection: None,
        };
    }
}

#[cfg(test)]
mod image_tests {
    use super::reference_tests::{admin, note_with_uid, png, reader, vault};
    use super::*;

    #[tokio::test]
    async fn image_direct_read_returns_bytes_metadata_and_revision() {
        let vault = vault().await;
        let bytes = png(24, 16);
        vault.image("Attachments/Diagram.png", &bytes);

        let resolved = vault
            .service
            .resolve_file_reference(&admin(), "Attachments/Diagram.png")
            .await
            .unwrap();
        let asset = vault
            .service
            .get_vault_asset(&admin(), &resolved)
            .await
            .unwrap();
        assert_eq!(asset.mime_type, "image/png");
        assert_eq!((asset.width, asset.height), (24, 16));
        assert!(!asset.downscaled);
        assert_eq!(asset.size_bytes, bytes.len());
        assert_eq!(asset.image.bytes, bytes);
        assert_eq!(
            asset.revision,
            crate::images::image_revision(&bytes),
            "an image revision must use the image domain"
        );
        assert_ne!(asset.revision, crate::store::whole_file_revision("x"));
    }

    #[tokio::test]
    async fn image_svg_and_unknown_extensions_are_not_readable() {
        let vault = vault().await;
        vault.image("Attachments/diagram.svg", b"<svg/>");
        for path in ["Attachments/diagram.svg", "Attachments/missing.png"] {
            let resolved = vault
                .service
                .resolve_file_reference(&admin(), path)
                .await
                .unwrap();
            assert!(
                matches!(
                    vault.service.get_vault_asset(&admin(), &resolved).await,
                    Err(ServiceError::NotFound)
                ),
                "{path}"
            );
        }
    }

    #[tokio::test]
    async fn image_include_images_returns_canvas_images_in_document_order() {
        let vault = vault().await;
        vault.image("Attachments/First.png", &png(8, 8));
        vault.image("Attachments/Second.png", &png(8, 8));
        let canvas = serde_json::json!({
            "nodes": [
                {"id": "n1", "type": "file", "file": "Attachments/First.png", "x": 0, "y": 0, "width": 10, "height": 10},
                {"id": "n2", "type": "text", "text": "A", "x": 0, "y": 0, "width": 10, "height": 10},
                {"id": "n3", "type": "file", "file": "Attachments/Second.png", "x": 0, "y": 0, "width": 10, "height": 10},
                {"id": "n4", "type": "file", "file": "Notes/Inbox/Other.md", "x": 0, "y": 0, "width": 10, "height": 10}
            ],
            "edges": []
        })
        .to_string();
        vault.file("Areas/Board.canvas", &canvas).await;

        let resolved = vault
            .service
            .resolve_file_reference(&admin(), "Areas/Board.canvas")
            .await
            .unwrap();
        let read = vault
            .service
            .read_vault_file(
                &admin(),
                resolved,
                VaultFileReadOptions {
                    include_content: false,
                    include_images: true,
                },
            )
            .await
            .unwrap();
        assert!(read.read.content.is_some(), "canvas content stays whole");
        let paths = read
            .read
            .images
            .iter()
            .map(|image| image.path.as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            paths,
            vec!["Attachments/First.png", "Attachments/Second.png"]
        );
        assert_eq!(read.image_blocks.len(), 2);
        assert_eq!(read.image_blocks[0].mime_type, "image/png");
        assert_eq!(read.read.images_denied, 0);
        assert!(!read.read.images_truncated);
    }

    #[tokio::test]
    async fn image_include_images_returns_note_embeds() {
        let vault = vault().await;
        vault.image("Attachments/Embedded.png", &png(8, 8));
        let content = note_with_uid(
            "01JF8Z3T9K4Q7X2V6MB1NC5RTA",
            "# Note\n\n![[Attachments/Embedded.png]]\n\n![](Attachments/Missing.png)\n",
        );
        vault.file("Areas/Project/Note.md", &content).await;
        let resolved = vault
            .service
            .resolve_file_reference(&admin(), "Areas/Project/Note.md")
            .await
            .unwrap();
        let read = vault
            .service
            .read_vault_file(
                &admin(),
                resolved,
                VaultFileReadOptions {
                    include_content: false,
                    include_images: true,
                },
            )
            .await
            .unwrap();
        assert_eq!(read.read.images.len(), 1);
        assert_eq!(read.read.images[0].path, "Attachments/Embedded.png");
        assert_eq!(read.image_blocks.len(), 1);
    }

    #[tokio::test]
    async fn image_node_scoped_read_returns_only_selected_node_images() {
        let vault = vault().await;
        vault.image("Attachments/First.png", &png(8, 8));
        vault.image("Attachments/Second.png", &png(8, 8));
        let canvas = serde_json::json!({
            "nodes": [
                {"id": "n1", "type": "file", "file": "Attachments/First.png", "x": 0, "y": 0, "width": 10, "height": 10},
                {"id": "n2", "type": "file", "file": "Attachments/Second.png", "x": 0, "y": 0, "width": 10, "height": 10}
            ],
            "edges": []
        })
        .to_string();
        vault.file("Areas/Board.canvas", &canvas).await;
        let resolved = vault
            .service
            .resolve_file_reference(
                &admin(),
                "obsidian://obts?path=Areas%2FBoard.canvas&nodes=n2",
            )
            .await
            .unwrap();
        let read = vault
            .service
            .read_vault_file(
                &admin(),
                resolved,
                VaultFileReadOptions {
                    include_content: false,
                    include_images: true,
                },
            )
            .await
            .unwrap();
        let Some(crate::model::SelectionResult::Nodes { nodes, .. }) = read.read.selection else {
            panic!("expected a node selection");
        };
        assert_eq!(nodes.len(), 1);
        assert_eq!(read.read.images.len(), 1);
        assert_eq!(read.read.images[0].path, "Attachments/Second.png");
        assert!(read.read.content.is_none());
    }

    #[tokio::test]
    async fn image_cap_truncates_and_counts_the_omitted_images() {
        let vault = vault().await;
        for name in ["A", "B", "C"] {
            vault.image(&format!("Attachments/{name}.png"), &png(8, 8));
        }
        let content = note_with_uid(
            "01JF8Z3T9K4Q7X2V6MB1NC5RTA",
            "# Note\n\n![[Attachments/A.png]]\n\n![[Attachments/B.png]]\n\n![[Attachments/C.png]]\n",
        );
        vault.file("Areas/Project/Note.md", &content).await;
        vault
            .store
            .set_image_settings(crate::config::ImageConfig {
                max_per_call: 2,
                ..crate::config::ImageConfig::default()
            })
            .await;
        let resolved = vault
            .service
            .resolve_file_reference(&admin(), "Areas/Project/Note.md")
            .await
            .unwrap();
        let read = vault
            .service
            .read_vault_file(
                &admin(),
                resolved,
                VaultFileReadOptions {
                    include_content: false,
                    include_images: true,
                },
            )
            .await
            .unwrap();
        assert_eq!(read.read.images.len(), 2);
        assert!(read.read.images_truncated);
        assert_eq!(read.read.images_omitted, 1);
        assert_eq!(read.image_blocks.len(), 2);
    }

    #[tokio::test]
    async fn image_embedded_by_an_unreadable_note_is_not_found() {
        let vault = vault().await;
        vault.image("Shared/Photo.png", &png(8, 8));
        vault
            .file(
                "Vault/Private/Diary.md",
                "---\ntags:\n  - personal\n---\n\n# Diary\n\n![[Shared/Photo.png]]\n",
            )
            .await;

        let resolved = vault
            .service
            .resolve_file_reference(&reader(), "Shared/Photo.png")
            .await
            .unwrap();
        assert!(matches!(
            vault.service.get_vault_asset(&reader(), &resolved).await,
            Err(ServiceError::NotFound)
        ));
        // The same image stays readable for a context that may read the note.
        assert!(
            vault
                .service
                .get_vault_asset(&admin(), &resolved)
                .await
                .is_ok()
        );
    }

    #[tokio::test]
    async fn image_embedded_by_an_unreadable_note_is_hidden_however_the_path_is_written() {
        for (note, embed) in [
            ("Areas/Project/Diary.md", "![](Img/Photo.png)"),
            ("Areas/Project/Diary.md", "![](./Img/Photo.png)"),
            ("Areas/Other/Diary.md", "![](../Project/Img/Photo.png)"),
            ("Logs/Diary.md", "![](../Areas/Project/Img/Photo.png)"),
            ("Logs/Diary.md", "![[Project/Img/Photo.png]]"),
            ("Logs/Diary.md", "![[Photo.png]]"),
        ] {
            let vault = vault().await;
            vault.image("Areas/Project/Img/Photo.png", &png(8, 8));
            let content = format!("---\ntags:\n  - personal\n---\n\n# Diary\n\n{embed}\n");
            vault.file(note, &content).await;

            let resolved = vault
                .service
                .resolve_file_reference(&reader(), "Areas/Project/Img/Photo.png")
                .await
                .unwrap();
            assert!(
                matches!(
                    vault.service.get_vault_asset(&reader(), &resolved).await,
                    Err(ServiceError::NotFound)
                ),
                "{embed} in {note}"
            );
        }
    }

    #[tokio::test]
    async fn image_embedded_by_an_unreadable_canvas_is_not_found() {
        let vault = vault().await;
        vault.image("Shared/Diagram.png", &png(8, 8));
        let canvas = serde_json::json!({
            "nodes": [{"id": "n1", "type": "file", "file": "Shared/Diagram.png", "x": 0, "y": 0, "width": 10, "height": 10}],
            "edges": [],
            "metadata": {"frontmatter": {"tags": ["personal"]}}
        })
        .to_string();
        vault.file("Vault/Board.canvas", &canvas).await;
        let resolved = vault
            .service
            .resolve_file_reference(&reader(), "Shared/Diagram.png")
            .await
            .unwrap();
        assert!(matches!(
            vault.service.get_vault_asset(&reader(), &resolved).await,
            Err(ServiceError::NotFound)
        ));
    }

    #[tokio::test]
    async fn image_path_policy_applies_and_denied_images_are_counted() {
        let vault = vault().await;
        vault.image("Vault/Private/Secret.png", &png(8, 8));
        vault.image("Shared/Photo.png", &png(8, 8));
        let content = note_with_uid(
            "01JF8Z3T9K4Q7X2V6MB1NC5RTA",
            "# Note\n\n![[Vault/Private/Secret.png]]\n\n![[Shared/Photo.png]]\n",
        );
        vault.file("Areas/Project/Note.md", &content).await;

        let resolved = vault
            .service
            .resolve_file_reference(&reader(), "Vault/Private/Secret.png")
            .await
            .unwrap();
        assert!(matches!(
            vault.service.get_vault_asset(&reader(), &resolved).await,
            Err(ServiceError::NotFound)
        ));

        let resolved = vault
            .service
            .resolve_file_reference(&reader(), "Areas/Project/Note.md")
            .await
            .unwrap();
        let read = vault
            .service
            .read_vault_file(
                &reader(),
                resolved,
                VaultFileReadOptions {
                    include_content: false,
                    include_images: true,
                },
            )
            .await
            .unwrap();
        assert_eq!(read.read.images.len(), 1);
        assert_eq!(read.read.images[0].path, "Shared/Photo.png");
        assert_eq!(read.read.images_denied, 1);
    }

    #[tokio::test]
    async fn image_embedded_with_a_markdown_space_or_encoded_destination_stays_hidden() {
        let vault = vault().await;
        vault.image("Shared/Spaced name.png", &png(8, 8));
        vault
            .file(
                "Vault/Private/Diary.md",
                "---\ntags:\n  - personal\n---\n\n# Diary\n\n![](Shared/Spaced%20name.png)\n",
            )
            .await;
        let resolved = vault
            .service
            .resolve_file_reference(&reader(), "Shared/Spaced name.png")
            .await
            .unwrap();
        assert!(
            matches!(
                vault.service.get_vault_asset(&reader(), &resolved).await,
                Err(ServiceError::NotFound)
            ),
            "a percent-encoded destination must still deny the image"
        );

        // A literal space in the destination is equally an embed.
        vault
            .rewrite(
                "Vault/Private/Diary.md",
                "---\ntags:\n  - personal\n---\n\n# Diary\n\n![a](Shared/Spaced name.png \"title\")\n",
            )
            .await;
        assert!(matches!(
            vault.service.get_vault_asset(&reader(), &resolved).await,
            Err(ServiceError::NotFound)
        ));
        // And the same note shows the image to a context that may read it.
        let resolved = vault
            .service
            .resolve_file_reference(&admin(), "Vault/Private/Diary.md")
            .await
            .unwrap();
        let read = vault
            .service
            .read_vault_file(
                &admin(),
                resolved,
                VaultFileReadOptions {
                    include_content: false,
                    include_images: true,
                },
            )
            .await
            .unwrap();
        assert_eq!(
            read.read
                .images
                .iter()
                .map(|image| image.path.as_str())
                .collect::<Vec<_>>(),
            vec!["Shared/Spaced name.png"]
        );
    }

    #[tokio::test]
    async fn image_types_configuration_restricts_what_is_served() {
        let vault = vault().await;
        vault.image("Attachments/Diagram.png", &png(8, 8));
        vault.image("Attachments/Photo.jpg", &png(8, 8));
        let content = note_with_uid(
            "01JF8Z3T9K4Q7X2V6MB1NC5RTA",
            "# Note\n\n![[Attachments/Diagram.png]]\n\n![[Attachments/Photo.jpg]]\n",
        );
        vault.file("Areas/Project/Note.md", &content).await;
        vault
            .store
            .set_image_settings(crate::config::ImageConfig {
                types: vec!["png".to_string()],
                ..crate::config::ImageConfig::default()
            })
            .await;

        let resolved = vault
            .service
            .resolve_file_reference(&admin(), "Attachments/Photo.jpg")
            .await
            .unwrap();
        assert!(
            matches!(
                vault.service.get_vault_asset(&admin(), &resolved).await,
                Err(ServiceError::NotFound)
            ),
            "a type outside images.types is not readable"
        );
        let resolved = vault
            .service
            .resolve_file_reference(&admin(), "Attachments/Diagram.png")
            .await
            .unwrap();
        assert!(
            vault
                .service
                .get_vault_asset(&admin(), &resolved)
                .await
                .is_ok()
        );

        let resolved = vault
            .service
            .resolve_file_reference(&admin(), "Areas/Project/Note.md")
            .await
            .unwrap();
        let read = vault
            .service
            .read_vault_file(
                &admin(),
                resolved,
                VaultFileReadOptions {
                    include_content: false,
                    include_images: true,
                },
            )
            .await
            .unwrap();
        assert_eq!(
            read.read
                .images
                .iter()
                .map(|image| image.path.as_str())
                .collect::<Vec<_>>(),
            vec!["Attachments/Diagram.png"]
        );
        assert_eq!(read.read.images_denied, 0);
        assert_eq!(read.read.images_omitted, 0);
    }

    #[tokio::test]
    async fn image_reads_are_disabled_when_the_feature_is_off() {
        let vault = vault().await;
        vault.image("Attachments/Diagram.png", &png(8, 8));
        vault
            .store
            .set_image_settings(crate::config::ImageConfig {
                enabled: false,
                ..crate::config::ImageConfig::default()
            })
            .await;
        let resolved = vault
            .service
            .resolve_file_reference(&admin(), "Attachments/Diagram.png")
            .await
            .unwrap();
        assert!(matches!(
            vault.service.get_vault_asset(&admin(), &resolved).await,
            Err(ServiceError::NotFound)
        ));
    }

    #[tokio::test]
    async fn image_large_attachment_is_downscaled_in_the_response() {
        let vault = vault().await;
        vault.image("Attachments/Large.png", &png(1200, 600));
        vault
            .store
            .set_image_settings(crate::config::ImageConfig {
                max_long_side: 300,
                ..crate::config::ImageConfig::default()
            })
            .await;
        let resolved = vault
            .service
            .resolve_file_reference(&admin(), "Attachments/Large.png")
            .await
            .unwrap();
        let asset = vault
            .service
            .get_vault_asset(&admin(), &resolved)
            .await
            .unwrap();
        assert!(asset.downscaled);
        assert_eq!((asset.width, asset.height), (300, 150));
        assert_eq!((asset.original_width, asset.original_height), (1200, 600));
        assert!(asset.size_bytes < asset.original_size_bytes);
        assert_eq!(asset.summary().width, 300);
    }
}

/// Files the bridge stores without parsing them: exact paths, exact bytes, no
/// managed metadata and no projection.
#[cfg(test)]
mod opaque_file_tests {
    use std::collections::BTreeMap;
    use std::sync::Arc;

    use tempfile::tempdir;

    use super::{
        ReferenceSelection, ResolvedFileReference, ServiceError, VaultBridgeService,
        VaultFileReadOptions,
    };
    use crate::authorization::{AccessMatcher, AccessPolicy, AccessRule, AuthContext, ContextName};
    use crate::batch_api::{ApplyVaultChangesRequest, VaultChangeItem};
    use crate::filesystem::FilesystemSource;
    use crate::new_note::{ContentEncoding, NewNoteFileType, NewNoteRequest, UpdateNoteRequest};
    use crate::store::{VaultStore, whole_file_revision, whole_file_revision_bytes};

    struct Fixture {
        root: tempfile::TempDir,
        store: VaultStore,
        service: VaultBridgeService,
        auth: AuthContext,
    }

    async fn fixture(policy: AccessPolicy) -> Fixture {
        let store = VaultStore::new(10);
        store
            .set_authorization_config(BTreeMap::from([("agent".to_string(), policy)]))
            .await;
        let root = tempdir().unwrap();
        let source = Arc::new(FilesystemSource::new(root.path()).unwrap());
        let service = VaultBridgeService::new_with_filesystem(store.clone(), source, None);
        let auth = AuthContext::new(ContextName::new("agent"), "test:agent".into());
        Fixture {
            root,
            store,
            service,
            auth,
        }
    }

    fn full_policy() -> AccessPolicy {
        AccessPolicy {
            read: vec![AccessRule::allow(AccessMatcher::allow_all())],
            create: vec![AccessRule::allow(AccessMatcher::allow_all())],
            edit: vec![AccessRule::allow(AccessMatcher::allow_all())],
            r#move: vec![AccessRule::allow(AccessMatcher::allow_all())],
            folders: crate::authorization::FolderPolicy {
                create: vec![AccessRule::allow(AccessMatcher::allow_all())],
                rename: vec![AccessRule::allow(AccessMatcher::allow_all())],
                r#move: vec![AccessRule::allow(AccessMatcher::allow_all())],
                delete: vec![AccessRule::allow(AccessMatcher::allow_all())],
            },
            ..AccessPolicy::default()
        }
    }

    fn write_request(path: &str, content: &str) -> NewNoteRequest {
        NewNoteRequest {
            title: String::new(),
            content: content.to_string(),
            template_id: None,
            file_type: NewNoteFileType::Md,
            folder: None,
            path: Some(path.to_string()),
            content_encoding: ContentEncoding::Text,
        }
    }

    fn plugin_dir(fixture: &Fixture) {
        std::fs::create_dir_all(fixture.root.path().join(".obsidian/plugins/wingman")).unwrap();
    }

    #[tokio::test]
    async fn creates_js_json_and_css_files_at_their_exact_paths() {
        let fixture = fixture(full_policy()).await;
        plugin_dir(&fixture);
        for (path, content) in [
            (
                ".obsidian/plugins/wingman/main.js",
                "module.exports = {};\n",
            ),
            (
                ".obsidian/plugins/wingman/manifest.json",
                "{\"id\":\"wingman\"}\n",
            ),
            (
                ".obsidian/plugins/wingman/styles.css",
                ".wingman { color: red; }\n",
            ),
        ] {
            let response = fixture
                .service
                .create_vault_file(&fixture.auth, write_request(path, content))
                .await
                .unwrap();
            assert_eq!(response.id.as_str(), path);
            assert_eq!(response.file_type, NewNoteFileType::Other);
            assert!(!response.indexed_as_note);
            assert_eq!(response.revision, whole_file_revision(content));
            assert_eq!(
                std::fs::read_to_string(fixture.root.path().join(path)).unwrap(),
                content
            );
        }
        // Nothing opaque is projected: the file is only ever read from disk.
        assert!(
            fixture
                .store
                .get_vault_file_for_policy(
                    &fixture.auth,
                    &crate::model::NoteId::new(".obsidian/plugins/wingman/main.js")
                )
                .await
                .is_none()
        );
    }

    #[tokio::test]
    async fn creates_a_binary_file_from_base64() {
        let fixture = fixture(full_policy()).await;
        std::fs::create_dir_all(fixture.root.path().join("Attachments/fonts")).unwrap();
        let bytes = [0x00u8, 0xff, 0x10, 0x80, b'o', b'b'];
        let mut request = write_request("Attachments/fonts/glyphs.woff2", "");
        request.content = {
            use base64::Engine;
            base64::engine::general_purpose::STANDARD.encode(bytes)
        };
        request.content_encoding = ContentEncoding::Base64;
        let response = fixture
            .service
            .create_vault_file(&fixture.auth, request)
            .await
            .unwrap();
        assert_eq!(response.revision, whole_file_revision_bytes(&bytes));
        assert_eq!(
            std::fs::read(fixture.root.path().join("Attachments/fonts/glyphs.woff2")).unwrap(),
            bytes
        );
        // The file type follows the path, not the requested managed kind.
        assert_eq!(response.file_type, NewNoteFileType::Other);
    }

    #[tokio::test]
    async fn refuses_a_path_outside_the_create_right() {
        let policy = AccessPolicy {
            read: vec![AccessRule::allow(AccessMatcher::allow_all())],
            create: vec![AccessRule::allow(AccessMatcher {
                path_prefix: Some("00New/".to_string()),
                ..AccessMatcher::default()
            })],
            ..AccessPolicy::default()
        };
        let fixture = fixture(policy).await;
        plugin_dir(&fixture);
        let error = fixture
            .service
            .create_vault_file(
                &fixture.auth,
                write_request(".obsidian/plugins/wingman/main.js", "x"),
            )
            .await
            .unwrap_err();
        assert!(matches!(
            error,
            ServiceError::Write(crate::new_note::WriteError::PolicyDenied { .. })
        ));
        assert!(
            !fixture
                .root
                .path()
                .join(".obsidian/plugins/wingman/main.js")
                .exists()
        );
    }

    #[tokio::test]
    async fn refuses_an_extension_the_create_right_does_not_grant() {
        let policy = AccessPolicy {
            read: vec![AccessRule::allow(AccessMatcher::allow_all())],
            create: vec![AccessRule::allow(AccessMatcher {
                extensions: vec!["md".to_string()],
                ..AccessMatcher::default()
            })],
            ..AccessPolicy::default()
        };
        let fixture = fixture(policy).await;
        plugin_dir(&fixture);
        let error = fixture
            .service
            .create_vault_file(
                &fixture.auth,
                write_request(".obsidian/plugins/wingman/main.js", "x"),
            )
            .await
            .unwrap_err();
        assert!(matches!(
            error,
            ServiceError::Write(crate::new_note::WriteError::PolicyDenied { .. })
        ));
        // The same right does allow the extension it names.
        let created = fixture
            .service
            .create_vault_file(
                &fixture.auth,
                write_request(".obsidian/plugins/wingman/README.md", "# Wingman\n"),
            )
            .await
            .unwrap();
        assert_eq!(created.file_type, NewNoteFileType::Md);
    }

    #[tokio::test]
    async fn exact_path_extension_decides_created_file_kind() {
        let fixture = fixture(full_policy()).await;
        std::fs::create_dir_all(fixture.root.path().join("Notes")).unwrap();
        let markdown = "# Not a canvas\n\nBody.\n";
        for error in [
            fixture
                .service
                .create_vault_file(&fixture.auth, write_request("Notes/Plan.canvas", markdown))
                .await
                .unwrap_err(),
            fixture
                .service
                .create_note(&fixture.auth, write_request("Notes/Plan.canvas", markdown))
                .await
                .unwrap_err(),
        ] {
            match error {
                ServiceError::Write(crate::new_note::WriteError::InvalidCreate { reason }) => {
                    assert!(reason.contains("canvas"), "{reason}");
                }
                other => panic!("expected an invalid canvas refusal, got {other}"),
            }
        }
        assert!(!fixture.root.path().join("Notes/Plan.canvas").exists());

        let created = fixture
            .service
            .create_vault_file(
                &fixture.auth,
                write_request("Notes/Plan.canvas", r#"{"nodes":[],"edges":[]}"#),
            )
            .await
            .unwrap();
        assert_eq!(created.file_type, NewNoteFileType::Canvas);
        assert!(!created.indexed_as_note);

        let mut markdown_request = write_request("Notes/Note.md", "# Note\n");
        markdown_request.file_type = NewNoteFileType::Canvas;
        let created = fixture
            .service
            .create_vault_file(&fixture.auth, markdown_request)
            .await
            .unwrap();
        assert_eq!(created.file_type, NewNoteFileType::Md);
        assert!(created.indexed_as_note);
    }

    #[tokio::test]
    async fn refuses_excluded_and_missing_parent_paths_and_bytes_that_are_no_image() {
        let fixture = fixture(full_policy()).await;
        for (path, expected) in [
            (".obts/state.json", "excluded"),
            (".git/config", "excluded"),
            (".obsidian/plugins/obts/main.js", "excluded"),
            ("Attachments/diagram.png", "cannot be decoded"),
            ("Missing/folder/main.js", "does not exist"),
        ] {
            let error = fixture
                .service
                .create_vault_file(&fixture.auth, write_request(path, "x"))
                .await
                .unwrap_err();
            let message = match error {
                ServiceError::Write(error) => error.to_string(),
                other => other.to_string(),
            };
            assert!(
                message.contains(expected),
                "{path}: expected '{expected}' in '{message}'"
            );
        }
    }

    #[tokio::test]
    async fn reads_back_text_and_base64_bodies() {
        let fixture = fixture(full_policy()).await;
        std::fs::create_dir_all(fixture.root.path().join(".obsidian/plugins/wingman")).unwrap();
        let text = "module.exports = { ok: true };\n";
        let created = fixture
            .service
            .create_vault_file(
                &fixture.auth,
                write_request(".obsidian/plugins/wingman/main.js", text),
            )
            .await
            .unwrap();

        let read = fixture
            .service
            .read_vault_file(
                &fixture.auth,
                ResolvedFileReference {
                    id: created.id.clone(),
                    selection: None,
                },
                VaultFileReadOptions::default(),
            )
            .await
            .unwrap();
        assert_eq!(read.read.encoding, ContentEncoding::Text);
        assert_eq!(read.read.content.as_deref(), Some(text));
        assert!(read.read.content_base64.is_none());
        assert_eq!(read.read.file_type, NewNoteFileType::Other);

        let bytes = [0x00u8, 0xfe, 0x7f, b'b', b'i', b'n'];
        std::fs::create_dir_all(fixture.root.path().join("Attachments")).unwrap();
        let mut request = write_request("Attachments/blob.bin", "");
        request.content = {
            use base64::Engine;
            base64::engine::general_purpose::STANDARD.encode(bytes)
        };
        request.content_encoding = ContentEncoding::Base64;
        let created = fixture
            .service
            .create_vault_file(&fixture.auth, request)
            .await
            .unwrap();
        let read = fixture
            .service
            .read_vault_file(
                &fixture.auth,
                super::ResolvedFileReference {
                    id: created.id.clone(),
                    selection: None,
                },
                VaultFileReadOptions::default(),
            )
            .await
            .unwrap();
        assert_eq!(read.read.encoding, ContentEncoding::Base64);
        assert!(read.read.content.is_none());
        let expected_base64 = {
            use base64::Engine;
            base64::engine::general_purpose::STANDARD.encode(bytes)
        };
        assert_eq!(
            read.read.content_base64.as_deref(),
            Some(expected_base64.as_str())
        );
        assert_eq!(read.read.revision, whole_file_revision_bytes(&bytes));
    }

    #[tokio::test]
    async fn an_opaque_read_refuses_a_selection() {
        let fixture = fixture(full_policy()).await;
        std::fs::create_dir_all(fixture.root.path().join(".obsidian/plugins/wingman")).unwrap();
        fixture
            .service
            .create_vault_file(
                &fixture.auth,
                write_request(".obsidian/plugins/wingman/main.js", "one\ntwo\n"),
            )
            .await
            .unwrap();
        let error = fixture
            .service
            .read_vault_file(
                &fixture.auth,
                ResolvedFileReference {
                    id: crate::model::NoteId::new(".obsidian/plugins/wingman/main.js"),
                    selection: Some(ReferenceSelection::Lines(
                        crate::reference::LineRange::lines(1, 1),
                    )),
                },
                VaultFileReadOptions::default(),
            )
            .await
            .unwrap_err();
        assert!(matches!(error, ServiceError::BadRequest(_)));
    }

    #[tokio::test]
    async fn edits_an_opaque_file_with_the_expected_revision() {
        let fixture = fixture(full_policy()).await;
        std::fs::create_dir_all(fixture.root.path().join(".obsidian/plugins/wingman")).unwrap();
        let created = fixture
            .service
            .create_vault_file(
                &fixture.auth,
                write_request(".obsidian/plugins/wingman/main.js", "v1\n"),
            )
            .await
            .unwrap();

        let missing = fixture
            .service
            .edit_vault_file(
                &fixture.auth,
                &created.id,
                UpdateNoteRequest {
                    content: Some("v2\n".to_string()),
                    content_patch: None,
                    tags: None,
                    metadata: None,
                    expected_revision: None,
                    content_encoding: ContentEncoding::Text,
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            missing,
            ServiceError::Write(crate::new_note::WriteError::PreconditionRequired)
        ));

        let stale = fixture
            .service
            .edit_vault_file(
                &fixture.auth,
                &created.id,
                UpdateNoteRequest {
                    content: Some("v2\n".to_string()),
                    content_patch: None,
                    tags: None,
                    metadata: None,
                    expected_revision: Some(whole_file_revision("another body")),
                    content_encoding: ContentEncoding::Text,
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            stale,
            ServiceError::Write(crate::new_note::WriteError::RevisionMismatch)
        ));

        let patched = fixture
            .service
            .edit_vault_file(
                &fixture.auth,
                &created.id,
                UpdateNoteRequest {
                    content: None,
                    content_patch: Some(vec![crate::new_note::ContentPatchOperation::Append {
                        text: "tail".to_string(),
                    }]),
                    tags: None,
                    metadata: None,
                    expected_revision: Some(created.revision.clone()),
                    content_encoding: ContentEncoding::Text,
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(patched, ServiceError::Write(_)));

        let response = fixture
            .service
            .edit_vault_file(
                &fixture.auth,
                &created.id,
                UpdateNoteRequest {
                    content: Some("v2\n".to_string()),
                    content_patch: None,
                    tags: None,
                    metadata: None,
                    expected_revision: Some(created.revision.clone()),
                    content_encoding: ContentEncoding::Text,
                },
            )
            .await
            .unwrap();
        assert_eq!(response.revision, whole_file_revision("v2\n"));
        assert_eq!(
            std::fs::read_to_string(
                fixture
                    .root
                    .path()
                    .join(".obsidian/plugins/wingman/main.js")
            )
            .unwrap(),
            "v2\n"
        );
        // Still not projected after the edit.
        assert!(
            fixture
                .store
                .get_vault_file_for_policy(
                    &fixture.auth,
                    &crate::model::NoteId::new(".obsidian/plugins/wingman/main.js")
                )
                .await
                .is_none()
        );
    }

    #[tokio::test]
    async fn edit_refuses_an_opaque_file_this_context_cannot_read() {
        let policy = AccessPolicy {
            read: vec![AccessRule::allow(AccessMatcher {
                path_prefix: Some("Notes/".to_string()),
                ..AccessMatcher::default()
            })],
            create: vec![AccessRule::allow(AccessMatcher::allow_all())],
            edit: vec![AccessRule::allow(AccessMatcher::allow_all())],
            ..AccessPolicy::default()
        };
        let fixture = fixture(policy).await;
        std::fs::create_dir_all(fixture.root.path().join(".obsidian/plugins/wingman")).unwrap();
        let created = fixture
            .service
            .create_vault_file(
                &fixture.auth,
                write_request(".obsidian/plugins/wingman/main.js", "v1\n"),
            )
            .await
            .unwrap();
        let error = fixture
            .service
            .edit_vault_file(
                &fixture.auth,
                &created.id,
                UpdateNoteRequest {
                    content: Some("v2\n".to_string()),
                    content_patch: None,
                    tags: None,
                    metadata: None,
                    expected_revision: Some(created.revision.clone()),
                    content_encoding: ContentEncoding::Text,
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(error, ServiceError::NotFound));
    }

    #[tokio::test]
    async fn a_batch_writes_three_files_as_one_commit() {
        let fixture = fixture(full_policy()).await;
        // A folder item creates one folder: its parent has to exist, exactly as
        // it does in a real vault that already carries `.obsidian/`.
        std::fs::create_dir_all(fixture.root.path().join(".obsidian/plugins")).unwrap();
        let batch = ApplyVaultChangesRequest {
            dry_run: false,
            items: vec![
                VaultChangeItem::CreateFolder {
                    path: ".obsidian/plugins/lighttable".to_string(),
                },
                VaultChangeItem::WriteFile {
                    path: ".obsidian/plugins/lighttable/main.js".to_string(),
                    content: "module.exports = {};\n".to_string(),
                    content_encoding: ContentEncoding::Text,
                    expected_revision: None,
                },
                VaultChangeItem::WriteFile {
                    path: ".obsidian/plugins/lighttable/manifest.json".to_string(),
                    content: "{\"id\":\"lighttable\"}\n".to_string(),
                    content_encoding: ContentEncoding::Text,
                    expected_revision: None,
                },
                VaultChangeItem::WriteFile {
                    path: ".obsidian/plugins/lighttable/styles.css".to_string(),
                    content: ".lighttable {}\n".to_string(),
                    content_encoding: ContentEncoding::Text,
                    expected_revision: None,
                },
            ],
        };
        let response = fixture
            .service
            .apply_vault_changes(&fixture.auth, batch)
            .await
            .unwrap();
        assert_eq!(response.status, "applied");
        assert_eq!(response.items_applied, 4);
        assert_eq!(
            response.summary.written_files,
            vec![
                ".obsidian/plugins/lighttable/main.js".to_string(),
                ".obsidian/plugins/lighttable/manifest.json".to_string(),
                ".obsidian/plugins/lighttable/styles.css".to_string(),
            ]
        );
        assert!(response.commit_trailers.iter().any(|trailer| {
            trailer.key == crate::batch_api::BATCH_ORIGIN_TRAILER
                && trailer.value == crate::batch_api::BATCH_ORIGIN_VALUE
        }));
        assert!(response.commit_trailers.iter().any(|trailer| {
            trailer.key == crate::batch_api::BATCH_ID_TRAILER && trailer.value == response.batch_id
        }));
        for (path, content) in [
            (
                ".obsidian/plugins/lighttable/main.js",
                "module.exports = {};\n",
            ),
            (
                ".obsidian/plugins/lighttable/manifest.json",
                "{\"id\":\"lighttable\"}\n",
            ),
            (
                ".obsidian/plugins/lighttable/styles.css",
                ".lighttable {}\n",
            ),
        ] {
            assert_eq!(
                std::fs::read_to_string(fixture.root.path().join(path)).unwrap(),
                content,
                "{path}"
            );
        }
    }

    #[tokio::test]
    async fn a_batch_write_of_identical_bytes_is_a_no_op() {
        let fixture = fixture(full_policy()).await;
        std::fs::create_dir_all(fixture.root.path().join(".obsidian/plugins/wingman")).unwrap();
        let created = fixture
            .service
            .create_vault_file(
                &fixture.auth,
                write_request(".obsidian/plugins/wingman/main.js", "same\n"),
            )
            .await
            .unwrap();
        let response = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                ApplyVaultChangesRequest {
                    dry_run: false,
                    items: vec![VaultChangeItem::WriteFile {
                        path: ".obsidian/plugins/wingman/main.js".to_string(),
                        content: "same\n".to_string(),
                        content_encoding: ContentEncoding::Text,
                        expected_revision: Some(created.revision.clone()),
                    }],
                },
            )
            .await
            .unwrap();
        assert!(response.summary.written_files.is_empty());
        assert_eq!(
            std::fs::read_to_string(
                fixture
                    .root
                    .path()
                    .join(".obsidian/plugins/wingman/main.js")
            )
            .unwrap(),
            "same\n"
        );
    }

    #[tokio::test]
    async fn a_batch_write_with_a_stale_revision_is_412() {
        let fixture = fixture(full_policy()).await;
        std::fs::create_dir_all(fixture.root.path().join(".obsidian/plugins/wingman")).unwrap();
        fixture
            .service
            .create_vault_file(
                &fixture.auth,
                write_request(".obsidian/plugins/wingman/main.js", "old\n"),
            )
            .await
            .unwrap();
        let error = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                ApplyVaultChangesRequest {
                    dry_run: false,
                    items: vec![VaultChangeItem::WriteFile {
                        path: ".obsidian/plugins/wingman/main.js".to_string(),
                        content: "new\n".to_string(),
                        content_encoding: ContentEncoding::Text,
                        expected_revision: Some(whole_file_revision("stale")),
                    }],
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            error,
            ServiceError::Write(crate::new_note::WriteError::RevisionMismatch)
        ));
        assert_eq!(
            std::fs::read_to_string(
                fixture
                    .root
                    .path()
                    .join(".obsidian/plugins/wingman/main.js")
            )
            .unwrap(),
            "old\n"
        );
    }

    #[tokio::test]
    async fn a_batch_write_file_refuses_a_managed_path_and_an_excluded_path() {
        let fixture = fixture(full_policy()).await;
        for (path, expected) in [
            ("Notes/Note.md", "use create_vault_file or edit_vault_file"),
            ("Board.canvas", "use create_vault_file or edit_vault_file"),
            (".obts/state.json", "excluded"),
        ] {
            let error = fixture
                .service
                .apply_vault_changes(
                    &fixture.auth,
                    ApplyVaultChangesRequest {
                        dry_run: false,
                        items: vec![VaultChangeItem::WriteFile {
                            path: path.to_string(),
                            content: "x".to_string(),
                            content_encoding: ContentEncoding::Text,
                            expected_revision: None,
                        }],
                    },
                )
                .await
                .unwrap_err();
            let ServiceError::Write(crate::new_note::WriteError::BatchItemsFailed {
                failures, ..
            }) = error
            else {
                panic!("expected a batch failure for {path}, got {error}");
            };
            assert!(
                failures[0].reason.contains(expected),
                "{path}: {}",
                failures[0].reason
            );
        }
    }

    #[tokio::test]
    async fn a_batch_create_refuses_a_missing_parent_folder() {
        let fixture = fixture(full_policy()).await;
        let error = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                ApplyVaultChangesRequest {
                    dry_run: false,
                    items: vec![VaultChangeItem::WriteFile {
                        path: "Plugins/nowhere/main.js".to_string(),
                        content: "x".to_string(),
                        content_encoding: ContentEncoding::Text,
                        expected_revision: None,
                    }],
                },
            )
            .await
            .unwrap_err();
        let ServiceError::Write(crate::new_note::WriteError::BatchItemsFailed { failures, .. }) =
            error
        else {
            panic!("expected a batch failure, got {error}");
        };
        assert!(failures[0].reason.contains("does not exist"));
    }

    /// Naming extensions keeps an agent right on those files even when the rule
    /// also says `default: true`: the extension condition is what stops the same
    /// rule from writing a plugin bundle.
    #[tokio::test]
    async fn default_and_extensions_still_keep_create_and_edit_on_those_files() {
        let narrowed = || {
            vec![AccessRule::allow(AccessMatcher {
                default: Some(true),
                extensions: vec!["md".to_string(), "base".to_string(), "canvas".to_string()],
                ..AccessMatcher::default()
            })]
        };
        let policy = AccessPolicy {
            read: vec![AccessRule::allow(AccessMatcher::allow_all())],
            create: narrowed(),
            edit: narrowed(),
            ..AccessPolicy::default()
        };
        let fixture = fixture(policy).await;
        plugin_dir(&fixture);
        let now = chrono::Utc::now();
        let allowed = ["Notes/Note.md", "Board.canvas"];
        let refused = [
            "Notes/data.json",
            ".obsidian/plugins/wingman/main.js",
            "plugin.json",
        ];
        for path in allowed {
            assert!(
                fixture
                    .store
                    .authorize_opaque_create(&fixture.auth, path, now)
                    .await
                    .is_ok(),
                "create {path}"
            );
            assert!(
                fixture
                    .store
                    .authorize_opaque_edit(&fixture.auth, path, None, now, now)
                    .await
                    .is_ok(),
                "edit {path}"
            );
        }
        for path in refused {
            assert!(
                fixture
                    .store
                    .authorize_opaque_create(&fixture.auth, path, now)
                    .await
                    .is_err(),
                "create {path}"
            );
            assert!(
                fixture
                    .store
                    .authorize_opaque_edit(&fixture.auth, path, None, now, now)
                    .await
                    .is_err(),
                "edit {path}"
            );
        }

        // The same rule decides the real create path, so a plugin bundle is
        // refused before anything reaches the disk.
        let error = fixture
            .service
            .create_vault_file(
                &fixture.auth,
                write_request(".obsidian/plugins/wingman/main.js", "x"),
            )
            .await
            .unwrap_err();
        assert!(matches!(
            error,
            ServiceError::Write(crate::new_note::WriteError::PolicyDenied { .. })
        ));
        assert!(
            !fixture
                .root
                .path()
                .join(".obsidian/plugins/wingman/main.js")
                .exists()
        );
    }

    /// An agent read rule that names the note kinds and the image kinds keeps
    /// today's reach: notes and image attachments stay readable, and a file
    /// whose extension the rule does not name is not.
    #[tokio::test]
    async fn a_read_right_with_extensions_keeps_notes_and_images_readable() {
        let policy = AccessPolicy {
            read: vec![AccessRule::allow(AccessMatcher {
                default: Some(true),
                extensions: ["md", "base", "canvas", "png", "jpg", "jpeg", "gif", "webp"]
                    .into_iter()
                    .map(str::to_string)
                    .collect(),
                ..AccessMatcher::default()
            })],
            create: vec![AccessRule::allow(AccessMatcher::allow_all())],
            edit: vec![AccessRule::allow(AccessMatcher::allow_all())],
            ..AccessPolicy::default()
        };
        let fixture = fixture(policy).await;
        fixture
            .service
            .create_vault_file(&fixture.auth, write_request("Notes/Note.md", "# Note\n"))
            .await
            .unwrap();
        let note = fixture
            .service
            .get_vault_file(&fixture.auth, &crate::model::NoteId::new("Notes/Note.md"))
            .await
            .unwrap();
        assert_eq!(note.file_type, NewNoteFileType::Md);

        let mut png = Vec::new();
        image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            8,
            8,
            image::Rgba([1, 2, 3, 255]),
        ))
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .unwrap();
        std::fs::create_dir_all(fixture.root.path().join("Attachments")).unwrap();
        std::fs::write(fixture.root.path().join("Attachments/Diagram.png"), &png).unwrap();
        let asset = fixture
            .service
            .get_vault_asset(
                &fixture.auth,
                &ResolvedFileReference {
                    id: crate::model::NoteId::new("Attachments/Diagram.png"),
                    selection: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(asset.mime_type, "image/png");

        // The same read right does not reach an extension it does not name.
        fixture
            .service
            .create_vault_file(&fixture.auth, write_request("Notes/data.json", "{}\n"))
            .await
            .unwrap();
        let error = fixture
            .service
            .get_vault_file(&fixture.auth, &crate::model::NoteId::new("Notes/data.json"))
            .await
            .unwrap_err();
        assert!(matches!(error, ServiceError::NotFound));
    }

    /// Replacing an existing file in a batch is the same compare-and-swap as
    /// every other existing-file mutation, so it needs the revision the caller
    /// read; a create needs none.
    #[tokio::test]
    async fn a_batch_replace_requires_the_expected_revision() {
        let fixture = fixture(full_policy()).await;
        std::fs::create_dir_all(fixture.root.path().join(".obsidian/plugins/wingman")).unwrap();
        let path = ".obsidian/plugins/wingman/main.js";
        let created = fixture
            .service
            .create_vault_file(&fixture.auth, write_request(path, "old\n"))
            .await
            .unwrap();

        let missing = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                ApplyVaultChangesRequest {
                    dry_run: false,
                    items: vec![VaultChangeItem::WriteFile {
                        path: path.to_string(),
                        content: "new\n".to_string(),
                        content_encoding: ContentEncoding::Text,
                        expected_revision: None,
                    }],
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(
            missing,
            ServiceError::Write(crate::new_note::WriteError::PreconditionRequired)
        ));
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join(path)).unwrap(),
            "old\n"
        );

        let replaced = fixture
            .service
            .apply_vault_changes(
                &fixture.auth,
                ApplyVaultChangesRequest {
                    dry_run: false,
                    items: vec![VaultChangeItem::WriteFile {
                        path: path.to_string(),
                        content: "new\n".to_string(),
                        content_encoding: ContentEncoding::Text,
                        expected_revision: Some(created.revision),
                    }],
                },
            )
            .await
            .unwrap();
        assert_eq!(replaced.summary.written_files, vec![path.to_string()]);
        assert_eq!(
            std::fs::read_to_string(fixture.root.path().join(path)).unwrap(),
            "new\n"
        );
    }

    /// An upper-case extension is the managed file it is parsed as, so it is
    /// created, projected and read back like its lower-case spelling.
    #[tokio::test]
    async fn an_upper_case_extension_is_the_managed_file_it_names() {
        let fixture = fixture(full_policy()).await;
        let created = fixture
            .service
            .create_vault_file(&fixture.auth, write_request("Notes/Upper.MD", "# Upper\n"))
            .await
            .unwrap();
        assert_eq!(created.file_type, NewNoteFileType::Md);
        assert!(created.indexed_as_note);
        let read = fixture
            .service
            .get_vault_file(&fixture.auth, &crate::model::NoteId::new("Notes/Upper.MD"))
            .await
            .unwrap();
        assert_eq!(read.file_type, NewNoteFileType::Md);
        assert!(read.content.contains("# Upper"));
    }
}
