use std::collections::{BTreeMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant, SystemTime};

use chrono::{DateTime, Utc};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::sync::Semaphore;
use tokio::task::JoinHandle;
use tokio::time::sleep;
use tracing::{info, warn};

use crate::headless::{HeadlessClient, HeadlessFilesystemGuard};
use crate::model::NoteId;
use crate::new_note::NewNoteFileType;
use crate::persistence::{ObtsProjectionState, PostgresPersistence};
use crate::root_ignore::{RootIgnoreError, RootIgnorePolicy};
use crate::store::{
    FilesystemProjectionStatus, LocalProjectionOutcome, RecoveredVaultFileState, VaultStore,
};

#[derive(Clone, Debug)]
pub struct FilesystemSource {
    root: Arc<PathBuf>,
    watermark: Arc<RwLock<FilesystemWatermark>>,
    persistence: Option<Arc<PostgresPersistence>>,
    max_text_bytes: u64,
    body_slots: Arc<Semaphore>,
    #[cfg(test)]
    active_inputs: Arc<std::sync::atomic::AtomicUsize>,
    #[cfg(test)]
    pub(crate) input_highwater: Arc<std::sync::atomic::AtomicUsize>,
    #[cfg(test)]
    body_waiters: Arc<std::sync::atomic::AtomicUsize>,
    #[cfg(test)]
    write_stage_gate: Arc<std::sync::Mutex<Option<Arc<WriteStageGate>>>>,
    #[cfg(test)]
    last_persisted_projection_state: Arc<RwLock<Option<ObtsProjectionState>>>,
    pub(crate) projection_lock: Arc<tokio::sync::RwLock<()>>,
    // Serializes Rust stages; the service holds the headless guard against Node writes.
    mutation_lock: Arc<tokio::sync::Mutex<()>>,
}

#[derive(Clone, Debug, Default)]
struct FilesystemWatermark {
    observed: String,
    indexed: String,
    generation: u64,
    observed_generation: u64,
    indexed_generation: u64,
    indexed_files: BTreeMap<String, AttestedFile>,
    pending_local_files: BTreeMap<String, Option<AttestedFile>>,
    read_view_ready: bool,
    unpublished_local_files: HashSet<String>,
    indexed_policy: Option<Option<String>>,
    projection_status: FilesystemProjectionStatus,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct AttestedFile {
    oid: String,
    revision: String,
    bytes: u64,
}

#[derive(Clone, Debug)]
pub struct FilesystemFile {
    pub path: String,
    pub content: String,
    pub(crate) lease: Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    #[cfg(test)]
    _active_input: Arc<ActiveInput>,
    pub revision: String,
    pub oid: String,
    identity: FileIdentity,
    pub created_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
}

/// An image attachment read exactly from the visible headless vault.
#[derive(Clone, Debug)]
pub struct AssetFile {
    pub path: String,
    pub bytes: Vec<u8>,
    pub size_bytes: u64,
    pub(crate) lease: Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    pub created_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
}

/// A vault file the bridge does not parse, read exactly as bytes.
#[derive(Clone, Debug)]
pub struct RawFilesystemFile {
    pub path: String,
    pub bytes: Vec<u8>,
    pub revision: String,
    pub oid: String,
    pub size_bytes: u64,
    pub(crate) lease: Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    pub created_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
}

/// One verified read of a vault file, before it is decoded as text or kept as
/// bytes.
#[derive(Debug)]
struct BoundedFileRead {
    lease: Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    #[cfg(test)]
    active_input: Arc<ActiveInput>,
    bytes: Vec<u8>,
    revision: String,
    oid: String,
    identity: FileIdentity,
    created_at: Option<DateTime<Utc>>,
    updated_at: DateTime<Utc>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileIdentity {
    len: u64,
    modified: Option<SystemTime>,
}

#[cfg(test)]
#[derive(Debug)]
struct WriteStageGate {
    entered: tokio::sync::Notify,
    finished: tokio::sync::Notify,
    release: (std::sync::Mutex<bool>, std::sync::Condvar),
}

#[cfg(test)]
impl WriteStageGate {
    fn pause(&self) {
        self.entered.notify_one();
        let mut released = self.release.0.lock().expect("write gate lock");
        while !*released {
            released = self.release.1.wait(released).expect("write gate wait");
        }
    }

    fn release(&self) {
        *self.release.0.lock().expect("write gate lock") = true;
        self.release.1.notify_one();
    }
}

#[cfg(test)]
struct FinishWriteGate(Arc<WriteStageGate>);
#[cfg(test)]
struct ReleaseWriteGateOnDrop(Arc<WriteStageGate>);
#[cfg(test)]
impl Drop for ReleaseWriteGateOnDrop {
    fn drop(&mut self) {
        self.0.release();
    }
}
#[cfg(test)]
impl Drop for FinishWriteGate {
    fn drop(&mut self) {
        self.0.finished.notify_one();
    }
}

#[cfg(test)]
struct BodyLeaseWaiter(Arc<std::sync::atomic::AtomicUsize>);
#[cfg(test)]
impl BodyLeaseWaiter {
    fn enter(counter: Arc<std::sync::atomic::AtomicUsize>) -> Self {
        counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Self(counter)
    }
}
#[cfg(test)]
impl Drop for BodyLeaseWaiter {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

#[cfg(test)]
#[derive(Debug)]
struct ActiveInput(Arc<std::sync::atomic::AtomicUsize>);
#[cfg(test)]
impl Drop for ActiveInput {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

impl FilesystemSource {
    pub fn new(root: impl AsRef<Path>) -> Result<Self, FilesystemError> {
        Self::new_with_max_text_bytes(root, 512 * 1024 * 1024)
    }

    pub fn new_with_max_text_bytes(
        root: impl AsRef<Path>,
        max_text_bytes: u64,
    ) -> Result<Self, FilesystemError> {
        Self::build(root, None, max_text_bytes, 1)
    }

    pub async fn new_with_persistence(
        root: impl AsRef<Path>,
        persistence: Arc<PostgresPersistence>,
        max_text_bytes: u64,
    ) -> Result<Self, FilesystemError> {
        Self::new_with_persistence_and_budgets(root, persistence, max_text_bytes, 1).await
    }

    pub async fn new_with_persistence_and_budgets(
        root: impl AsRef<Path>,
        persistence: Arc<PostgresPersistence>,
        max_text_bytes: u64,
        max_inflight_bodies: usize,
    ) -> Result<Self, FilesystemError> {
        let source = Self::build(root, Some(persistence), max_text_bytes, max_inflight_bodies)?;
        if let Some(state) = source
            .persistence
            .as_ref()
            .expect("projection persistence")
            .load_obts_projection_state()
            .await
            .map_err(|error| FilesystemError::Projection(error.to_string()))?
            && let Some(indexed_commit) = state.indexed_commit
        {
            source
                .watermark
                .write()
                .expect("filesystem watermark lock")
                .indexed = indexed_commit;
        }
        Ok(source)
    }

    fn build(
        root: impl AsRef<Path>,
        persistence: Option<Arc<PostgresPersistence>>,
        max_text_bytes: u64,
        max_inflight_bodies: usize,
    ) -> Result<Self, FilesystemError> {
        fs::create_dir_all(root.as_ref())?;
        let root = root.as_ref().canonicalize()?;
        Ok(Self {
            root: Arc::new(root),
            watermark: Arc::new(RwLock::new(FilesystemWatermark::default())),
            persistence,
            max_text_bytes,
            body_slots: Arc::new(Semaphore::new(max_inflight_bodies.max(1))),
            #[cfg(test)]
            active_inputs: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            #[cfg(test)]
            input_highwater: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            #[cfg(test)]
            body_waiters: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            #[cfg(test)]
            write_stage_gate: Arc::new(std::sync::Mutex::new(None)),
            #[cfg(test)]
            last_persisted_projection_state: Arc::new(RwLock::new(None)),
            projection_lock: Arc::new(tokio::sync::RwLock::new(())),
            mutation_lock: Arc::new(tokio::sync::Mutex::new(())),
        })
    }

    pub fn root(&self) -> &Path {
        self.root.as_path()
    }

    pub async fn scan(&self) -> Result<BTreeMap<String, FilesystemFile>, FilesystemError> {
        if self.persistence.is_some() {
            return Err(FilesystemError::Projection(
                "body snapshots are disabled for PostgreSQL".to_string(),
            ));
        }
        let generation = self
            .watermark
            .read()
            .expect("filesystem watermark lock")
            .generation;
        let before = self.supported_metadata().await?;
        let mut files = BTreeMap::new();
        for (path, identity) in &before {
            let file = self.read(path).await?;
            if file.identity != *identity {
                return Err(FilesystemError::ProjectionChanged);
            }
            files.insert(path.clone(), file);
        }
        if self.supported_metadata().await? != before {
            return Err(FilesystemError::ProjectionChanged);
        }
        let observed = snapshot_revision(&files);
        let mut watermark = self.watermark.write().expect("filesystem watermark lock");
        if watermark.generation == generation {
            watermark.observed = observed;
            watermark.observed_generation = generation;
        } else {
            watermark.observed = "dirty".to_string();
        }
        Ok(files)
    }

    async fn supported_metadata(&self) -> Result<BTreeMap<String, FileIdentity>, FilesystemError> {
        let policy = RootIgnorePolicy::read(self.root())?;
        self.supported_metadata_for(Arc::new(policy)).await
    }

    async fn supported_metadata_for(
        &self,
        policy: Arc<RootIgnorePolicy>,
    ) -> Result<BTreeMap<String, FileIdentity>, FilesystemError> {
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || list_root_metadata(root.as_path(), &policy))
            .await
            .map_err(|error| FilesystemError::Task(error.to_string()))?
    }

    pub(crate) async fn ensure_projected_write_size(
        &self,
        path: &str,
        replacement_bytes: u64,
    ) -> Result<(), FilesystemError> {
        let _ = normalize_relative_path(path)?;
        self.ensure_runtime_size([replacement_bytes])
    }

    pub(crate) fn ensure_runtime_size<I>(&self, sizes: I) -> Result<(), FilesystemError>
    where
        I: IntoIterator<Item = u64>,
    {
        for size in sizes {
            if size > self.max_text_bytes {
                return Err(FilesystemError::ProjectionLimitExceeded {
                    limit: self.max_text_bytes,
                });
            }
        }
        Ok(())
    }

    pub fn is_index_current(&self) -> bool {
        let watermark = self.watermark.read().expect("filesystem watermark lock");
        watermark.read_view_ready
            && watermark.unpublished_local_files.is_empty()
            && !watermark.observed.is_empty()
            && watermark.observed == watermark.indexed
            && watermark.observed_generation == watermark.generation
            && watermark.indexed_generation == watermark.generation
            && RootIgnorePolicy::read(self.root())
                .ok()
                .map(|policy| policy.blob_oid)
                == watermark.indexed_policy
    }

    pub fn is_read_available(&self) -> bool {
        let watermark = self.watermark.read().expect("filesystem watermark lock");
        watermark.read_view_ready
            && watermark.unpublished_local_files.is_empty()
            && !watermark.indexed.is_empty()
            && RootIgnorePolicy::read(self.root())
                .ok()
                .map(|policy| policy.blob_oid)
                == watermark.indexed_policy
    }

    pub fn revisions(&self) -> (String, String) {
        let watermark = self.watermark.read().expect("filesystem watermark lock");
        (watermark.observed.clone(), watermark.indexed.clone())
    }

    pub fn indexed_commit(&self) -> Option<String> {
        let indexed = self
            .watermark
            .read()
            .expect("filesystem watermark lock")
            .indexed
            .clone();
        (!indexed.is_empty()).then_some(indexed)
    }

    pub async fn purge_persisted_raw_content(&self) -> Result<(), FilesystemError> {
        if let Some(persistence) = self.persistence.as_ref() {
            persistence
                .purge_raw_projection_content()
                .await
                .map_err(|error| FilesystemError::Projection(error.to_string()))?;
        }
        Ok(())
    }

    pub async fn reset_commit_projection(&self) -> Result<(), FilesystemError> {
        {
            let mut watermark = self.watermark.write().expect("filesystem watermark lock");
            watermark.generation = watermark.generation.wrapping_add(1);
            watermark.observed = "dirty".to_string();
            watermark.indexed.clear();
            watermark.observed_generation = watermark.generation;
            watermark.indexed_generation = 0;
            watermark.indexed_files.clear();
            watermark.pending_local_files.clear();
            watermark.unpublished_local_files.clear();
            watermark.read_view_ready = false;
            watermark.indexed_policy = None;
        }
        self.persist_projection_state(ObtsProjectionState {
            indexed_commit: None,
            target_commit: None,
            status: "uninitialized".to_string(),
            failure_code: None,
            updated_at: Utc::now(),
        })
        .await
    }

    async fn begin_commit_projection(&self, target: &str) -> Result<u64, FilesystemError> {
        let (generation, indexed_commit) = {
            let mut watermark = self.watermark.write().expect("filesystem watermark lock");
            watermark.read_view_ready = false;
            watermark.generation = watermark.generation.wrapping_add(1);
            watermark.observed = target.to_string();
            watermark.observed_generation = watermark.generation;
            (
                watermark.generation,
                (!watermark.indexed.is_empty()).then(|| watermark.indexed.clone()),
            )
        };
        self.persist_projection_state(ObtsProjectionState {
            indexed_commit,
            target_commit: Some(target.to_string()),
            status: "projecting".to_string(),
            failure_code: None,
            updated_at: Utc::now(),
        })
        .await?;
        Ok(generation)
    }

    async fn complete_commit_projection(
        &self,
        target: &str,
        generation: u64,
        indexed_files: BTreeMap<String, AttestedFile>,
        policy_oid: Option<String>,
    ) -> Result<(), FilesystemError> {
        let previous = {
            let watermark = self.watermark.read().expect("filesystem watermark lock");
            if watermark.generation != generation
                || watermark.observed_generation != generation
                || watermark.observed != target
            {
                return Err(FilesystemError::ProjectionChanged);
            }
            (!watermark.indexed.is_empty()).then(|| watermark.indexed.clone())
        };
        self.persist_projection_state(ObtsProjectionState {
            indexed_commit: Some(target.to_string()),
            target_commit: None,
            status: "current".to_string(),
            failure_code: None,
            updated_at: Utc::now(),
        })
        .await?;
        let projection_changed = {
            let mut watermark = self.watermark.write().expect("filesystem watermark lock");
            if watermark.generation != generation
                || watermark.observed_generation != generation
                || watermark.observed != target
            {
                true
            } else {
                watermark.indexed = target.to_string();
                watermark.read_view_ready = true;
                watermark.indexed_generation = generation;
                watermark.indexed_files = indexed_files;
                watermark.pending_local_files.clear();
                watermark.unpublished_local_files.clear();
                watermark.indexed_policy = Some(policy_oid);
                false
            }
        };
        if projection_changed {
            self.persist_projection_state(ObtsProjectionState {
                indexed_commit: previous,
                target_commit: Some(target.to_string()),
                status: "projecting".to_string(),
                failure_code: Some("projection_changed".to_string()),
                updated_at: Utc::now(),
            })
            .await?;
            return Err(FilesystemError::ProjectionChanged);
        }
        Ok(())
    }

    async fn record_projection_failure(&self, target: &str, error: &FilesystemError) {
        self.watermark
            .write()
            .expect("filesystem watermark lock")
            .read_view_ready = false;
        let state = ObtsProjectionState {
            indexed_commit: self.indexed_commit(),
            target_commit: Some(target.to_string()),
            status: "projecting".to_string(),
            failure_code: Some(error.code().to_string()),
            updated_at: Utc::now(),
        };
        if let Err(persistence_error) = self.persist_projection_state(state).await {
            warn!(error = %persistence_error, "failed to persist projection failure state");
        }
    }

    async fn persist_projection_state(
        &self,
        state: ObtsProjectionState,
    ) -> Result<(), FilesystemError> {
        #[cfg(test)]
        {
            *self
                .last_persisted_projection_state
                .write()
                .expect("projection state lock") = Some(state.clone());
        }
        if let Some(persistence) = self.persistence.as_ref() {
            persistence
                .save_obts_projection_state(&state)
                .await
                .map_err(|error| FilesystemError::Projection(error.to_string()))?;
        }
        Ok(())
    }

    #[allow(dead_code)]
    pub(crate) fn mark_indexed(&self, files: &BTreeMap<String, FilesystemFile>) {
        let indexed = snapshot_revision(files);
        let policy = RootIgnorePolicy::read(self.root())
            .ok()
            .map(|policy| policy.blob_oid);
        let mut watermark = self.watermark.write().expect("filesystem watermark lock");
        if watermark.observed == indexed && watermark.observed_generation == watermark.generation {
            watermark.indexed = indexed;
            watermark.indexed_generation = watermark.generation;
            watermark.indexed_policy = policy;
            watermark.read_view_ready = true;
            watermark.pending_local_files.clear();
            watermark.unpublished_local_files.clear();
            watermark.indexed_files = files
                .iter()
                .map(|(path, file)| {
                    (
                        path.clone(),
                        AttestedFile {
                            oid: file.oid.clone(),
                            revision: file.revision.clone(),
                            bytes: file.identity.len,
                        },
                    )
                })
                .collect();
        }
    }

    fn indexed_manifest(&self) -> BTreeMap<String, AttestedFile> {
        self.watermark
            .read()
            .expect("filesystem watermark lock")
            .indexed_files
            .clone()
    }

    fn mark_indexed_revisions(
        &self,
        revisions: BTreeMap<String, AttestedFile>,
        policy_oid: Option<String>,
    ) {
        let mut hasher = Sha256::new();
        for (path, file) in &revisions {
            hasher.update(path.as_bytes());
            hasher.update(b"\0");
            hasher.update(file.revision.as_bytes());
            hasher.update(b"\n");
        }
        let indexed = format!("sha256:{}", hex::encode(hasher.finalize()));
        let mut watermark = self.watermark.write().expect("filesystem watermark lock");
        if watermark.observed == indexed && watermark.observed_generation == watermark.generation {
            watermark.indexed = indexed;
            watermark.indexed_generation = watermark.generation;
            watermark.indexed_files = revisions;
            watermark.indexed_policy = Some(policy_oid);
            watermark.read_view_ready = true;
            watermark.pending_local_files.clear();
            watermark.unpublished_local_files.clear();
        }
    }

    pub fn projection_status(&self) -> FilesystemProjectionStatus {
        self.watermark
            .read()
            .expect("filesystem watermark lock")
            .projection_status
            .clone()
    }

    fn record_projection_result(&self, full_audit: bool, result: &Result<usize, FilesystemError>) {
        let now = Utc::now();
        let mut watermark = self.watermark.write().expect("filesystem watermark lock");
        if result.is_err() {
            watermark.read_view_ready = false;
        }
        let status = &mut watermark.projection_status;
        status.attempts_total = status.attempts_total.saturating_add(1);
        match result {
            Ok(_) => {
                status.consecutive_failures = 0;
                status.last_success_at = Some(now);
                status.last_failure_code = None;
                if full_audit {
                    status.full_audits_total = status.full_audits_total.saturating_add(1);
                    status.last_full_audit_at = Some(now);
                }
            }
            Err(error) => {
                status.failures_total = status.failures_total.saturating_add(1);
                status.consecutive_failures = status.consecutive_failures.saturating_add(1);
                status.last_failure_at = Some(now);
                status.last_failure_code = Some(error.code().to_string());
            }
        }
    }

    pub async fn read(&self, path: &str) -> Result<FilesystemFile, FilesystemError> {
        self.read_with_lease(path, None).await
    }

    /// Largest file any byte-exact read or write accepts.
    pub(crate) fn max_file_bytes(&self) -> u64 {
        self.max_text_bytes
    }

    pub(crate) async fn acquire_body_lease(
        &self,
    ) -> Result<Option<Arc<tokio::sync::OwnedSemaphorePermit>>, FilesystemError> {
        if self.persistence.is_none() {
            return Ok(None);
        }
        #[cfg(test)]
        let _waiter = BodyLeaseWaiter::enter(self.body_waiters.clone());
        Ok(Some(Arc::new(
            self.body_slots.clone().acquire_owned().await.map_err(|_| {
                FilesystemError::Projection("body acquisition budget closed".to_string())
            })?,
        )))
    }

    async fn read_with_lease(
        &self,
        path: &str,
        lease: Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    ) -> Result<FilesystemFile, FilesystemError> {
        let (path, read) = self.read_bounded(path, lease).await?;
        let content = String::from_utf8(read.bytes)
            .map_err(|_| FilesystemError::InvalidUtf8(path.clone()))?;
        Ok(FilesystemFile {
            lease: read.lease,
            #[cfg(test)]
            _active_input: read.active_input,
            path,
            content,
            revision: read.revision,
            oid: read.oid,
            identity: read.identity,
            created_at: read.created_at,
            updated_at: read.updated_at,
        })
    }

    /// Reads any vault file the bridge does not parse, byte for byte, bounded by
    /// the configured per-file limit. Opaque files are never decoded as text and
    /// never projected, so this is their only read primitive.
    pub async fn read_raw(&self, path: &str) -> Result<RawFilesystemFile, FilesystemError> {
        let (path, read) = self.read_bounded(path, None).await?;
        Ok(RawFilesystemFile {
            lease: read.lease,
            path,
            bytes: read.bytes,
            revision: read.revision,
            oid: read.oid,
            created_at: read.created_at,
            updated_at: read.updated_at,
            size_bytes: read.identity.len,
        })
    }

    /// Bounded exact read shared by parsed and opaque files: the bytes plus the
    /// revision, blob OID and timestamps they were read with.
    async fn read_bounded(
        &self,
        path: &str,
        lease: Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    ) -> Result<(String, BoundedFileRead), FilesystemError> {
        let body_slot = if lease.is_some() {
            lease
        } else {
            self.acquire_body_lease().await?
        };
        let target = self.safe_raw_target(path)?;
        let path = normalize_relative_path(path)?;
        let max_text_bytes = self.max_text_bytes;
        #[cfg(test)]
        let active_input = {
            let count = self
                .active_inputs
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                + 1;
            self.input_highwater
                .fetch_max(count, std::sync::atomic::Ordering::SeqCst);
            Arc::new(ActiveInput(self.active_inputs.clone()))
        };
        let result = tokio::task::spawn_blocking(move || {
            let before = fs::metadata(&target).map_err(|error| {
                if error.kind() == io::ErrorKind::NotFound {
                    FilesystemError::NotFound
                } else {
                    FilesystemError::Io(error)
                }
            })?;
            if before.len() > max_text_bytes {
                return Err(FilesystemError::ProjectionLimitExceeded {
                    limit: max_text_bytes,
                });
            }
            let file = fs::File::open(&target).map_err(|error| {
                if error.kind() == io::ErrorKind::NotFound {
                    FilesystemError::NotFound
                } else {
                    FilesystemError::Io(error)
                }
            })?;
            let mut bytes = Vec::new();
            file.take(max_text_bytes.saturating_add(1))
                .read_to_end(&mut bytes)?;
            if bytes.len() as u64 > max_text_bytes {
                return Err(FilesystemError::ProjectionLimitExceeded {
                    limit: max_text_bytes,
                });
            }
            let after = fs::metadata(&target)?;
            if before.len() != after.len()
                || before.modified().ok() != after.modified().ok()
                || after.len() != bytes.len() as u64
            {
                return Err(FilesystemError::ProjectionChanged);
            }
            let revision = content_revision(&bytes);
            let oid = git_blob_oid(&bytes);
            Ok::<_, FilesystemError>(BoundedFileRead {
                lease: body_slot,
                #[cfg(test)]
                active_input,
                bytes,
                revision,
                oid,
                identity: FileIdentity {
                    len: after.len(),
                    modified: after.modified().ok(),
                },
                created_at: system_time(after.created().ok()),
                updated_at: system_time(after.modified().ok()).unwrap_or_else(Utc::now),
            })
        })
        .await
        .map_err(|error| FilesystemError::Task(error.to_string()))??;
        Ok((path, result))
    }

    #[cfg(test)]
    pub(crate) fn available_body_slots(&self) -> usize {
        self.body_slots.available_permits()
    }

    #[cfg(test)]
    pub(crate) fn body_lease_waiters(&self) -> usize {
        self.body_waiters.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub(crate) async fn read_attested(
        &self,
        path: &str,
        revision: &str,
    ) -> Result<FilesystemFile, FilesystemError> {
        self.read_attested_with_lease(path, revision, None).await
    }

    pub(crate) async fn read_attested_with_lease(
        &self,
        path: &str,
        revision: &str,
        lease: Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    ) -> Result<FilesystemFile, FilesystemError> {
        let expected = {
            let watermark = self.watermark.read().expect("filesystem watermark lock");
            watermark
                .pending_local_files
                .get(path)
                .cloned()
                .unwrap_or_else(|| watermark.indexed_files.get(path).cloned())
        };
        let result = async {
            let file = self.read_with_lease(path, lease).await?;
            if file.revision != revision
                || expected.as_ref().is_none_or(|expected| {
                    expected.revision != revision || expected.oid != file.oid
                })
            {
                return Err(FilesystemError::ProjectionChanged);
            }
            Ok(file)
        }
        .await;
        if let Err(error) = &result {
            if matches!(
                error,
                FilesystemError::ProjectionChanged | FilesystemError::NotFound
            ) {
                self.mark_sync_pending();
            } else {
                self.mark_dirty();
            }
        }
        result
    }

    async fn file_identity(&self, path: &str) -> Result<FileIdentity, FilesystemError> {
        let target = self.safe_target(path)?;
        tokio::task::spawn_blocking(move || {
            let metadata = fs::metadata(&target).map_err(|error| {
                if error.kind() == io::ErrorKind::NotFound {
                    FilesystemError::NotFound
                } else {
                    FilesystemError::Io(error)
                }
            })?;
            Ok(FileIdentity {
                len: metadata.len(),
                modified: metadata.modified().ok(),
            })
        })
        .await
        .map_err(|error| FilesystemError::Task(error.to_string()))?
    }

    pub(crate) fn is_path_ignored(&self, path: &str) -> Result<bool, FilesystemError> {
        let path = normalize_relative_path(path)?;
        Ok(RootIgnorePolicy::read(self.root())?.ignores(&path, false)?)
    }

    pub async fn create(&self, path: &str, content: &str) -> Result<String, FilesystemError> {
        self.create_bytes(path, content.as_bytes()).await
    }

    /// Creates one file from exact bytes. A managed text kind and a file the
    /// bridge does not parse are written the same way; only the projection
    /// attestation differs.
    pub async fn create_bytes(
        &self,
        path: &str,
        content: &[u8],
    ) -> Result<String, FilesystemError> {
        let _mutation_guard = self.mutation_lock.lock().await;
        self.ensure_runtime_size([content.len() as u64])?;
        let target = self.safe_raw_target(path)?;
        let content = content.to_owned();
        let revision = content_revision(&content);
        let attestation = projectable_attestation(path, &content);
        #[cfg(test)]
        let gate = self
            .write_stage_gate
            .lock()
            .expect("write gate lock")
            .take();
        let temporary = tokio::task::spawn_blocking({
            let target = target.clone();
            move || {
                stage_atomic_write(
                    &target,
                    &content,
                    #[cfg(test)]
                    gate,
                )
            }
        })
        .await
        .map_err(|error| FilesystemError::Task(error.to_string()))??;
        self.commit_visible_write(&target, temporary, true, path, attestation)?;
        Ok(revision)
    }

    pub async fn update(
        &self,
        path: &str,
        content: &str,
        expected_revision: Option<&str>,
    ) -> Result<String, FilesystemError> {
        self.update_bytes(path, content.as_bytes(), expected_revision)
            .await
    }

    /// Replaces one file with exact bytes under the same CAS seam as a managed
    /// text write.
    pub async fn update_bytes(
        &self,
        path: &str,
        content: &[u8],
        expected_revision: Option<&str>,
    ) -> Result<String, FilesystemError> {
        let _mutation_guard = self.mutation_lock.lock().await;
        self.ensure_runtime_size([content.len() as u64])?;
        let target = self.safe_raw_target(path)?;
        let content = content.to_owned();
        let revision = content_revision(&content);
        let attestation = projectable_attestation(path, &content);
        let expected_revision = expected_revision.map(ToOwned::to_owned);
        let max_text_bytes = self.max_text_bytes;
        #[cfg(test)]
        let gate = self
            .write_stage_gate
            .lock()
            .expect("write gate lock")
            .take();
        let temporary = tokio::task::spawn_blocking({
            let target = target.clone();
            move || {
                let actual = source_revision(&target, max_text_bytes)?;
                if let Some(expected) = expected_revision
                    && expected != actual
                {
                    return Err(FilesystemError::Changed { expected, actual });
                }
                let temporary = stage_atomic_write(
                    &target,
                    &content,
                    #[cfg(test)]
                    gate,
                )?;
                Ok::<_, FilesystemError>(temporary)
            }
        })
        .await
        .map_err(|error| FilesystemError::Task(error.to_string()))??;
        self.commit_visible_write(&target, temporary, false, path, attestation)?;
        Ok(revision)
    }

    /// Moves a file inside the vault, preserving its bytes. The destination must
    /// not exist yet and its folder must already exist.
    pub async fn rename_file(&self, from: &str, to: &str) -> Result<(), FilesystemError> {
        let _mutation_guard = self.mutation_lock.lock().await;
        let source = self.safe_raw_target(from)?;
        let destination = self.safe_raw_target(to)?;
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            if !source.is_file() {
                return Err(FilesystemError::NotFound);
            }
            if destination.exists() {
                return Err(FilesystemError::AlreadyExists);
            }
            let parent = destination.parent().ok_or(FilesystemError::PathEscape)?;
            if !parent.is_dir() {
                return Err(FilesystemError::DirectoryNotFound);
            }
            if !parent.canonicalize()?.starts_with(root.as_path()) {
                return Err(FilesystemError::PathEscape);
            }
            fs::rename(&source, &destination)?;
            Ok(())
        })
        .await
        .map_err(|error| FilesystemError::Task(error.to_string()))??;
        self.record_local_mutation(&[to.to_string(), from.to_string()]);
        Ok(())
    }

    /// Creates one empty folder. The parent must exist.
    pub async fn create_dir(&self, path: &str) -> Result<(), FilesystemError> {
        let path = self.ensure_relative_dir_path(path)?;
        let target = self.root.join(&path);
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            let parent = target.parent().ok_or(FilesystemError::PathEscape)?;
            if !parent.is_dir() {
                return Err(FilesystemError::DirectoryNotFound);
            }
            if !parent.canonicalize()?.starts_with(root.as_path()) {
                return Err(FilesystemError::PathEscape);
            }
            if target.exists() {
                return Err(FilesystemError::AlreadyExists);
            }
            fs::create_dir(&target)?;
            Ok(())
        })
        .await
        .map_err(|error| FilesystemError::Task(error.to_string()))??;
        Ok(())
    }

    /// Removes one empty folder.
    pub async fn remove_empty_dir(&self, path: &str) -> Result<(), FilesystemError> {
        let path = self.ensure_relative_dir_path(path)?;
        let target = self.root.join(&path);
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            let metadata = match fs::symlink_metadata(&target) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    return Err(FilesystemError::DirectoryNotFound);
                }
                Err(error) => return Err(FilesystemError::Io(error)),
            };
            if metadata.file_type().is_symlink() {
                return Err(FilesystemError::Symlink);
            }
            if !metadata.is_dir() {
                return Err(FilesystemError::DirectoryNotFound);
            }
            if !target.canonicalize()?.starts_with(root.as_path()) {
                return Err(FilesystemError::PathEscape);
            }
            if fs::read_dir(&target)?.next().is_some() {
                return Err(FilesystemError::DirectoryNotEmpty);
            }
            fs::remove_dir(&target)?;
            Ok(())
        })
        .await
        .map_err(|error| FilesystemError::Task(error.to_string()))??;
        Ok(())
    }

    /// Removes one file.
    pub async fn remove_file(&self, path: &str) -> Result<(), FilesystemError> {
        let _mutation_guard = self.mutation_lock.lock().await;
        let target = self.safe_raw_target(path)?;
        let path = normalize_relative_path(path)?;
        tokio::task::spawn_blocking(move || match fs::remove_file(&target) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Err(FilesystemError::NotFound),
            Err(error) => Err(FilesystemError::Io(error)),
        })
        .await
        .map_err(|error| FilesystemError::Task(error.to_string()))??;
        self.record_local_mutation(&[path]);
        Ok(())
    }

    /// Deletes one file only while its bytes still match `expected_revision`,
    /// the same compare-and-swap seam a replacement uses, and returns the
    /// removed bytes so a batch can restore them. The removal and the dirty
    /// marker run without a cancellation point between them.
    pub async fn remove_file_at_revision(
        &self,
        path: &str,
        expected_revision: &str,
    ) -> Result<Vec<u8>, FilesystemError> {
        let _mutation_guard = self.mutation_lock.lock().await;
        let target = self.safe_raw_target(path)?;
        let path = normalize_relative_path(path)?;
        let max_bytes = self.max_text_bytes;
        let remove = || {
            let current = bounded_source_bytes(&target, max_bytes)?;
            let actual = content_revision(&current);
            if actual != expected_revision {
                return Err(FilesystemError::Changed {
                    expected: expected_revision.to_string(),
                    actual,
                });
            }
            fs::remove_file(&target).map_err(|error| {
                if error.kind() == io::ErrorKind::NotFound {
                    FilesystemError::NotFound
                } else {
                    FilesystemError::Io(error)
                }
            })?;
            self.record_local_mutation(std::slice::from_ref(&path));
            Ok(current)
        };
        if matches!(
            tokio::runtime::Handle::current().runtime_flavor(),
            tokio::runtime::RuntimeFlavor::MultiThread
        ) {
            tokio::task::block_in_place(remove)
        } else {
            remove()
        }
    }

    fn ensure_relative_dir_path(&self, path: &str) -> Result<String, FilesystemError> {
        let path = normalize_relative_path(path)?;
        if is_excluded_path(&path) {
            return Err(FilesystemError::UnsupportedPath(path));
        }
        Ok(path)
    }

    /// Marks local paths as unpublished so the projection re-reads them.
    fn record_local_mutation(&self, paths: &[String]) {
        let mut watermark = self.watermark.write().expect("filesystem watermark lock");
        watermark.generation = watermark.generation.wrapping_add(1);
        watermark.observed = "dirty".to_string();
        for path in paths {
            watermark.unpublished_local_files.insert(path.clone());
            watermark.pending_local_files.insert(path.clone(), None);
        }
    }

    fn commit_visible_write(
        &self,
        target: &Path,
        temporary: tempfile::NamedTempFile,
        create_new: bool,
        path: &str,
        attestation: Option<AttestedFile>,
    ) -> Result<(), FilesystemError> {
        // The visible replacement and dirty marker must complete before this task can be canceled.
        let commit = || {
            commit_atomic_write(target, self.root(), temporary, create_new, || {
                let mut watermark = self.watermark.write().expect("filesystem watermark lock");
                watermark.generation = watermark.generation.wrapping_add(1);
                watermark.observed = "dirty".to_string();
                watermark.unpublished_local_files.insert(path.to_string());
                watermark
                    .pending_local_files
                    .insert(path.to_string(), attestation);
            })
        };
        if matches!(
            tokio::runtime::Handle::current().runtime_flavor(),
            tokio::runtime::RuntimeFlavor::MultiThread
        ) {
            tokio::task::block_in_place(commit)
        } else {
            commit()
        }
    }

    pub fn mark_dirty(&self) {
        let mut watermark = self.watermark.write().expect("filesystem watermark lock");
        watermark.generation = watermark.generation.wrapping_add(1);
        watermark.observed = "dirty".to_string();
        watermark.read_view_ready = false;
    }

    pub fn mark_sync_pending(&self) {
        let mut watermark = self.watermark.write().expect("filesystem watermark lock");
        watermark.generation = watermark.generation.wrapping_add(1);
        watermark.observed = "dirty".to_string();
    }

    pub(crate) fn finish_local_projection(&self, path: &str, applied: bool) {
        let mut watermark = self.watermark.write().expect("filesystem watermark lock");
        if applied {
            watermark.unpublished_local_files.remove(path);
        } else {
            watermark.read_view_ready = false;
        }
    }

    /// Whether a supported vault file exists at `path`.
    pub async fn path_exists(&self, path: &str) -> Result<bool, FilesystemError> {
        let path = normalize_relative_path(path)?;
        let target = self.root.join(path);
        tokio::task::spawn_blocking(move || match fs::symlink_metadata(target) {
            Ok(metadata) => Ok(metadata.is_file()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(FilesystemError::Io(error)),
        })
        .await
        .map_err(|error| FilesystemError::Task(error.to_string()))?
    }

    /// Whether `path` is an existing directory inside the vault root.
    pub async fn dir_exists(&self, path: &str) -> Result<bool, FilesystemError> {
        let path = normalize_relative_path(path)?;
        if is_excluded_path(&path) {
            return Err(FilesystemError::UnsupportedPath(path));
        }
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            let target = root.join(&path);
            let canonical = match target.canonicalize() {
                Ok(canonical) => canonical,
                Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
                Err(error) => return Err(FilesystemError::Io(error)),
            };
            if !canonical.starts_with(root.as_path()) {
                return Err(FilesystemError::PathEscape);
            }
            match fs::symlink_metadata(&canonical) {
                Ok(metadata) => Ok(metadata.is_dir()),
                Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
                Err(error) => Err(FilesystemError::Io(error)),
            }
        })
        .await
        .map_err(|error| FilesystemError::Task(error.to_string()))?
    }

    /// Every supported file path in the vault, sorted.
    pub async fn list_supported_files(&self) -> Result<Vec<String>, FilesystemError> {
        let mut paths = self
            .supported_metadata()
            .await?
            .into_keys()
            .collect::<Vec<_>>();
        paths.sort();
        Ok(paths)
    }

    /// Supported file paths under `prefix`: the whole subtree when `recursive`,
    /// otherwise its direct files. Excluded and root-ignored paths are not
    /// listed. A missing directory is `NotFound`.
    pub async fn list_under(
        &self,
        prefix: &str,
        recursive: bool,
    ) -> Result<Vec<String>, FilesystemError> {
        let prefix = normalize_relative_path(prefix)?;
        if is_excluded_path(&prefix) {
            return Err(FilesystemError::UnsupportedPath(prefix));
        }
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            let directory = root.join(&prefix);
            match fs::metadata(&directory) {
                Ok(metadata) if metadata.is_dir() => {}
                Ok(_) => return Ok(Vec::new()),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    return Err(FilesystemError::NotFound);
                }
                Err(error) => return Err(FilesystemError::Io(error)),
            }
            let policy = RootIgnorePolicy::read(&root)?;
            let mut paths = Vec::new();
            collect_paths_under(&root, &prefix, recursive, &policy, &mut paths)?;
            paths.sort();
            Ok(paths)
        })
        .await
        .map_err(|error| FilesystemError::Task(error.to_string()))?
    }

    /// Every file under `prefix`, supported or not, honouring the same exclusion
    /// and root-ignore rules as the projection.
    pub async fn list_all_files_under(
        &self,
        prefix: &str,
        recursive: bool,
    ) -> Result<Vec<String>, FilesystemError> {
        self.list_under_filtered(prefix, recursive, false).await
    }

    /// Every folder under `prefix`, shallowest first, excluding internal state.
    pub async fn list_dirs_under(&self, prefix: &str) -> Result<Vec<String>, FilesystemError> {
        let prefix = normalize_relative_path(prefix)?;
        if is_excluded_path(&prefix) {
            return Err(FilesystemError::UnsupportedPath(prefix));
        }
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            let policy = RootIgnorePolicy::read(&root)?;
            let mut directories = Vec::new();
            collect_dirs_under(&root, &prefix, &policy, &mut directories)?;
            directories.sort();
            directories.sort_by_key(|directory| directory.matches('/').count());
            Ok(directories)
        })
        .await
        .map_err(|error| FilesystemError::Task(error.to_string()))?
    }

    async fn list_under_filtered(
        &self,
        prefix: &str,
        recursive: bool,
        supported_only: bool,
    ) -> Result<Vec<String>, FilesystemError> {
        let prefix = normalize_relative_path(prefix)?;
        if is_excluded_path(&prefix) {
            return Err(FilesystemError::UnsupportedPath(prefix));
        }
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            let directory = root.join(&prefix);
            match fs::metadata(&directory) {
                Ok(metadata) if metadata.is_dir() => {}
                Ok(_) => return Ok(Vec::new()),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    return Err(FilesystemError::NotFound);
                }
                Err(error) => return Err(FilesystemError::Io(error)),
            }
            let policy = RootIgnorePolicy::read(&root)?;
            let mut paths = Vec::new();
            collect_paths_under_with(
                &root,
                &prefix,
                recursive,
                supported_only,
                &policy,
                &mut paths,
            )?;
            paths.sort();
            Ok(paths)
        })
        .await
        .map_err(|error| FilesystemError::Task(error.to_string()))?
    }

    /// Validates that `path` names a bridge-supported vault file and returns its
    /// normalized form.
    pub fn ensure_supported_path(&self, path: &str) -> Result<String, FilesystemError> {
        let normalized = normalize_relative_path(path)?;
        if !is_supported_path(&normalized) || is_excluded_path(&normalized) {
            return Err(FilesystemError::UnsupportedPath(normalized));
        }
        Ok(normalized)
    }

    /// Validates that `path` names an image attachment the bridge serves and
    /// returns its normalized form.
    pub fn ensure_asset_path(&self, path: &str) -> Result<String, FilesystemError> {
        let normalized = normalize_relative_path(path)?;
        if !is_asset_path(&normalized) || is_excluded_path(&normalized) {
            return Err(FilesystemError::UnsupportedPath(normalized));
        }
        Ok(normalized)
    }

    /// Reads an image attachment's exact bytes, bounded by `limit`. The bytes
    /// are not UTF-8 decoded and the file is verified unchanged across the
    /// read, like a text read.
    pub async fn read_bytes(&self, path: &str, limit: u64) -> Result<AssetFile, FilesystemError> {
        self.read_bytes_with_lease(path, limit, None).await
    }

    /// Reads one image attachment under an operation's existing body lease when
    /// it has one, so a file read that also returns its embedded images uses
    /// one body slot for both instead of taking a second while holding the
    /// first.
    pub(crate) async fn read_bytes_with_lease(
        &self,
        path: &str,
        limit: u64,
        lease: Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
    ) -> Result<AssetFile, FilesystemError> {
        let lease = match lease {
            Some(lease) => Some(lease),
            None => self.acquire_body_lease().await?,
        };
        let target = self.safe_asset_target(path)?;
        let path = normalize_relative_path(path)?;
        tokio::task::spawn_blocking(move || {
            let before = fs::metadata(&target).map_err(|error| {
                if error.kind() == io::ErrorKind::NotFound {
                    FilesystemError::NotFound
                } else {
                    FilesystemError::Io(error)
                }
            })?;
            if before.len() > limit {
                return Err(FilesystemError::AssetLimitExceeded { limit });
            }
            let mut bytes = Vec::new();
            fs::File::open(&target)
                .map_err(|error| {
                    if error.kind() == io::ErrorKind::NotFound {
                        FilesystemError::NotFound
                    } else {
                        FilesystemError::Io(error)
                    }
                })?
                .take(limit.saturating_add(1))
                .read_to_end(&mut bytes)?;
            if bytes.len() as u64 > limit {
                return Err(FilesystemError::AssetLimitExceeded { limit });
            }
            let after = fs::metadata(&target)?;
            if before.len() != after.len()
                || before.modified().ok() != after.modified().ok()
                || after.len() != bytes.len() as u64
            {
                return Err(FilesystemError::ProjectionChanged);
            }
            Ok(AssetFile {
                lease,
                path,
                bytes,
                size_bytes: after.len(),
                created_at: system_time(after.created().ok()),
                updated_at: system_time(after.modified().ok()).unwrap_or_else(Utc::now),
            })
        })
        .await
        .map_err(|error| FilesystemError::Task(error.to_string()))?
    }

    /// Size and timestamps of an image attachment, for a policy decision that
    /// does not need its bytes.
    pub async fn asset_metadata(
        &self,
        path: &str,
    ) -> Result<(u64, Option<DateTime<Utc>>, DateTime<Utc>), FilesystemError> {
        let target = self.safe_asset_target(path)?;
        let metadata = tokio::task::spawn_blocking(move || fs::metadata(&target))
            .await
            .map_err(|error| FilesystemError::Task(error.to_string()))?
            .map_err(|error| match error.kind() {
                io::ErrorKind::NotFound => FilesystemError::NotFound,
                _ => FilesystemError::Io(error),
            })?;
        Ok((
            metadata.len(),
            system_time(metadata.created().ok()),
            system_time(metadata.modified().ok()).unwrap_or_else(Utc::now),
        ))
    }

    /// Every image attachment path in the vault, sorted, excluding hard-excluded
    /// and root-ignored paths. Used to resolve embed targets the way Obsidian
    /// does; assets are never part of the text projection.
    pub async fn asset_paths(&self) -> Result<Vec<String>, FilesystemError> {
        let root = self.root.clone();
        let policy = Arc::new(RootIgnorePolicy::read(self.root())?);
        tokio::task::spawn_blocking(move || {
            let mut paths = Vec::new();
            walk_asset_paths(root.as_path(), root.as_path(), &policy, &mut paths)?;
            paths.sort();
            paths.dedup();
            Ok(paths)
        })
        .await
        .map_err(|error| FilesystemError::Task(error.to_string()))?
    }

    fn safe_target(&self, relative: &str) -> Result<PathBuf, FilesystemError> {
        self.safe_target_matching(relative, is_supported_path)
    }

    /// Write and byte-exact read target: every path except the hard-excluded
    /// ones. An image is one of them, and whoever reads it through here owes it
    /// the image read checks.
    fn safe_raw_target(&self, relative: &str) -> Result<PathBuf, FilesystemError> {
        self.safe_target_matching(relative, |_| true)
    }

    fn safe_asset_target(&self, relative: &str) -> Result<PathBuf, FilesystemError> {
        self.safe_target_matching(relative, is_asset_path)
    }

    fn safe_target_matching(
        &self,
        relative: &str,
        accepted: fn(&str) -> bool,
    ) -> Result<PathBuf, FilesystemError> {
        let normalized = normalize_relative_path(relative)?;
        if !accepted(&normalized) || is_excluded_path(&normalized) {
            return Err(FilesystemError::UnsupportedPath(normalized));
        }
        let target = self.root.join(&normalized);
        let parent = target.parent().ok_or(FilesystemError::PathEscape)?;
        let mut existing_parent = parent;
        while !existing_parent.is_dir() {
            if existing_parent.exists() {
                return Err(FilesystemError::PathEscape);
            }
            existing_parent = existing_parent
                .parent()
                .ok_or(FilesystemError::PathEscape)?;
        }
        let canonical_parent = existing_parent.canonicalize()?;
        if !canonical_parent.starts_with(self.root.as_path()) {
            return Err(FilesystemError::PathEscape);
        }
        if fs::symlink_metadata(&target)
            .map(|metadata| metadata.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err(FilesystemError::Symlink);
        }
        Ok(target)
    }
}

pub async fn hydrate_runtime_snapshot(
    store: &VaultStore,
    source: &FilesystemSource,
) -> Result<usize, FilesystemError> {
    let expected_metadata = source.supported_metadata().await?;
    if store.uses_sql_backend() {
        return Err(FilesystemError::Projection(
            "runtime body hydration is disabled".to_string(),
        ));
    }
    let mut prepared = Vec::with_capacity(expected_metadata.len());
    for (path, identity) in &expected_metadata {
        let file = source.read(path).await?;
        if file.identity != *identity {
            return Err(FilesystemError::ProjectionChanged);
        }
        prepared.push(
            store
                .prepare_runtime_filesystem_file(recovered_file(file))
                .await,
        );
    }
    if source.supported_metadata().await? != expected_metadata {
        return Err(FilesystemError::ProjectionChanged);
    }
    let count = prepared.len();
    store.replace_runtime_filesystem_snapshot(prepared).await;
    Ok(count)
}

pub async fn synchronize_commit_projection(
    store: &VaultStore,
    source: &FilesystemSource,
    guard: &mut HeadlessFilesystemGuard<'_>,
    client: &HeadlessClient,
    full_audit: bool,
    hydrate_runtime: bool,
) -> Result<usize, FilesystemError> {
    let result = async {
        let indexed_commit = source.indexed_commit();
        let delta = guard
            .read_index_delta(client, indexed_commit.as_deref())
            .await
            .map_err(|error| FilesystemError::Headless(error.to_string()))?;
        let (delta, recheck_rebuild) =
            resolve_projection_delta_for_source(source, delta, || async {
                guard
                    .read_index_delta(client, None)
                    .await
                    .map_err(|error| FilesystemError::Headless(error.to_string()))
            })
            .await?;
        let recheck_commit = if recheck_rebuild {
            None
        } else {
            indexed_commit.clone()
        };
        let changed = apply_commit_delta_inner(
            store,
            source,
            indexed_commit,
            delta,
            full_audit,
            hydrate_runtime,
            Some(async move {
                guard
                    .read_index_delta(client, recheck_commit.as_deref())
                    .await
                    .map_err(|error| FilesystemError::Headless(error.to_string()))
            }),
        )
        .await?;
        Ok(changed)
    }
    .await;
    source.record_projection_result(full_audit, &result);
    result
}

async fn resolve_projection_delta_for_source<F, Fut>(
    source: &FilesystemSource,
    delta: crate::headless::HeadlessIndexDelta,
    fetch_rebuild: F,
) -> Result<(crate::headless::HeadlessIndexDelta, bool), FilesystemError>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<crate::headless::HeadlessIndexDelta, FilesystemError>>,
{
    let target = delta.head.clone();
    let result = resolve_projection_delta(delta, fetch_rebuild).await;
    if let (Some(target), Err(error)) = (target, &result) {
        source.record_projection_failure(&target, error).await;
    }
    result
}

async fn resolve_projection_delta<F, Fut>(
    delta: crate::headless::HeadlessIndexDelta,
    fetch_rebuild: F,
) -> Result<(crate::headless::HeadlessIndexDelta, bool), FilesystemError>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<crate::headless::HeadlessIndexDelta, FilesystemError>>,
{
    if delta.mode != "diverged" {
        return Ok((delta, false));
    }
    info!("projection cursor diverged; rebuilding");
    let rebuild = fetch_rebuild().await?;
    if rebuild.mode != "rebuild" || rebuild.base.is_some() {
        return Err(FilesystemError::InvalidDelta(
            "diverged projection requires a full rebuild delta".to_string(),
        ));
    }
    Ok((rebuild, true))
}

#[cfg(test)]
pub(crate) async fn apply_commit_delta(
    store: &VaultStore,
    source: &FilesystemSource,
    indexed_commit: Option<String>,
    delta: crate::headless::HeadlessIndexDelta,
    full_audit: bool,
    hydrate_runtime: bool,
) -> Result<usize, FilesystemError> {
    apply_commit_delta_inner(
        store,
        source,
        indexed_commit,
        delta,
        full_audit,
        hydrate_runtime,
        None::<std::future::Ready<Result<crate::headless::HeadlessIndexDelta, FilesystemError>>>,
    )
    .await
}

async fn apply_commit_delta_inner<F>(
    store: &VaultStore,
    source: &FilesystemSource,
    indexed_commit: Option<String>,
    delta: crate::headless::HeadlessIndexDelta,
    full_audit: bool,
    hydrate_runtime: bool,
    recheck: Option<F>,
) -> Result<usize, FilesystemError>
where
    F: std::future::Future<Output = Result<crate::headless::HeadlessIndexDelta, FilesystemError>>,
{
    let _projection_guard = source.projection_lock.write().await;
    if delta.mode != "incremental" && delta.mode != "rebuild" {
        return Err(FilesystemError::InvalidDelta(format!(
            "unsupported projection mode {}",
            delta.mode
        )));
    }
    let policy = Arc::new(RootIgnorePolicy::read(source.root())?);
    attest_target_policy(&delta, &policy)?;
    store.drain_projection_writes().await;
    let Some(target_commit) = delta.head.clone() else {
        source.mark_dirty();
        return Err(FilesystemError::Headless(
            "headless client has no materialized local head".to_string(),
        ));
    };
    validate_commit_id(&target_commit)?;
    if delta.mode == "incremental" && delta.base != indexed_commit {
        return Err(FilesystemError::InvalidDelta(
            "incremental projection base does not match the durable cursor".to_string(),
        ));
    }
    let mut target_manifest = BTreeMap::new();
    for file in &delta.files {
        let path = normalize_relative_path(&file.path)?;
        if !is_supported_path(&path) || is_excluded_path(&path) || policy.ignores(&path, false)? {
            continue;
        }
        validate_commit_id(&file.oid)?;
        if target_manifest
            .insert(path.clone(), file.oid.clone())
            .is_some()
        {
            return Err(FilesystemError::InvalidDelta(format!(
                "duplicate target path {path}"
            )));
        }
    }

    // A local write can be fully queryable before the headless client commits it.
    // Wait for its commit instead of rewriting rows against an older manifest.
    let pending = {
        let watermark = source.watermark.read().expect("filesystem watermark lock");
        watermark
            .pending_local_files
            .iter()
            .filter(|(path, _)| {
                watermark.read_view_ready && !watermark.unpublished_local_files.contains(*path)
            })
            .map(|(path, file)| (path.clone(), file.clone()))
            .collect::<Vec<_>>()
    };
    for (path, attestation) in pending {
        if policy.ignores(&path, false)? {
            continue;
        }
        if let Some(expected) = attestation
            && target_manifest.get(&path) != Some(&expected.oid)
        {
            match source.read(&path).await {
                Ok(file) if file.revision == expected.revision && file.oid == expected.oid => {
                    return Ok(0);
                }
                Ok(_) | Err(FilesystemError::NotFound) => {}
                Err(error) => return Err(error),
            }
        }
    }

    let generation = source.begin_commit_projection(&target_commit).await?;
    let result = async {
        let runtime_hydration = hydrate_runtime || source.indexed_manifest().is_empty();
        let force_full = full_audit || runtime_hydration || delta.mode == "rebuild";
        let (changed, indexed_files) = if force_full {
            reconcile_full_snapshot(store, source, &target_manifest, runtime_hydration, &policy)
                .await?
        } else {
            reconcile_incremental_snapshot(store, source, &target_manifest, &delta.changes, &policy)
                .await?
        };
        store.drain_projection_writes().await;
        if store.uses_sql_backend() && !sql_projection_matches(store, &indexed_files).await? {
            return Err(FilesystemError::ProjectionChanged);
        }
        source.purge_persisted_raw_content().await?;
        attest_policy_unchanged(source, &policy)?;
        if let Some(recheck) = recheck {
            if recheck.await? != delta {
                return Err(FilesystemError::ProjectionChanged);
            }
        }
        attest_policy_unchanged(source, &policy)?;
        let quarantine_revisions = attested_revisions(&indexed_files);
        source
            .complete_commit_projection(
                &target_commit,
                generation,
                indexed_files,
                policy.blob_oid.clone(),
            )
            .await?;
        store
            .prune_projection_quarantine(&quarantine_revisions)
            .await;
        store.clear_verified_projection_pending().await;
        Ok(changed)
    }
    .await;
    if let Err(error) = &result {
        source
            .record_projection_failure(&target_commit, error)
            .await;
    }
    result
}

async fn reconcile_full_snapshot(
    store: &VaultStore,
    source: &FilesystemSource,
    target_manifest: &BTreeMap<String, String>,
    hydrate_runtime: bool,
    policy: &Arc<RootIgnorePolicy>,
) -> Result<(usize, BTreeMap<String, AttestedFile>), FilesystemError> {
    let expected_metadata = source.supported_metadata_for(policy.clone()).await?;
    if expected_metadata.keys().ne(target_manifest.keys()) {
        return Err(FilesystemError::CommitSnapshotMismatch);
    }
    let mut projected = store
        .projection_revisions()
        .await
        .map_err(|error| FilesystemError::Projection(error.to_string()))?;
    let hydrate_runtime = hydrate_runtime && !store.uses_sql_backend();
    let mut prepared = Vec::with_capacity(if hydrate_runtime {
        expected_metadata.len()
    } else {
        0
    });
    let mut indexed_files = BTreeMap::new();
    let mut changed = 0usize;
    for (path, identity) in &expected_metadata {
        let expected_oid = target_manifest
            .get(path)
            .expect("validated target path must have an oid");
        let file = source.read(path).await?;
        if file.identity != *identity {
            return Err(FilesystemError::ProjectionChanged);
        }
        verify_file_oid(&file, expected_oid)?;
        let revision = file.revision.clone();
        indexed_files.insert(
            path.clone(),
            AttestedFile {
                oid: expected_oid.clone(),
                revision: revision.clone(),
                bytes: file.identity.len,
            },
        );
        if (store.uses_sql_backend() || projected.get(path) != Some(&revision))
            && !store.is_projection_quarantined(path, &revision).await
        {
            match project_file(store, file.clone()).await? {
                FileProjection::Projected => {
                    projected.insert(path.clone(), revision);
                    changed += 1;
                }
                FileProjection::Quarantined => {}
            }
        }
        if hydrate_runtime {
            prepared.push(
                store
                    .prepare_runtime_filesystem_file(recovered_file(file))
                    .await,
            );
        }
    }
    if source.supported_metadata_for(policy.clone()).await? != expected_metadata {
        return Err(FilesystemError::ProjectionChanged);
    }
    let extras = projected
        .keys()
        .filter(|path| !indexed_files.contains_key(*path))
        .cloned()
        .collect::<Vec<_>>();
    for path in extras {
        store
            .delete_filesystem_file(&NoteId::new(path))
            .await
            .map_err(|error| FilesystemError::Projection(error.to_string()))?;
        changed += 1;
    }
    if hydrate_runtime {
        store.replace_runtime_filesystem_snapshot(prepared).await;
    }
    Ok((changed, indexed_files))
}

enum PlannedProjectionChange {
    Delete(String),
    Upsert {
        path: String,
        oid: String,
        identity: FileIdentity,
    },
}

async fn reconcile_incremental_snapshot(
    store: &VaultStore,
    source: &FilesystemSource,
    target_manifest: &BTreeMap<String, String>,
    changes: &[crate::headless::HeadlessIndexChange],
    policy: &RootIgnorePolicy,
) -> Result<(usize, BTreeMap<String, AttestedFile>), FilesystemError> {
    let mut indexed_files = source.indexed_manifest();
    for path in indexed_files.keys().cloned().collect::<Vec<_>>() {
        if policy.ignores(&path, false)? {
            indexed_files.remove(&path);
        }
    }
    let mut prospective_oids = indexed_files
        .iter()
        .map(|(path, file)| (path.clone(), file.oid.clone()))
        .collect::<BTreeMap<_, _>>();
    let mut planned = Vec::new();
    let mut seen = HashSet::new();

    // Validate the complete target size before reading or mutating runtime content.
    for change in changes {
        let path = normalize_relative_path(&change.path)?;
        if !is_supported_path(&path) || is_excluded_path(&path) || policy.ignores(&path, false)? {
            continue;
        }
        if !seen.insert(path.clone()) {
            return Err(FilesystemError::InvalidDelta(format!(
                "duplicate change path {path}"
            )));
        }
        match change.kind.as_str() {
            "delete" => {
                if target_manifest.contains_key(&path) || source.path_exists(&path).await? {
                    return Err(FilesystemError::CommitSnapshotMismatch);
                }
                prospective_oids.remove(&path);
                planned.push(PlannedProjectionChange::Delete(path));
            }
            "add" | "modify" => {
                let expected_oid = change.oid.as_deref().ok_or_else(|| {
                    FilesystemError::InvalidDelta(format!(
                        "{} is missing its target oid",
                        change.path
                    ))
                })?;
                validate_commit_id(expected_oid)?;
                if target_manifest.get(&path).map(String::as_str) != Some(expected_oid) {
                    return Err(FilesystemError::InvalidDelta(format!(
                        "{} does not match the target manifest",
                        change.path
                    )));
                }
                let identity = source.file_identity(&path).await?;
                source.ensure_runtime_size([identity.len])?;
                prospective_oids.insert(path.clone(), expected_oid.to_string());
                planned.push(PlannedProjectionChange::Upsert {
                    path,
                    oid: expected_oid.to_string(),
                    identity,
                });
            }
            other => {
                return Err(FilesystemError::InvalidDelta(format!(
                    "unsupported change kind {other}"
                )));
            }
        }
    }
    if prospective_oids != *target_manifest {
        return Err(FilesystemError::CommitSnapshotMismatch);
    }

    let mut projected = store
        .projection_revisions()
        .await
        .map_err(|error| FilesystemError::Projection(error.to_string()))?;
    let mut changed = 0usize;
    for change in planned {
        match change {
            PlannedProjectionChange::Delete(path) => {
                if source.path_exists(&path).await? {
                    return Err(FilesystemError::ProjectionChanged);
                }
                indexed_files.remove(&path);
                store.clear_projection_quarantine(&path).await;
                if projected.remove(&path).is_some() {
                    store
                        .delete_filesystem_file(&NoteId::new(path))
                        .await
                        .map_err(|error| FilesystemError::Projection(error.to_string()))?;
                    changed += 1;
                }
            }
            PlannedProjectionChange::Upsert {
                path,
                oid,
                identity,
            } => {
                let file = source.read(&path).await?;
                if file.identity != identity {
                    return Err(FilesystemError::ProjectionChanged);
                }
                verify_file_oid(&file, &oid)?;
                let revision = file.revision.clone();
                indexed_files.insert(
                    path.clone(),
                    AttestedFile {
                        oid,
                        revision: revision.clone(),
                        bytes: file.identity.len,
                    },
                );
                if projected.get(&path) != Some(&revision)
                    && !store.is_projection_quarantined(&path, &revision).await
                {
                    match project_file(store, file).await? {
                        FileProjection::Projected => {
                            projected.insert(path, revision);
                            changed += 1;
                        }
                        FileProjection::Quarantined => {}
                    }
                }
            }
        }
    }

    // A prior attempt may have updated the derived store without advancing the cursor.
    for (path, expected) in &indexed_files {
        if projected.get(path) == Some(&expected.revision) {
            continue;
        }
        if store
            .is_projection_quarantined(path, &expected.revision)
            .await
        {
            continue;
        }
        let file = source.read(path).await?;
        verify_file_oid(&file, &expected.oid)?;
        if file.revision != expected.revision {
            return Err(FilesystemError::CommitSnapshotMismatch);
        }
        match project_file(store, file).await? {
            FileProjection::Projected => {
                projected.insert(path.clone(), expected.revision.clone());
                changed += 1;
            }
            FileProjection::Quarantined => {}
        }
    }
    let extras = projected
        .keys()
        .filter(|path| !indexed_files.contains_key(*path))
        .cloned()
        .collect::<Vec<_>>();
    for path in extras {
        store
            .delete_filesystem_file(&NoteId::new(path.clone()))
            .await
            .map_err(|error| FilesystemError::Projection(error.to_string()))?;
        projected.remove(&path);
        changed += 1;
    }
    Ok((changed, indexed_files))
}

enum FileProjection {
    Projected,
    Quarantined,
}

async fn project_file(
    store: &VaultStore,
    file: FilesystemFile,
) -> Result<FileProjection, FilesystemError> {
    let lease = file.lease.clone();
    let (mut write, revision) = store
        .prepare_runtime_filesystem_file(recovered_file(file))
        .await;
    write.body_lease = lease;
    let outcome = store
        .project_source_committed_vault_write(write, &revision)
        .await
        .map_err(|error| FilesystemError::Projection(error.to_string()))?;
    match outcome {
        LocalProjectionOutcome::Applied => Ok(FileProjection::Projected),
        LocalProjectionOutcome::Rejected { .. } => Ok(FileProjection::Quarantined),
        LocalProjectionOutcome::Pending { .. } => Err(FilesystemError::ProjectionPending),
    }
}

fn recovered_file(file: FilesystemFile) -> RecoveredVaultFileState {
    RecoveredVaultFileState {
        path: file.path.clone(),
        content: file.content,
        file_type: NewNoteFileType::from_path(&file.path).unwrap_or_default(),
        couchdb_rev: file.revision,
        created_at: file.created_at,
        updated_at: file.updated_at,
    }
}

fn attested_revisions(files: &BTreeMap<String, AttestedFile>) -> BTreeMap<String, String> {
    files
        .iter()
        .map(|(path, file)| (path.clone(), file.revision.clone()))
        .collect()
}

async fn sql_projection_matches(
    store: &VaultStore,
    indexed_files: &BTreeMap<String, AttestedFile>,
) -> Result<bool, FilesystemError> {
    let projected = store
        .sql_revisions()
        .await
        .map_err(|error| FilesystemError::Projection(error.to_string()))?;
    let quarantined = store.projection_quarantine_revisions().await;
    for (path, file) in indexed_files {
        if quarantined.get(path) == Some(&file.revision) {
            continue;
        }
        if projected.get(path) != Some(&file.revision) {
            return Ok(false);
        }
    }
    for (path, revision) in &projected {
        if revision.is_empty() {
            continue;
        }
        let expected = indexed_files
            .get(path)
            .is_some_and(|file| &file.revision == revision);
        if !expected {
            return Ok(false);
        }
    }
    Ok(true)
}

fn verify_file_oid(file: &FilesystemFile, expected: &str) -> Result<(), FilesystemError> {
    if file.oid == expected {
        Ok(())
    } else {
        Err(FilesystemError::CommitContentMismatch {
            path: file.path.clone(),
            expected: expected.to_string(),
            actual: file.oid.clone(),
        })
    }
}

pub async fn synchronize_snapshot(
    store: &VaultStore,
    source: &FilesystemSource,
) -> Result<usize, FilesystemError> {
    let _projection_guard = source.projection_lock.write().await;
    store.drain_projection_writes().await;
    source.mark_dirty();
    // Keep only the body currently being projected. Metadata/OID inventory is
    // retained, but raw file contents are released before the next read.
    let policy = Arc::new(RootIgnorePolicy::read(source.root())?);
    let metadata = source.supported_metadata_for(policy.clone()).await?;
    let indexed = store
        .projection_revisions()
        .await
        .map_err(|error| FilesystemError::Projection(error.to_string()))?;
    let mut changed = 0usize;
    let mut revisions = BTreeMap::new();

    for (path, identity) in &metadata {
        let file = source.read(path).await?;
        if file.identity != *identity {
            return Err(FilesystemError::ProjectionChanged);
        }
        revisions.insert(
            path.clone(),
            AttestedFile {
                oid: file.oid.clone(),
                revision: file.revision.clone(),
                bytes: identity.len,
            },
        );
        if indexed.get(path) == Some(&file.revision) {
            continue;
        }
        if store.is_projection_quarantined(path, &file.revision).await {
            continue;
        }
        match project_file(store, file).await? {
            FileProjection::Projected => changed += 1,
            FileProjection::Quarantined => {}
        }
    }

    if source.supported_metadata_for(policy.clone()).await? != metadata
        || RootIgnorePolicy::read(source.root())?.blob_oid != policy.blob_oid
    {
        return Err(FilesystemError::ProjectionChanged);
    }
    let paths = metadata.keys().collect::<HashSet<_>>();
    for path in indexed.keys().filter(|path| !paths.contains(path)) {
        store
            .delete_filesystem_file(&NoteId::new(path.clone()))
            .await
            .map_err(|error| FilesystemError::Projection(error.to_string()))?;
        changed += 1;
    }

    store.drain_projection_writes().await;
    if store.uses_sql_backend() && !sql_projection_matches(store, &revisions).await? {
        return Err(FilesystemError::ProjectionChanged);
    }
    if RootIgnorePolicy::read(source.root())?.blob_oid != policy.blob_oid {
        return Err(FilesystemError::ProjectionChanged);
    }
    let mut hasher = Sha256::new();
    for (path, file) in &revisions {
        hasher.update(path.as_bytes());
        hasher.update(b"\0");
        hasher.update(file.revision.as_bytes());
        hasher.update(b"\n");
    }
    let observed = format!("sha256:{}", hex::encode(hasher.finalize()));
    {
        let mut watermark = source.watermark.write().expect("filesystem watermark lock");
        watermark.observed = observed;
        watermark.observed_generation = watermark.generation;
    }
    let quarantine_revisions = attested_revisions(&revisions);
    source.mark_indexed_revisions(revisions, policy.blob_oid.clone());
    store
        .prune_projection_quarantine(&quarantine_revisions)
        .await;
    store.clear_verified_projection_pending().await;
    Ok(changed)
}

pub fn spawn_filesystem_worker(
    store: VaultStore,
    source: Arc<FilesystemSource>,
    headless: Option<HeadlessClient>,
    interval: Duration,
    audit_interval: Duration,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut last_full_audit = Instant::now();
        let mut projection_failures = 0_u32;
        let mut next_projection_attempt = Instant::now();
        loop {
            if let Some(headless) = headless.as_ref() {
                let full_audit = last_full_audit.elapsed() >= audit_interval;
                if projection_required(&source, full_audit)
                    && Instant::now() >= next_projection_attempt
                {
                    match headless.lock_filesystem().await {
                        Ok(mut guard) => {
                            let result = synchronize_commit_projection(
                                &store, &source, &mut guard, headless, full_audit, false,
                            )
                            .await;
                            if result.is_ok() {
                                projection_failures = 0;
                                next_projection_attempt = Instant::now();
                                if full_audit {
                                    last_full_audit = Instant::now();
                                }
                            } else {
                                projection_failures = projection_failures.saturating_add(1);
                                next_projection_attempt = Instant::now()
                                    + projection_retry_delay(interval, projection_failures);
                            }
                            log_projection_result(result);
                        }
                        Err(error) => {
                            warn!(error = %error, "filesystem projection deferred; headless client unavailable")
                        }
                    }
                }
            } else {
                log_projection_result(synchronize_snapshot(&store, &source).await);
            }
            sleep(interval).await;
        }
    })
}

fn projection_required(source: &FilesystemSource, full_audit: bool) -> bool {
    full_audit || !source.is_index_current()
}

fn projection_retry_delay(interval: Duration, failures: u32) -> Duration {
    let exponent = failures.saturating_sub(1).min(8);
    Duration::from_secs(
        interval
            .as_secs()
            .max(1)
            .saturating_mul(2_u64.saturating_pow(exponent))
            .min(300),
    )
}

fn log_projection_result(result: Result<usize, FilesystemError>) {
    match result {
        Ok(changed) if changed > 0 => info!(changed, "filesystem projection updated"),
        Ok(_) => {}
        Err(error) => {
            warn!(error = %error, "filesystem projection failed; retaining previous index")
        }
    }
}

fn list_root_metadata(
    root: &Path,
    policy: &RootIgnorePolicy,
) -> Result<BTreeMap<String, FileIdentity>, FilesystemError> {
    let mut files = BTreeMap::new();
    walk_metadata(root, root, policy, &mut files)?;
    Ok(files)
}

fn walk_metadata(
    root: &Path,
    directory: &Path,
    policy: &RootIgnorePolicy,
    files: &mut BTreeMap<String, FileIdentity>,
) -> Result<(), FilesystemError> {
    let mut entries = fs::read_dir(directory)?.collect::<Result<Vec<_>, _>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        let relative = path_to_slashes(
            path.strip_prefix(root)
                .map_err(|_| FilesystemError::PathEscape)?,
        )?;
        if is_excluded_path(&relative) || policy.ignores(&relative, file_type.is_dir())? {
            continue;
        }
        if file_type.is_dir() {
            walk_metadata(root, &path, policy, files)?;
        } else if file_type.is_file() && is_supported_path(&relative) {
            let metadata = entry.metadata()?;
            files.insert(
                relative,
                FileIdentity {
                    len: metadata.len(),
                    modified: metadata.modified().ok(),
                },
            );
        }
    }
    Ok(())
}

fn collect_dirs_under(
    root: &Path,
    prefix: &str,
    policy: &RootIgnorePolicy,
    directories: &mut Vec<String>,
) -> Result<(), FilesystemError> {
    let mut entries = fs::read_dir(root.join(prefix))?.collect::<Result<Vec<_>, _>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        let relative = path_to_slashes(
            path.strip_prefix(root)
                .map_err(|_| FilesystemError::PathEscape)?,
        )?;
        if is_excluded_path(&relative) || policy.ignores(&relative, file_type.is_dir())? {
            continue;
        }
        if file_type.is_dir() {
            directories.push(relative.clone());
            collect_dirs_under(root, &relative, policy, directories)?;
        }
    }
    Ok(())
}

fn collect_paths_under(
    root: &Path,
    prefix: &str,
    recursive: bool,
    policy: &RootIgnorePolicy,
    paths: &mut Vec<String>,
) -> Result<(), FilesystemError> {
    collect_paths_under_with(root, prefix, recursive, true, policy, paths)
}

fn collect_paths_under_with(
    root: &Path,
    prefix: &str,
    recursive: bool,
    supported_only: bool,
    policy: &RootIgnorePolicy,
    paths: &mut Vec<String>,
) -> Result<(), FilesystemError> {
    let mut entries = fs::read_dir(root.join(prefix))?.collect::<Result<Vec<_>, _>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        let relative = path_to_slashes(
            path.strip_prefix(root)
                .map_err(|_| FilesystemError::PathEscape)?,
        )?;
        if is_excluded_path(&relative) || policy.ignores(&relative, file_type.is_dir())? {
            continue;
        }
        if file_type.is_dir() {
            if recursive {
                collect_paths_under_with(
                    root,
                    &relative,
                    recursive,
                    supported_only,
                    policy,
                    paths,
                )?;
            }
        } else if file_type.is_file() && (!supported_only || is_supported_path(&relative)) {
            paths.push(relative);
        }
    }
    Ok(())
}

fn source_revision(path: &Path, max_bytes: u64) -> Result<String, FilesystemError> {
    Ok(content_revision(&bounded_source_bytes(path, max_bytes)?))
}

/// The current bytes of a vault file, refused above the per-file limit.
fn bounded_source_bytes(path: &Path, max_bytes: u64) -> Result<Vec<u8>, FilesystemError> {
    let metadata = fs::metadata(path).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            FilesystemError::NotFound
        } else {
            FilesystemError::Io(error)
        }
    })?;
    if metadata.len() > max_bytes {
        return Err(FilesystemError::ProjectionLimitExceeded { limit: max_bytes });
    }
    let mut current = Vec::new();
    fs::File::open(path)?
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut current)?;
    if current.len() as u64 > max_bytes {
        return Err(FilesystemError::ProjectionLimitExceeded { limit: max_bytes });
    }
    Ok(current)
}

fn stage_atomic_write(
    path: &Path,
    content: &[u8],
    #[cfg(test)] gate: Option<Arc<WriteStageGate>>,
) -> Result<tempfile::NamedTempFile, FilesystemError> {
    #[cfg(test)]
    let _finish = gate.as_ref().map(|gate| FinishWriteGate(gate.clone()));
    let mut parent = path.parent().ok_or(FilesystemError::PathEscape)?;
    while !parent.is_dir() {
        if parent.exists() {
            return Err(FilesystemError::PathEscape);
        }
        parent = parent.parent().ok_or(FilesystemError::PathEscape)?;
    }
    let mut temporary = tempfile::Builder::new()
        .prefix(".obts-bridge-tmp-")
        .suffix(".tmp")
        .tempfile_in(parent)?;
    temporary.write_all(content)?;
    temporary.as_file().sync_all()?;
    #[cfg(test)]
    if let Some(gate) = gate.as_ref() {
        gate.pause();
    }
    Ok(temporary)
}

fn commit_atomic_write(
    path: &Path,
    root: &Path,
    temporary: tempfile::NamedTempFile,
    create_new: bool,
    on_visible_change: impl FnOnce(),
) -> Result<(), FilesystemError> {
    let parent = path.parent().ok_or(FilesystemError::PathEscape)?;
    let mut created = NewDirectories::default();
    if create_new {
        let mut missing = Vec::new();
        let mut ancestor = parent;
        while !ancestor.is_dir() {
            if ancestor.exists() {
                return Err(FilesystemError::PathEscape);
            }
            missing.push(ancestor.to_owned());
            ancestor = ancestor.parent().ok_or(FilesystemError::PathEscape)?;
        }
        if !ancestor.canonicalize()?.starts_with(root) {
            return Err(FilesystemError::PathEscape);
        }
        for directory in missing.into_iter().rev() {
            fs::create_dir(&directory)?;
            created.paths.push(directory);
        }
        if path.exists() {
            return Err(FilesystemError::AlreadyExists);
        }
    }
    if create_new {
        if let Err(error) = fs::hard_link(temporary.path(), path) {
            return if error.kind() == io::ErrorKind::AlreadyExists {
                Err(FilesystemError::AlreadyExists)
            } else {
                Err(FilesystemError::Io(error))
            };
        }
        on_visible_change();
        created.committed = true;
        temporary.close()?;
    } else {
        temporary
            .persist(path)
            .map_err(|error| FilesystemError::Io(error.error))?;
        on_visible_change();
    }
    let mut directory = parent;
    loop {
        OpenOptions::new().read(true).open(directory)?.sync_all()?;
        if !create_new || directory == root {
            break;
        }
        directory = directory.parent().ok_or(FilesystemError::PathEscape)?;
    }
    Ok(())
}

#[derive(Default)]
struct NewDirectories {
    paths: Vec<PathBuf>,
    committed: bool,
}

impl Drop for NewDirectories {
    fn drop(&mut self) {
        if !self.committed {
            for path in self.paths.iter().rev() {
                let _ = fs::remove_dir(path);
            }
        }
    }
}

fn content_revision(content: &[u8]) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(content)))
}

fn git_blob_oid(content: &[u8]) -> String {
    let mut hasher = Sha1::new();
    hasher.update(format!("blob {}\0", content.len()).as_bytes());
    hasher.update(content);
    hex::encode(hasher.finalize())
}

fn snapshot_revision(files: &BTreeMap<String, FilesystemFile>) -> String {
    let mut hasher = Sha256::new();
    for file in files.values() {
        hasher.update(file.path.as_bytes());
        hasher.update(b"\0");
        hasher.update(file.revision.as_bytes());
        hasher.update(b"\n");
    }
    format!("sha256:{}", hex::encode(hasher.finalize()))
}

fn attest_policy_unchanged(
    source: &FilesystemSource,
    policy: &RootIgnorePolicy,
) -> Result<(), FilesystemError> {
    if RootIgnorePolicy::read(source.root())?.blob_oid != policy.blob_oid {
        return Err(FilesystemError::ProjectionChanged);
    }
    Ok(())
}

fn attest_target_policy(
    delta: &crate::headless::HeadlessIndexDelta,
    policy: &RootIgnorePolicy,
) -> Result<(), FilesystemError> {
    let root_files = delta
        .files
        .iter()
        .filter(|file| file.path == ".gitignore")
        .collect::<Vec<_>>();
    if root_files.len() > 1
        || root_files.first().map(|file| file.oid.as_str()) != policy.blob_oid.as_deref()
    {
        return Err(FilesystemError::CommitSnapshotMismatch);
    }
    Ok(())
}

fn validate_commit_id(commit: &str) -> Result<(), FilesystemError> {
    if commit.len() == 40 && commit.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err(FilesystemError::InvalidDelta(
            "headless projection returned an invalid commit ID".to_string(),
        ))
    }
}

fn normalize_relative_path(path: &str) -> Result<String, FilesystemError> {
    let path = Path::new(path);
    if path.is_absolute() {
        return Err(FilesystemError::PathEscape);
    }
    let mut parts = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(part) => {
                parts.push(part.to_str().ok_or(FilesystemError::NonUtf8Path)?)
            }
            _ => return Err(FilesystemError::PathEscape),
        }
    }
    if parts.is_empty() {
        return Err(FilesystemError::PathEscape);
    }
    Ok(parts.join("/"))
}

fn path_to_slashes(path: &Path) -> Result<String, FilesystemError> {
    let mut parts = Vec::new();
    for component in path.components() {
        if let Component::Normal(part) = component {
            parts.push(part.to_str().ok_or(FilesystemError::NonUtf8Path)?);
        }
    }
    Ok(parts.join("/"))
}

/// Whether `path` is a path the bridge refuses to read or write at all, whatever
/// the context's rights are.
pub(crate) fn is_hard_excluded_path(path: &str) -> bool {
    is_excluded_path(path)
}

/// Projection attestation for a write: only a managed text kind is projected, so
/// only its write is attested.
fn projectable_attestation(path: &str, content: &[u8]) -> Option<AttestedFile> {
    is_supported_path(path).then(|| AttestedFile {
        oid: git_blob_oid(content),
        revision: content_revision(content),
        bytes: content.len() as u64,
    })
}

fn is_supported_path(path: &str) -> bool {
    // The same case-insensitive extension matching that decides the file type,
    // so an upper-case `.MD` is the Markdown file it is parsed and reported as.
    NewNoteFileType::from_path(path).is_some()
}

fn is_asset_path(path: &str) -> bool {
    crate::images::is_image_path(path)
}

fn walk_asset_paths(
    root: &Path,
    directory: &Path,
    policy: &RootIgnorePolicy,
    paths: &mut Vec<String>,
) -> Result<(), FilesystemError> {
    let mut entries = fs::read_dir(directory)?.collect::<Result<Vec<_>, _>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        let relative = path_to_slashes(
            path.strip_prefix(root)
                .map_err(|_| FilesystemError::PathEscape)?,
        )?;
        if is_excluded_path(&relative) || policy.ignores(&relative, file_type.is_dir())? {
            continue;
        }
        if file_type.is_dir() {
            walk_asset_paths(root, &path, policy, paths)?;
        } else if file_type.is_file() && is_asset_path(&relative) {
            paths.push(relative);
        }
    }
    Ok(())
}

pub(crate) fn is_excluded_path(path: &str) -> bool {
    path == ".obts"
        || path.starts_with(".obts/")
        || path.split('/').any(|segment| segment == ".git")
        || path == ".obsidian/cache"
        || path.starts_with(".obsidian/cache/")
        || path == ".obsidian/workspace.json"
        || path == ".obsidian/workspace-mobile.json"
        || path == ".obsidian/plugins/obts"
        || path.starts_with(".obsidian/plugins/obts/")
}

fn system_time(value: Option<SystemTime>) -> Option<DateTime<Utc>> {
    value.map(DateTime::<Utc>::from)
}

#[derive(Debug, Error)]
pub enum FilesystemError {
    #[error("filesystem I/O failed: {0}")]
    Io(#[from] io::Error),
    #[error("filesystem worker failed: {0}")]
    Task(String),
    #[error("vault path escapes the configured root")]
    PathEscape,
    #[error("vault path contains non-UTF-8 components")]
    NonUtf8Path,
    #[error("symlinks are not valid bridge write targets")]
    Symlink,
    #[error("unsupported vault path: {0}")]
    UnsupportedPath(String),
    #[error(transparent)]
    RootIgnore(#[from] RootIgnoreError),
    #[error("vault file already exists")]
    AlreadyExists,
    #[error("vault file does not exist")]
    NotFound,
    #[error("vault file changed (expected {expected}, found {actual})")]
    Changed { expected: String, actual: String },
    #[error("vault directory does not exist")]
    DirectoryNotFound,
    #[error("vault directory is not empty")]
    DirectoryNotEmpty,
    #[error("vault file is not UTF-8 text: {0}")]
    InvalidUtf8(String),
    #[error("failed to project filesystem state: {0}")]
    Projection(String),
    #[error("headless projection failed: {0}")]
    Headless(String),
    #[error("invalid headless projection delta: {0}")]
    InvalidDelta(String),
    #[error("projection changed while indexing")]
    ProjectionChanged,
    #[error("supported vault text exceeds the configured runtime limit of {limit} bytes")]
    ProjectionLimitExceeded { limit: u64 },
    #[error("image attachment exceeds the configured limit of {limit} bytes")]
    AssetLimitExceeded { limit: u64 },
    #[error("projection persistence is pending")]
    ProjectionPending,
    #[error("visible vault snapshot does not match the projected commit")]
    CommitSnapshotMismatch,
    #[error(
        "visible file {path} does not match commit content (expected {expected}, found {actual})"
    )]
    CommitContentMismatch {
        path: String,
        expected: String,
        actual: String,
    },
}

impl FilesystemError {
    fn code(&self) -> &'static str {
        match self {
            Self::Headless(_) => "headless_error",
            Self::InvalidDelta(_) => "invalid_delta",
            Self::ProjectionChanged => "projection_changed",
            Self::ProjectionLimitExceeded { .. } => "projection_limit_exceeded",
            Self::AssetLimitExceeded { .. } => "asset_limit_exceeded",
            Self::ProjectionPending => "projection_pending",
            Self::CommitSnapshotMismatch => "commit_snapshot_mismatch",
            Self::CommitContentMismatch { .. } => "commit_content_mismatch",
            Self::Projection(_) => "projection_error",
            Self::RootIgnore(_) => "policy_error",
            Self::Io(_) | Self::Task(_) => "filesystem_error",
            Self::PathEscape
            | Self::NonUtf8Path
            | Self::Symlink
            | Self::UnsupportedPath(_)
            | Self::AlreadyExists
            | Self::NotFound
            | Self::DirectoryNotFound
            | Self::DirectoryNotEmpty
            | Self::Changed { .. }
            | Self::InvalidUtf8(_) => "filesystem_state_error",
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use tempfile::tempdir;

    use crate::headless::{HeadlessIndexChange, HeadlessIndexDelta, HeadlessIndexFile};
    use crate::root_ignore::RootIgnorePolicy;
    use crate::store::VaultStore;

    use super::{
        FilesystemError, FilesystemSource, apply_commit_delta, apply_commit_delta_inner,
        attest_policy_unchanged, git_blob_oid, hydrate_runtime_snapshot, project_file,
        projection_required, projection_retry_delay, resolve_projection_delta,
        resolve_projection_delta_for_source, synchronize_snapshot,
    };

    #[tokio::test]
    async fn read_only_helpers_describe_files_folders_and_subtrees() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        fs::create_dir_all(root.path().join("Notes/Inbox")).unwrap();
        source
            .create("Notes/Inbox/Note.md", "# Note\n")
            .await
            .unwrap();
        source.create("Notes/Board.canvas", "{}\n").await.unwrap();
        fs::create_dir_all(root.path().join("Projects/2026")).unwrap();
        fs::create_dir_all(root.path().join("Areas")).unwrap();
        fs::write(root.path().join("Areas/Document.pdf"), "binary").unwrap();

        assert!(source.path_exists("Notes/Inbox/Note.md").await.unwrap());
        assert!(!source.path_exists("Projects/2026").await.unwrap());
        assert!(!source.path_exists("Notes/Missing.md").await.unwrap());
        assert!(source.dir_exists("Projects/2026").await.unwrap());
        assert!(!source.dir_exists("Notes/Inbox/Note.md").await.unwrap());
        assert!(!source.dir_exists("Projects/Missing").await.unwrap());

        assert_eq!(
            source.list_under("Notes", true).await.unwrap(),
            vec![
                "Notes/Board.canvas".to_string(),
                "Notes/Inbox/Note.md".to_string()
            ]
        );
        assert_eq!(
            source.list_under("Notes", false).await.unwrap(),
            vec!["Notes/Board.canvas".to_string()]
        );
        assert!(
            source
                .list_under("Projects", true)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(matches!(
            source.list_under("Missing", true).await,
            Err(FilesystemError::NotFound)
        ));
    }

    #[tokio::test]
    async fn read_only_helpers_keep_escape_and_exclusion_rules() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        fs::create_dir_all(root.path().join(".obts")).unwrap();
        fs::write(root.path().join(".obts/queue.json"), "{}").unwrap();
        fs::write(root.path().join(".gitignore"), "Ignored/\n").unwrap();
        fs::create_dir_all(root.path().join("Ignored")).unwrap();
        fs::create_dir_all(root.path().join("Notes")).unwrap();
        fs::write(root.path().join("Notes/Note.md"), "# Note\n").unwrap();
        fs::write(root.path().join("Ignored/Note.md"), "# Note\n").unwrap();

        assert_eq!(
            source.list_under("Notes", true).await.unwrap(),
            vec!["Notes/Note.md".to_string()]
        );
        assert!(
            source.list_under("Ignored", true).await.unwrap().is_empty(),
            "root-ignored files are not listed"
        );
        assert!(matches!(
            source.dir_exists(".obts").await,
            Err(FilesystemError::UnsupportedPath(_))
        ));
        assert!(matches!(
            source.list_under(".obts", true).await,
            Err(FilesystemError::UnsupportedPath(_))
        ));
        assert!(matches!(
            source.dir_exists("../outside").await,
            Err(FilesystemError::PathEscape)
        ));
        assert!(matches!(
            source.list_under("../outside", true).await,
            Err(FilesystemError::PathEscape)
        ));
        assert!(matches!(
            source.ensure_supported_path(".obts/queue.json"),
            Err(FilesystemError::UnsupportedPath(_))
        ));
        assert!(matches!(
            source.ensure_supported_path("Areas/Document.pdf"),
            Err(FilesystemError::UnsupportedPath(_))
        ));
        assert_eq!(
            source.ensure_supported_path("Notes/Note.md").unwrap(),
            "Notes/Note.md"
        );
        // Extension matching is case-insensitive, the same way the file type of
        // a path is decided, so an upper-case spelling is the same file kind.
        assert_eq!(
            source.ensure_supported_path("Notes/Note.MD").unwrap(),
            "Notes/Note.MD"
        );
        assert_eq!(
            source.ensure_supported_path("Board.Canvas").unwrap(),
            "Board.Canvas"
        );
        assert!(matches!(
            source.ensure_supported_path("/absolute/Note.md"),
            Err(FilesystemError::PathEscape)
        ));
    }

    #[tokio::test]
    async fn rename_preserves_bytes_and_metadata() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        fs::create_dir_all(root.path().join("Notes/Inbox")).unwrap();
        source
            .create("Notes/Inbox/Note.md", "# Note\nbody\n")
            .await
            .unwrap();
        let before = source.read("Notes/Inbox/Note.md").await.unwrap();

        source
            .rename_file("Notes/Inbox/Note.md", "Notes/Inbox/Renamed.md")
            .await
            .unwrap();

        let after = source.read("Notes/Inbox/Renamed.md").await.unwrap();
        assert_eq!(after.content, before.content);
        assert_eq!(after.revision, before.revision);
        assert_eq!(after.oid, before.oid);
        assert!(matches!(
            source.read("Notes/Inbox/Note.md").await,
            Err(FilesystemError::NotFound)
        ));
    }

    #[tokio::test]
    async fn rename_refuses_existing_destination_and_missing_folder() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        fs::create_dir_all(root.path().join("Notes")).unwrap();
        source.create("Notes/A.md", "# A\n").await.unwrap();
        source.create("Notes/B.md", "# B\n").await.unwrap();

        assert!(matches!(
            source.rename_file("Notes/A.md", "Notes/B.md").await,
            Err(FilesystemError::AlreadyExists)
        ));
        assert!(matches!(
            source.rename_file("Notes/A.md", "Missing/A.md").await,
            Err(FilesystemError::DirectoryNotFound)
        ));
        assert!(matches!(
            source.rename_file("Notes/Missing.md", "Notes/C.md").await,
            Err(FilesystemError::NotFound)
        ));
        assert_eq!(source.read("Notes/A.md").await.unwrap().content, "# A\n");
    }

    #[tokio::test]
    async fn raw_primitives_write_and_read_any_extension_as_exact_bytes() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        fs::create_dir_all(root.path().join(".obsidian/plugins/wingman")).unwrap();

        let bytes = [0x00u8, 0xff, 0xfe, b'o', b'k', 0x7f];
        let revision = source
            .create_bytes(".obsidian/plugins/wingman/main.js", &bytes)
            .await
            .unwrap();
        assert_eq!(
            fs::read(root.path().join(".obsidian/plugins/wingman/main.js")).unwrap(),
            bytes
        );
        let read = source
            .read_raw(".obsidian/plugins/wingman/main.js")
            .await
            .unwrap();
        assert_eq!(read.bytes, bytes);
        assert_eq!(read.revision, revision);
        assert_eq!(read.size_bytes, bytes.len() as u64);

        // The same bytes are a replace, and the CAS seam still applies.
        assert!(matches!(
            source
                .update_bytes(
                    ".obsidian/plugins/wingman/main.js",
                    b"next",
                    Some("v1:sha256:stale")
                )
                .await,
            Err(FilesystemError::Changed { .. })
        ));
        source
            .update_bytes(
                ".obsidian/plugins/wingman/main.js",
                b"next",
                Some(&read.revision),
            )
            .await
            .unwrap();
        assert_eq!(
            fs::read(root.path().join(".obsidian/plugins/wingman/main.js")).unwrap(),
            b"next"
        );
        // A managed text read refuses bytes that are not UTF-8.
        assert!(matches!(
            source.read(".obsidian/plugins/wingman/main.js").await,
            Ok(file) if file.content == "next"
        ));
    }

    #[tokio::test]
    async fn raw_primitives_refuse_excluded_paths_and_escapes() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();

        for path in [
            ".obts/queue.json",
            ".git/config",
            ".obsidian/plugins/obts/main.js",
            ".obsidian/workspace.json",
            ".obsidian/cache/entry.json",
        ] {
            assert!(
                matches!(
                    source.create_bytes(path, b"x").await,
                    Err(FilesystemError::UnsupportedPath(_))
                ),
                "{path} must not be writable"
            );
            assert!(
                matches!(
                    source.read_raw(path).await,
                    Err(FilesystemError::UnsupportedPath(_) | FilesystemError::NotFound)
                ),
                "{path} must not be readable"
            );
        }
        assert!(matches!(
            source.create_bytes("../escape.js", b"x").await,
            Err(FilesystemError::PathEscape)
        ));
    }

    #[tokio::test]
    async fn create_dir_fails_on_an_existing_file_and_missing_parent() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        fs::create_dir_all(root.path().join("Notes")).unwrap();
        source.create("Notes/Note.md", "# Note\n").await.unwrap();

        assert!(matches!(
            source.create_dir("Notes/Note.md").await,
            Err(FilesystemError::AlreadyExists)
        ));
        assert!(matches!(
            source.create_dir("Notes/Deep/Nested").await,
            Err(FilesystemError::DirectoryNotFound)
        ));
        source.create_dir("Notes/Inbox").await.unwrap();
        assert!(root.path().join("Notes/Inbox").is_dir());
    }

    #[tokio::test]
    async fn remove_empty_dir_refuses_a_folder_with_content() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        fs::create_dir_all(root.path().join("Notes/Inbox")).unwrap();
        source
            .create("Notes/Inbox/Note.md", "# Note\n")
            .await
            .unwrap();
        source.create_dir("Notes/Empty").await.unwrap();

        assert!(matches!(
            source.remove_empty_dir("Notes/Inbox").await,
            Err(FilesystemError::DirectoryNotEmpty)
        ));
        assert!(matches!(
            source.remove_empty_dir("Notes/Missing").await,
            Err(FilesystemError::DirectoryNotFound)
        ));
        source.remove_empty_dir("Notes/Empty").await.unwrap();
        assert!(!root.path().join("Notes/Empty").exists());
    }

    #[tokio::test]
    async fn mutating_primitives_refuse_escapes_exclusions_and_symlinks() {
        let root = tempdir().unwrap();
        let outside = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        fs::create_dir_all(root.path().join("Notes")).unwrap();
        source.create("Notes/Note.md", "# Note\n").await.unwrap();
        fs::create_dir_all(root.path().join(".obts")).unwrap();
        fs::write(outside.path().join("Outside.md"), "# Outside\n").unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("Outside.md"),
            root.path().join("Notes/Link.md"),
        )
        .unwrap();
        std::os::unix::fs::symlink(outside.path(), root.path().join("Notes/LinkDir")).unwrap();

        for result in [
            source.create_dir("../Escape").await,
            source.create_dir(".obts/State").await,
            source.remove_empty_dir("../Escape").await,
            source.remove_file("../Escape.md").await,
            source.rename_file("Notes/Note.md", "../Escape.md").await,
        ] {
            assert!(
                matches!(
                    result,
                    Err(FilesystemError::PathEscape | FilesystemError::UnsupportedPath(_))
                ),
                "{result:?}"
            );
        }
        assert!(matches!(
            source.remove_file("Notes/Link.md").await,
            Err(FilesystemError::Symlink)
        ));
        assert!(matches!(
            source.rename_file("Notes/Link.md", "Notes/Copy.md").await,
            Err(FilesystemError::Symlink | FilesystemError::NotFound)
        ));
        assert!(matches!(
            source.remove_empty_dir("Notes/LinkDir").await,
            Err(FilesystemError::Symlink)
        ));
        assert_eq!(
            fs::read_to_string(outside.path().join("Outside.md")).unwrap(),
            "# Outside\n"
        );
    }

    #[tokio::test]
    async fn mutating_primitives_leave_the_projection_stale() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        fs::create_dir_all(root.path().join("Notes")).unwrap();
        source.create("Notes/Note.md", "# Note\n").await.unwrap();
        source.mark_dirty();
        source.finish_local_projection("Notes/Note.md", true);

        source
            .rename_file("Notes/Note.md", "Notes/Renamed.md")
            .await
            .unwrap();

        // A renamed path is unpublished on both ends: the source is gone and the
        // destination has never been projected.
        assert!(!source.is_index_current());
        assert!(matches!(
            source.read_attested("Notes/Note.md", "sha256:unused").await,
            Err(FilesystemError::NotFound)
        ));
    }

    #[tokio::test]
    async fn ignored_and_invalid_policies_never_block_local_writes() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        let revision = source.create("existing.md", "original").await.unwrap();
        fs::write(root.path().join(".gitignore"), "*.md\n").unwrap();
        source.create("fresh.md", "new").await.unwrap();
        source
            .update("existing.md", "changed", Some(&revision))
            .await
            .unwrap();
        assert_eq!(
            fs::read_to_string(root.path().join("fresh.md")).unwrap(),
            "new"
        );
        fs::write(root.path().join(".gitignore"), [0xff]).unwrap();
        assert!(matches!(
            source.update("existing.md", "stale", Some(&revision)).await,
            Err(FilesystemError::Changed { .. })
        ));
        source.create("another.md", "local").await.unwrap();
        assert_eq!(
            fs::read_to_string(root.path().join("existing.md")).unwrap(),
            "changed"
        );
        assert_eq!(
            fs::read_to_string(root.path().join("another.md")).unwrap(),
            "local"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cancelled_write_cannot_replace_a_later_local_write() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        let original = source.create("Note.md", "original").await.unwrap();
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
        let gate = std::sync::Arc::new(super::WriteStageGate {
            entered: tokio::sync::Notify::new(),
            finished: tokio::sync::Notify::new(),
            release: (std::sync::Mutex::new(false), std::sync::Condvar::new()),
        });
        *source.write_stage_gate.lock().unwrap() = Some(gate.clone());
        let first_source = source.clone();
        let first_revision = original.clone();
        let first = tokio::spawn(async move {
            first_source
                .update("Note.md", "first", Some(&first_revision))
                .await
        });
        gate.entered.notified().await;
        let staged = fs::read_dir(root.path())
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .find(|name| name.contains(".obts-bridge-tmp-"))
            .expect("staged write must be present while blocked");
        assert!(staged.ends_with(".tmp"));
        assert!(
            !source
                .supported_metadata()
                .await
                .unwrap()
                .contains_key(&staged)
        );
        first.abort();
        assert!(first.await.unwrap_err().is_cancelled());
        source
            .update("Note.md", "second", Some(&original))
            .await
            .unwrap();
        gate.release();
        gate.finished.notified().await;
        assert_eq!(
            fs::read_to_string(root.path().join("Note.md")).unwrap(),
            "second"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn concurrent_bridge_updates_serialize_source_revision() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        let original = source.create("Note.md", "original").await.unwrap();
        let gate = std::sync::Arc::new(super::WriteStageGate {
            entered: tokio::sync::Notify::new(),
            finished: tokio::sync::Notify::new(),
            release: (std::sync::Mutex::new(false), std::sync::Condvar::new()),
        });
        *source.write_stage_gate.lock().unwrap() = Some(gate.clone());
        let _release_on_failure = super::ReleaseWriteGateOnDrop(gate.clone());
        let first_source = source.clone();
        let first_revision = original.clone();
        let first = tokio::spawn(async move {
            first_source
                .update("Note.md", "first", Some(&first_revision))
                .await
        });
        gate.entered.notified().await;
        let second_source = source.clone();
        let second = tokio::spawn(async move {
            second_source
                .update("Note.md", "second", Some(&original))
                .await
        });
        gate.release();
        first.await.unwrap().unwrap();
        assert!(matches!(
            second.await.unwrap(),
            Err(FilesystemError::Changed { .. })
        ));
        assert_eq!(
            fs::read_to_string(root.path().join("Note.md")).unwrap(),
            "first"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cancelled_staged_create_does_not_publish_a_file() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        let gate = std::sync::Arc::new(super::WriteStageGate {
            entered: tokio::sync::Notify::new(),
            finished: tokio::sync::Notify::new(),
            release: (std::sync::Mutex::new(false), std::sync::Condvar::new()),
        });
        *source.write_stage_gate.lock().unwrap() = Some(gate.clone());
        let _release_on_failure = super::ReleaseWriteGateOnDrop(gate.clone());
        let first_source = source.clone();
        let first =
            tokio::spawn(async move { first_source.create("Private/Note.md", "aborted").await });
        gate.entered.notified().await;
        assert!(!root.path().join("Private").exists());
        first.abort();
        assert!(first.await.unwrap_err().is_cancelled());
        gate.release();
        gate.finished.notified().await;
        assert!(!root.path().join("Private").exists());
        source.create("Private/Note.md", "accepted").await.unwrap();
        assert_eq!(
            fs::read_to_string(root.path().join("Private/Note.md")).unwrap(),
            "accepted"
        );
    }

    #[tokio::test]
    async fn nested_git_directory_is_never_created_by_bridge() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        assert!(matches!(
            source.create("Notes/.git/note.md", "content").await,
            Err(FilesystemError::UnsupportedPath(_))
        ));
        assert!(!root.path().join("Notes").exists());
    }

    #[tokio::test]
    async fn long_valid_basename_does_not_overflow_staging_name() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        let name = format!("{}.md", "n".repeat(240));
        let revision = source.create(&name, "first").await.unwrap();
        source
            .update(&name, "second", Some(&revision))
            .await
            .unwrap();
        assert_eq!(
            fs::read_to_string(root.path().join(name)).unwrap(),
            "second"
        );
    }

    #[tokio::test]
    async fn crash_orphaned_stage_is_local_only_even_with_negated_ignore_rule() {
        let root = tempdir().unwrap();
        fs::write(root.path().join(".gitignore"), "!*.tmp\n").unwrap();
        let target = root.path().join("Note.md");
        let staged = super::stage_atomic_write(&target, b"unpublished", None).unwrap();
        let staged_path = staged.path().to_owned();
        let (file, _) = staged.keep().unwrap();
        drop(file);
        let source = FilesystemSource::new(root.path()).unwrap();
        let scan = source.supported_metadata().await.unwrap();
        assert!(!scan.contains_key(staged_path.file_name().unwrap().to_str().unwrap()));
        assert!(staged_path.exists());
        assert!(!target.exists());
    }

    #[tokio::test]
    async fn incremental_policy_removal_cleans_rows_without_deleting_visible_file() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        let store = VaultStore::new(10);
        fs::write(root.path().join("Keep.md"), "keep").unwrap();
        fs::write(root.path().join("Local.md"), "local").unwrap();
        let first_head = "1".repeat(40);
        apply_commit_delta(
            &store,
            &source,
            None,
            HeadlessIndexDelta {
                head: Some(first_head.clone()),
                base: None,
                mode: "rebuild".to_string(),
                files: vec![
                    HeadlessIndexFile {
                        path: "Keep.md".into(),
                        oid: git_blob_oid(b"keep"),
                    },
                    HeadlessIndexFile {
                        path: "Local.md".into(),
                        oid: git_blob_oid(b"local"),
                    },
                ],
                changes: vec![],
            },
            false,
            false,
        )
        .await
        .unwrap();
        let rules = b"Local.md\n";
        fs::write(root.path().join(".gitignore"), rules).unwrap();
        let second_head = "2".repeat(40);
        let delta = HeadlessIndexDelta {
            head: Some(second_head.clone()),
            base: Some(first_head.clone()),
            mode: "incremental".into(),
            files: vec![
                HeadlessIndexFile {
                    path: ".gitignore".into(),
                    oid: git_blob_oid(rules),
                },
                HeadlessIndexFile {
                    path: "Keep.md".into(),
                    oid: git_blob_oid(b"keep"),
                },
            ],
            changes: vec![
                HeadlessIndexChange {
                    path: ".gitignore".into(),
                    kind: "add".into(),
                    oid: Some(git_blob_oid(rules)),
                },
                HeadlessIndexChange {
                    path: "Local.md".into(),
                    kind: "delete".into(),
                    oid: None,
                },
            ],
        };
        let changed = apply_commit_delta(
            &store,
            &source,
            Some(first_head),
            delta.clone(),
            false,
            false,
        )
        .await
        .unwrap();
        assert_eq!(changed, 1);
        assert_eq!(source.indexed_commit(), Some(second_head.clone()));
        assert_eq!(
            store
                .indexed_vault_file_revisions()
                .await
                .keys()
                .cloned()
                .collect::<Vec<_>>(),
            vec!["Keep.md"]
        );
        assert_eq!(
            fs::read_to_string(root.path().join("Local.md")).unwrap(),
            "local"
        );
        // A stale row from an interrupted projection is removed even without another delta change.
        project_file(&store, source.read("Local.md").await.unwrap())
            .await
            .unwrap();
        let third_head = "3".repeat(40);
        let retry = HeadlessIndexDelta {
            head: Some(third_head.clone()),
            base: Some(second_head.clone()),
            mode: "incremental".into(),
            changes: vec![],
            ..delta
        };
        assert_eq!(
            apply_commit_delta(&store, &source, Some(second_head), retry, false, false)
                .await
                .unwrap(),
            1
        );
        assert_eq!(store.indexed_vault_file_revisions().await.len(), 1);
        assert!(root.path().join("Local.md").exists());
    }

    #[tokio::test]
    async fn diverged_cursor_rebuilds_without_audit_or_hydration_and_cleans_superseded_rows() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        let store = VaultStore::new(10);
        fs::write(root.path().join("old.md"), "old").unwrap();
        let old = "1".repeat(40);
        apply_commit_delta(
            &store,
            &source,
            None,
            HeadlessIndexDelta {
                head: Some(old.clone()),
                base: None,
                mode: "rebuild".into(),
                files: vec![HeadlessIndexFile {
                    path: "old.md".into(),
                    oid: git_blob_oid(b"old"),
                }],
                changes: vec![],
            },
            false,
            false,
        )
        .await
        .unwrap();
        fs::remove_file(root.path().join("old.md")).unwrap();
        fs::write(root.path().join("new.md"), "new").unwrap();
        let head = "2".repeat(40);
        let (delta, rebuilt) = resolve_projection_delta(
            HeadlessIndexDelta {
                head: Some(head.clone()),
                base: Some(old.clone()),
                mode: "diverged".into(),
                files: vec![],
                changes: vec![],
            },
            || async {
                assert_eq!(source.indexed_commit(), Some(old.clone()));
                Ok(HeadlessIndexDelta {
                    head: Some(head.clone()),
                    base: None,
                    mode: "rebuild".into(),
                    files: vec![HeadlessIndexFile {
                        path: "new.md".into(),
                        oid: git_blob_oid(b"new"),
                    }],
                    changes: vec![],
                })
            },
        )
        .await
        .unwrap();
        assert!(rebuilt);
        assert_eq!(source.indexed_commit(), Some(old.clone()));
        assert_eq!(
            apply_commit_delta(&store, &source, Some(old), delta, false, false)
                .await
                .unwrap(),
            2
        );
        assert_eq!(source.indexed_commit(), Some(head));
        assert_eq!(
            store
                .indexed_vault_file_revisions()
                .await
                .keys()
                .cloned()
                .collect::<Vec<_>>(),
            vec!["new.md"]
        );
    }

    #[tokio::test]
    async fn rebuild_recheck_rejects_changed_head_and_retains_cursor() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        let store = VaultStore::new(10);
        fs::write(root.path().join("note.md"), "original").unwrap();
        let old = "1".repeat(40);
        let files = vec![HeadlessIndexFile {
            path: "note.md".into(),
            oid: git_blob_oid(b"original"),
        }];
        apply_commit_delta(
            &store,
            &source,
            None,
            HeadlessIndexDelta {
                head: Some(old.clone()),
                base: None,
                mode: "rebuild".into(),
                files: files.clone(),
                changes: vec![],
            },
            false,
            false,
        )
        .await
        .unwrap();
        let head = "2".repeat(40);
        let rebuild = HeadlessIndexDelta {
            head: Some(head.clone()),
            base: None,
            mode: "rebuild".into(),
            files: files.clone(),
            changes: vec![],
        };
        let changed_head = HeadlessIndexDelta {
            head: Some("3".repeat(40)),
            ..rebuild.clone()
        };
        assert!(matches!(
            apply_commit_delta_inner(
                &store,
                &source,
                Some(old.clone()),
                rebuild,
                false,
                false,
                Some(async move { Ok(changed_head) }),
            )
            .await,
            Err(FilesystemError::ProjectionChanged)
        ));
        assert_eq!(source.indexed_commit(), Some(old.clone()));
        let recorded = source
            .last_persisted_projection_state
            .read()
            .unwrap()
            .clone()
            .unwrap();
        assert_eq!(recorded.indexed_commit, Some(old));
        assert_eq!(recorded.target_commit, Some(head));
        assert_eq!(recorded.failure_code.as_deref(), Some("projection_changed"));
    }

    #[tokio::test]
    async fn diverged_fetch_and_failed_rebuild_retain_previous_cursor() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        let store = VaultStore::new(10);
        fs::write(root.path().join("note.md"), "original").unwrap();
        let old = "1".repeat(40);
        apply_commit_delta(
            &store,
            &source,
            None,
            HeadlessIndexDelta {
                head: Some(old.clone()),
                base: None,
                mode: "rebuild".into(),
                files: vec![HeadlessIndexFile {
                    path: "note.md".into(),
                    oid: git_blob_oid(b"original"),
                }],
                changes: vec![],
            },
            false,
            false,
        )
        .await
        .unwrap();
        let divergent = HeadlessIndexDelta {
            head: Some("2".repeat(40)),
            base: Some(old.clone()),
            mode: "diverged".into(),
            files: vec![],
            changes: vec![],
        };
        assert!(matches!(
            resolve_projection_delta_for_source(&source, divergent.clone(), || async {
                Err(FilesystemError::Headless("unavailable".into()))
            })
            .await,
            Err(FilesystemError::Headless(_))
        ));
        assert_eq!(source.indexed_commit(), Some(old.clone()));
        let recorded = source
            .last_persisted_projection_state
            .read()
            .unwrap()
            .clone()
            .unwrap();
        assert_eq!(recorded.indexed_commit, Some(old.clone()));
        assert_eq!(recorded.target_commit, Some("2".repeat(40)));
        assert_eq!(recorded.failure_code.as_deref(), Some("headless_error"));
        assert!(matches!(
            resolve_projection_delta_for_source(&source, divergent.clone(), || async {
                Ok(HeadlessIndexDelta {
                    head: Some("3".repeat(40)),
                    mode: "incremental".into(),
                    ..divergent.clone()
                })
            })
            .await,
            Err(FilesystemError::InvalidDelta(_))
        ));
        let recorded = source
            .last_persisted_projection_state
            .read()
            .unwrap()
            .clone()
            .unwrap();
        assert_eq!(recorded.indexed_commit, Some(old.clone()));
        assert_eq!(recorded.target_commit, Some("2".repeat(40)));
        assert_eq!(recorded.failure_code.as_deref(), Some("invalid_delta"));
        let (bad_rebuild, _) = resolve_projection_delta(divergent, || async {
            Ok(HeadlessIndexDelta {
                head: Some("2".repeat(40)),
                base: None,
                mode: "rebuild".into(),
                files: vec![HeadlessIndexFile {
                    path: "note.md".into(),
                    oid: git_blob_oid(b"wrong"),
                }],
                changes: vec![],
            })
        })
        .await
        .unwrap();
        assert!(matches!(
            apply_commit_delta(&store, &source, Some(old.clone()), bad_rebuild, true, true).await,
            Err(FilesystemError::CommitContentMismatch { .. })
        ));
        assert_eq!(source.indexed_commit(), Some(old));
    }

    #[tokio::test]
    async fn unexpected_mode_is_rejected_before_policy_attestation() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        let store = VaultStore::new(10);
        fs::write(root.path().join(".gitignore"), "*.md\n").unwrap();
        for mode in ["unknown", "diverged"] {
            let result = apply_commit_delta(
                &store,
                &source,
                None,
                HeadlessIndexDelta {
                    head: Some("1".repeat(40)),
                    base: None,
                    mode: mode.into(),
                    files: vec![],
                    changes: vec![],
                },
                false,
                false,
            )
            .await;
            assert!(matches!(result, Err(FilesystemError::InvalidDelta(_))));
        }
    }

    #[tokio::test]
    async fn incremental_delta_does_not_fetch_rebuild() {
        let delta = HeadlessIndexDelta {
            head: Some("2".repeat(40)),
            base: Some("1".repeat(40)),
            mode: "incremental".into(),
            files: vec![],
            changes: vec![],
        };
        let (resolved, rebuilt) = resolve_projection_delta(delta.clone(), || async {
            panic!("incremental delta must not request a rebuild")
        })
        .await
        .unwrap();
        assert_eq!(resolved, delta);
        assert!(!rebuilt);
    }

    #[tokio::test]
    async fn rebuild_filters_ignored_directory_and_purges_old_rows() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        let store = VaultStore::new(10);
        fs::create_dir(root.path().join("Private")).unwrap();
        fs::write(root.path().join("Private/local.md"), "local").unwrap();
        fs::write(root.path().join("public.md"), "public").unwrap();
        fs::write(root.path().join(".gitignore"), "Private/\n").unwrap();
        project_file(&store, source.read("Private/local.md").await.unwrap())
            .await
            .unwrap();
        let rules = b"Private/\n";
        apply_commit_delta(
            &store,
            &source,
            None,
            HeadlessIndexDelta {
                head: Some("2".repeat(40)),
                base: None,
                mode: "rebuild".into(),
                files: vec![
                    HeadlessIndexFile {
                        path: ".gitignore".into(),
                        oid: git_blob_oid(rules),
                    },
                    HeadlessIndexFile {
                        path: "public.md".into(),
                        oid: git_blob_oid(b"public"),
                    },
                ],
                changes: vec![],
            },
            false,
            false,
        )
        .await
        .unwrap();
        assert_eq!(store.indexed_vault_file_revisions().await.len(), 1);
        assert_eq!(
            fs::read_to_string(root.path().join("Private/local.md")).unwrap(),
            "local"
        );
    }

    #[tokio::test]
    async fn projection_policy_swap_fails_attestation_and_invalidates_readiness() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        let store = VaultStore::new(10);
        fs::write(root.path().join("note.md"), "note").unwrap();
        let policy = RootIgnorePolicy::read(root.path()).unwrap();
        apply_commit_delta(
            &store,
            &source,
            None,
            HeadlessIndexDelta {
                head: Some("1".repeat(40)),
                base: None,
                mode: "rebuild".into(),
                files: vec![HeadlessIndexFile {
                    path: "note.md".into(),
                    oid: git_blob_oid(b"note"),
                }],
                changes: vec![],
            },
            false,
            false,
        )
        .await
        .unwrap();
        assert!(source.is_index_current());
        fs::write(root.path().join(".gitignore"), "note.md\n").unwrap();
        assert!(matches!(
            attest_policy_unchanged(&source, &policy),
            Err(FilesystemError::ProjectionChanged)
        ));
        assert!(!source.is_index_current());
        assert_eq!(source.indexed_commit(), Some("1".repeat(40)));
    }

    #[tokio::test]
    async fn policy_mismatch_keeps_old_cursor() {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        let store = VaultStore::new(10);
        fs::write(root.path().join(".gitignore"), "*.md\n").unwrap();
        let result = apply_commit_delta(
            &store,
            &source,
            None,
            HeadlessIndexDelta {
                head: Some("1".repeat(40)),
                base: None,
                mode: "rebuild".into(),
                files: vec![],
                changes: vec![],
            },
            false,
            false,
        )
        .await;
        assert!(matches!(
            result,
            Err(FilesystemError::CommitSnapshotMismatch)
        ));
        assert!(source.indexed_commit().is_none());
    }

    #[test]
    fn projection_failures_back_off_to_a_bounded_delay() {
        assert_eq!(
            projection_retry_delay(std::time::Duration::from_secs(2), 1).as_secs(),
            2
        );
        assert_eq!(
            projection_retry_delay(std::time::Duration::from_secs(2), 2).as_secs(),
            4
        );
        assert_eq!(
            projection_retry_delay(std::time::Duration::from_secs(2), 20).as_secs(),
            300
        );
    }

    #[tokio::test]
    async fn writes_and_reads_supported_vault_files_with_revision_checks() {
        let root = tempdir().expect("tempdir");
        let source = FilesystemSource::new(root.path()).expect("source");

        let first = source
            .create("Notes/test.md", "# First\n")
            .await
            .expect("create");
        let file = source.read("Notes/test.md").await.expect("read");
        assert_eq!(file.content, "# First\n");
        assert_eq!(file.revision, first);

        let second = source
            .update("Notes/test.md", "# Second\n", Some(&first))
            .await
            .expect("update");
        assert_ne!(first, second);
        assert!(matches!(
            source
                .update("Notes/test.md", "# Third\n", Some(&first))
                .await,
            Err(FilesystemError::Changed { .. })
        ));
        assert_eq!(
            source.read("Notes/test.md").await.expect("read").content,
            "# Second\n"
        );
    }

    #[tokio::test]
    async fn full_hydration_fails_closed_above_the_runtime_text_limit() {
        let root = tempdir().expect("tempdir");
        std::fs::write(root.path().join("note.md"), "12345").expect("note");
        let source = FilesystemSource::build(root.path(), None, 4, 1).expect("source");
        let store = VaultStore::new(10);

        assert!(matches!(
            source.scan().await,
            Err(FilesystemError::ProjectionLimitExceeded { limit: 4 })
        ));
        assert!(matches!(
            hydrate_runtime_snapshot(&store, &source).await,
            Err(FilesystemError::ProjectionLimitExceeded { limit: 4 })
        ));
        assert!(matches!(
            source.update("note.md", "1234", None).await,
            Err(FilesystemError::ProjectionLimitExceeded { limit: 4 })
        ));
    }

    #[tokio::test]
    async fn projects_multiple_supported_files_above_retired_aggregate_limit() {
        let root = tempdir().expect("tempdir");
        let source = FilesystemSource::new(root.path()).expect("source");
        let body = "x".repeat(33 * 1024 * 1024);
        source.create("first.md", &body).await.expect("first");
        source.create("second.md", &body).await.expect("second");
        let store = VaultStore::new(10);

        let projected = synchronize_snapshot(&store, &source)
            .await
            .expect("projection");
        assert_eq!(projected, 2);
        assert_eq!(store.indexed_vault_file_revisions().await.len(), 2);
    }

    #[tokio::test]
    async fn scan_ignores_hidden_obts_state_and_non_text_files() {
        let root = tempdir().expect("tempdir");
        std::fs::create_dir_all(root.path().join(".obts")).expect("obts dir");
        std::fs::write(root.path().join(".obts/state.json"), "secret").expect("state");
        std::fs::write(root.path().join("image.png"), b"png").expect("image");
        std::fs::write(root.path().join("data.json"), "{}").expect("json");
        std::fs::write(root.path().join("note.md"), "# Note\n").expect("note");
        std::fs::write(root.path().join("board.canvas"), "{}").expect("canvas");
        let source = FilesystemSource::new(root.path()).expect("source");

        let files = source.scan().await.expect("scan");
        assert_eq!(
            files.keys().cloned().collect::<Vec<_>>(),
            vec!["board.canvas", "note.md"]
        );
    }

    #[tokio::test]
    async fn dirty_generation_cannot_be_overwritten_by_an_older_scan() {
        let root = tempdir().expect("tempdir");
        std::fs::write(root.path().join("note.md"), "# Note\n").expect("note");
        let source = FilesystemSource::new(root.path()).expect("source");

        let stale_scan = source.scan().await.expect("scan");
        source.mark_dirty();
        source.mark_indexed(&stale_scan);
        assert!(!source.is_index_current());

        let current_scan = source.scan().await.expect("rescan");
        source.mark_indexed(&current_scan);
        assert!(source.is_index_current());
    }

    #[tokio::test]
    async fn applies_rebuild_and_incremental_commit_deltas() {
        let root = tempdir().expect("tempdir");
        let source = FilesystemSource::new(root.path()).expect("source");
        let store = VaultStore::new(10);
        let first_revision = source.create("First.md", "first\n").await.expect("first");
        let _removed_revision = source
            .create("Removed.base", "filters: []\n")
            .await
            .expect("removed");
        let first_commit = "1".repeat(40);
        let rebuilt = apply_commit_delta(
            &store,
            &source,
            None,
            HeadlessIndexDelta {
                head: Some(first_commit.clone()),
                base: None,
                mode: "rebuild".to_string(),
                files: vec![
                    HeadlessIndexFile {
                        path: "First.md".to_string(),
                        oid: git_blob_oid(b"first\n"),
                    },
                    HeadlessIndexFile {
                        path: "Removed.base".to_string(),
                        oid: git_blob_oid(b"filters: []\n"),
                    },
                ],
                changes: vec![
                    HeadlessIndexChange {
                        path: "First.md".to_string(),
                        kind: "add".to_string(),
                        oid: Some(git_blob_oid(b"first\n")),
                    },
                    HeadlessIndexChange {
                        path: "Removed.base".to_string(),
                        kind: "add".to_string(),
                        oid: Some(git_blob_oid(b"filters: []\n")),
                    },
                ],
            },
            false,
            false,
        )
        .await
        .expect("rebuild");
        assert_eq!(rebuilt, 2);
        assert_eq!(
            source.indexed_commit().as_deref(),
            Some(first_commit.as_str())
        );

        let second_revision = source
            .update("First.md", "second\n", Some(&first_revision))
            .await
            .expect("modify");
        fs::remove_file(root.path().join("Removed.base")).expect("remove");
        source.mark_dirty();
        let second_commit = "2".repeat(40);
        let updated = apply_commit_delta(
            &store,
            &source,
            Some(first_commit.clone()),
            HeadlessIndexDelta {
                head: Some(second_commit.clone()),
                base: Some(first_commit),
                mode: "incremental".to_string(),
                files: vec![HeadlessIndexFile {
                    path: "First.md".to_string(),
                    oid: git_blob_oid(b"second\n"),
                }],
                changes: vec![
                    HeadlessIndexChange {
                        path: "First.md".to_string(),
                        kind: "modify".to_string(),
                        oid: Some(git_blob_oid(b"second\n")),
                    },
                    HeadlessIndexChange {
                        path: "Removed.base".to_string(),
                        kind: "delete".to_string(),
                        oid: None,
                    },
                ],
            },
            false,
            false,
        )
        .await
        .expect("incremental");
        assert_eq!(updated, 2);
        assert_eq!(
            source.indexed_commit().as_deref(),
            Some(second_commit.as_str())
        );
        assert_eq!(
            store.indexed_vault_file_revisions().await,
            [("First.md".to_string(), second_revision)].into()
        );
        assert!(source.is_index_current());
    }

    #[tokio::test]
    async fn incremental_projection_checks_the_runtime_limit_before_mutation() {
        let root = tempdir().expect("tempdir");
        let source = FilesystemSource::build(root.path(), None, 8, 1).expect("source");
        let store = VaultStore::new(10);
        let first_revision = source.create("First.md", "first\n").await.expect("first");
        let first_commit = "1".repeat(40);
        apply_commit_delta(
            &store,
            &source,
            None,
            HeadlessIndexDelta {
                head: Some(first_commit.clone()),
                base: None,
                mode: "rebuild".to_string(),
                files: vec![HeadlessIndexFile {
                    path: "First.md".to_string(),
                    oid: git_blob_oid(b"first\n"),
                }],
                changes: vec![HeadlessIndexChange {
                    path: "First.md".to_string(),
                    kind: "add".to_string(),
                    oid: Some(git_blob_oid(b"first\n")),
                }],
            },
            false,
            false,
        )
        .await
        .expect("initial projection");

        std::fs::write(root.path().join("First.md"), "too large").expect("large change");
        source.mark_dirty();
        let result = apply_commit_delta(
            &store,
            &source,
            Some(first_commit.clone()),
            HeadlessIndexDelta {
                head: Some("2".repeat(40)),
                base: Some(first_commit.clone()),
                mode: "incremental".to_string(),
                files: vec![HeadlessIndexFile {
                    path: "First.md".to_string(),
                    oid: git_blob_oid(b"too large"),
                }],
                changes: vec![HeadlessIndexChange {
                    path: "First.md".to_string(),
                    kind: "modify".to_string(),
                    oid: Some(git_blob_oid(b"too large")),
                }],
            },
            false,
            false,
        )
        .await;

        assert!(matches!(
            result,
            Err(FilesystemError::ProjectionLimitExceeded { limit: 8 })
        ));
        assert_eq!(
            source.indexed_commit().as_deref(),
            Some(first_commit.as_str())
        );
        assert_eq!(
            store.indexed_vault_file_revisions().await,
            [("First.md".to_string(), first_revision)].into()
        );
    }

    #[tokio::test]
    async fn partial_projection_retry_repairs_a_later_tree_revert() {
        let root = tempdir().expect("tempdir");
        let source = FilesystemSource::new(root.path()).expect("source");
        let store = VaultStore::new(10);
        let first_revision = source.create("First.md", "first\n").await.expect("first");
        let first_commit = "1".repeat(40);
        apply_commit_delta(
            &store,
            &source,
            None,
            HeadlessIndexDelta {
                head: Some(first_commit.clone()),
                base: None,
                mode: "rebuild".to_string(),
                files: vec![HeadlessIndexFile {
                    path: "First.md".to_string(),
                    oid: git_blob_oid(b"first\n"),
                }],
                changes: vec![HeadlessIndexChange {
                    path: "First.md".to_string(),
                    kind: "add".to_string(),
                    oid: Some(git_blob_oid(b"first\n")),
                }],
            },
            false,
            false,
        )
        .await
        .expect("initial projection");

        source
            .update("First.md", "partial\n", Some(&first_revision))
            .await
            .expect("partial content");
        project_file(&store, source.read("First.md").await.expect("partial file"))
            .await
            .expect("simulate partial derived write");
        source
            .update("First.md", "first\n", None)
            .await
            .expect("revert visible file");

        let repaired = apply_commit_delta(
            &store,
            &source,
            Some(first_commit.clone()),
            HeadlessIndexDelta {
                head: Some("2".repeat(40)),
                base: Some(first_commit),
                mode: "incremental".to_string(),
                files: vec![HeadlessIndexFile {
                    path: "First.md".to_string(),
                    oid: git_blob_oid(b"first\n"),
                }],
                changes: vec![],
            },
            false,
            false,
        )
        .await
        .expect("repair projection");

        assert_eq!(repaired, 1);
        assert_eq!(
            store.indexed_vault_file_revisions().await,
            [("First.md".to_string(), first_revision)].into()
        );
        assert!(!projection_required(&source, false));
        assert!(projection_required(&source, true));
    }

    #[tokio::test]
    async fn does_not_advance_commit_cursor_when_visible_content_mismatches() {
        let root = tempdir().expect("tempdir");
        let source = FilesystemSource::new(root.path()).expect("source");
        let store = VaultStore::new(10);
        source.create("First.md", "local\n").await.expect("create");
        let result = apply_commit_delta(
            &store,
            &source,
            None,
            HeadlessIndexDelta {
                head: Some("3".repeat(40)),
                base: None,
                mode: "rebuild".to_string(),
                files: vec![HeadlessIndexFile {
                    path: "First.md".to_string(),
                    oid: "d".repeat(40),
                }],
                changes: vec![HeadlessIndexChange {
                    path: "First.md".to_string(),
                    kind: "add".to_string(),
                    oid: Some("d".repeat(40)),
                }],
            },
            false,
            false,
        )
        .await;
        assert!(matches!(
            result,
            Err(FilesystemError::CommitContentMismatch { .. })
        ));
        assert_eq!(source.indexed_commit(), None);
        assert!(!source.is_index_current());
    }

    #[tokio::test]
    async fn rejects_path_traversal_and_symlink_write_targets() {
        let root = tempdir().expect("tempdir");
        let outside = tempdir().expect("outside");
        let source = FilesystemSource::new(root.path()).expect("source");
        assert!(matches!(
            source.create("../outside.md", "x").await,
            Err(FilesystemError::PathEscape)
        ));

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.path().join("note.md"), root.path().join("link.md"))
                .expect("symlink");
            assert!(matches!(
                source.update("link.md", "x", None).await,
                Err(FilesystemError::Symlink)
            ));
        }
    }
}
