use std::collections::VecDeque;
#[cfg(target_os = "linux")]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
#[cfg(unix)]
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::PathBuf;
use std::process::{ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{Mutex, MutexGuard};
use tokio::task::JoinHandle;
use tokio::time::{Duration, sleep, timeout};
use tracing::{debug, info, warn};

use crate::config::ClientConfig;
use crate::filesystem::FilesystemSource;
use crate::store::HeadlessProcessStatus;

/// Largest protocol line in either direction: the bridge refuses longer child
/// output, and the headless client refuses a longer request line.
const MAX_HEADLESS_MESSAGE_BYTES: usize = 1024 * 1024;
/// Commands at least this slow are logged at info level with their progress
/// checkpoints; faster ones only at debug level.
const SLOW_HEADLESS_COMMAND: Duration = Duration::from_secs(5);
const MAX_TRACED_CHECKPOINTS: usize = 32;

/// Timing evidence for one supervised command: when it started and when each
/// distinct progress diagnostic point was first reached. Diagnostic points are
/// closed, redacted identifiers (see the progress event schema), so the trace
/// never carries paths or content.
#[derive(Debug)]
struct CommandTrace {
    started: Instant,
    checkpoints: Vec<(String, u128)>,
    last_point: Option<String>,
    omitted: usize,
}

impl CommandTrace {
    fn new() -> Self {
        Self {
            started: Instant::now(),
            checkpoints: Vec::new(),
            last_point: None,
            omitted: 0,
        }
    }

    fn elapsed_ms(&self) -> u128 {
        self.started.elapsed().as_millis()
    }

    fn record(&mut self, diagnostic_point: &str) {
        if self.last_point.as_deref() == Some(diagnostic_point) {
            return;
        }
        self.last_point = Some(diagnostic_point.to_owned());
        if self.checkpoints.len() >= MAX_TRACED_CHECKPOINTS {
            self.omitted = self.omitted.saturating_add(1);
            return;
        }
        let elapsed_ms = self.elapsed_ms();
        self.checkpoints
            .push((diagnostic_point.to_owned(), elapsed_ms));
    }

    fn summary(&self) -> String {
        let mut summary = self
            .checkpoints
            .iter()
            .map(|(point, elapsed_ms)| format!("{point}@{elapsed_ms}ms"))
            .collect::<Vec<_>>()
            .join(" ");
        if self.omitted > 0 {
            summary.push_str(&format!(" (+{} more)", self.omitted));
        }
        summary
    }
}

#[derive(Clone)]
pub struct HeadlessClient {
    inner: Arc<Mutex<HeadlessProcess>>,
    next_id: Arc<AtomicU64>,
    state: Arc<RwLock<Value>>,
    healthy: Arc<AtomicBool>,
    config: Arc<ClientConfig>,
    runtime: Arc<RwLock<HeadlessRuntimeState>>,
    #[cfg(test)]
    lock_waiters: Arc<std::sync::atomic::AtomicUsize>,
}

#[cfg(test)]
struct LockWaiter(Arc<std::sync::atomic::AtomicUsize>);
#[cfg(test)]
impl LockWaiter {
    fn enter(counter: Arc<std::sync::atomic::AtomicUsize>) -> Self {
        counter.fetch_add(1, Ordering::SeqCst);
        Self(counter)
    }
}
#[cfg(test)]
impl Drop for LockWaiter {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Debug, Default)]
struct HeadlessRuntimeState {
    failures: VecDeque<Instant>,
    restart_count: u64,
    unexpected_exits: u64,
    circuit_open: bool,
    recovery_attempts: u64,
    recovery_deadline: Option<Instant>,
    last_counted_exit_pid: Option<u32>,
    last_exit_code: Option<i32>,
    last_exit_signal: Option<i32>,
}

impl std::fmt::Debug for HeadlessClient {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("HeadlessClient")
            .finish_non_exhaustive()
    }
}

struct HeadlessProcess {
    child: Child,
    pid: Option<u32>,
    group_owned: bool,
    owner_lock_path: Option<PathBuf>,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

struct ActiveRequest<'a> {
    process: &'a mut HeadlessProcess,
    healthy: &'a AtomicBool,
    command: String,
    trace: CommandTrace,
    armed: bool,
}

impl<'a> ActiveRequest<'a> {
    fn new(process: &'a mut HeadlessProcess, healthy: &'a AtomicBool, command: &str) -> Self {
        Self {
            process,
            healthy,
            command: command.to_owned(),
            trace: CommandTrace::new(),
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for ActiveRequest<'_> {
    fn drop(&mut self) {
        if self.armed {
            warn!(
                command = %self.command,
                pid = ?self.process.pid,
                elapsed_ms = self.trace.elapsed_ms(),
                checkpoints = %self.trace.summary(),
                "headless request cancelled while in flight; quarantining supervised child"
            );
            signal_owned_group(self.process);
            let _ = self.process.child.start_kill();
            self.healthy.store(false, Ordering::Release);
        }
    }
}

/// A source/destination pair a batch proved itself, so the commit records a
/// rename instead of an unrelated delete and add.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LocalRenamePair {
    pub source_path: String,
    pub destination_path: String,
}

/// One git trailer identifying the batch that produced a local commit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommitTrailer {
    pub key: String,
    pub value: String,
}

/// Everything one Bridge batch asks the headless client to queue: the file
/// hints, the rename pairs it proved, whether folders changed, and the commit
/// trailers that identify the batch in history.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LocalChangesHint {
    pub paths: Vec<String>,
    pub rename_pairs: Vec<LocalRenamePair>,
    pub directories_changed: bool,
    pub commit_trailers: Vec<CommitTrailer>,
}

const COMMIT_TRAILER_MAX_KEY_CHARS: usize = 64;
const COMMIT_TRAILER_MAX_VALUE_CHARS: usize = 200;

impl LocalChangesHint {
    /// Size of the `queue-local-changes` request line this hint becomes,
    /// including the command and the largest request id.
    pub fn request_bytes(&self) -> usize {
        let mut request = self.payload();
        request["command"] = json!("queue-local-changes");
        request["id"] = json!(u64::MAX);
        serde_json::to_vec(&request).map_or(usize::MAX, |line| line.len())
    }

    /// Whether the headless client can read this hint as one request line, which
    /// is what keeps a batch to one queue entry and one commit.
    pub fn fits_one_message(&self) -> bool {
        self.request_bytes() < MAX_HEADLESS_MESSAGE_BYTES
    }

    /// The largest request line the headless client reads.
    pub fn max_request_bytes() -> usize {
        MAX_HEADLESS_MESSAGE_BYTES
    }

    /// Rejects a hint the child would refuse after the vault was already
    /// written: an empty path, or a commit trailer that is not one bounded line.
    pub fn validate(&self) -> Result<(), HeadlessError> {
        for path in self.paths.iter().chain(
            self.rename_pairs
                .iter()
                .flat_map(|pair| [&pair.source_path, &pair.destination_path]),
        ) {
            if path.trim().is_empty() || path.contains(['\n', '\r', '\0']) {
                return Err(HeadlessError::Command(
                    "local change paths must be non-empty single-line vault paths".to_owned(),
                ));
            }
        }
        for trailer in &self.commit_trailers {
            let key_ok = !trailer.key.is_empty()
                && trailer.key.chars().count() <= COMMIT_TRAILER_MAX_KEY_CHARS
                && trailer
                    .key
                    .chars()
                    .all(|character| character.is_ascii_alphanumeric() || character == '-');
            if !key_ok {
                return Err(HeadlessError::Command(
                    "commit trailer keys must be 1-64 letters, digits, or dashes".to_owned(),
                ));
            }
            let value_ok = !trailer.value.is_empty()
                && trailer.value.chars().count() <= COMMIT_TRAILER_MAX_VALUE_CHARS
                && !trailer.value.contains(['\n', '\r', '\0'])
                && trailer.value.trim() == trailer.value;
            if !value_ok {
                return Err(HeadlessError::Command(
                    "commit trailer values must be one trimmed line".to_owned(),
                ));
            }
        }
        if !self.fits_one_message() {
            return Err(HeadlessError::Command(format!(
                "the local-change hint is {} bytes, above the {MAX_HEADLESS_MESSAGE_BYTES}-byte headless message limit",
                self.request_bytes()
            )));
        }
        Ok(())
    }

    fn payload(&self) -> Value {
        json!({
            "paths": self.paths,
            "rename_pairs": self.rename_pairs,
            "directories_changed": self.directories_changed,
            "commit_trailers": self.commit_trailers,
        })
    }
}

pub struct HeadlessFilesystemGuard<'a> {
    process: MutexGuard<'a, HeadlessProcess>,
}

/// The client queue fields a Bridge delete is decided on. The queue carries
/// more state, which the bridge does not read.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
pub struct HeadlessQueue {
    /// `idle`, `queued_local`, `uploading`, `uploaded`, `merged`, `conflicted`
    /// or `blocked_recovery`.
    pub status: String,
    /// Paths with a local-change hint the client has not captured yet.
    #[serde(default)]
    pub changed_paths: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct HeadlessIndexDelta {
    pub head: Option<String>,
    pub base: Option<String>,
    pub mode: String,
    pub files: Vec<HeadlessIndexFile>,
    pub changes: Vec<HeadlessIndexChange>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct HeadlessIndexFile {
    pub path: String,
    pub oid: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct HeadlessIndexChange {
    pub path: String,
    pub kind: String,
    pub oid: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct HeadlessIndexDeltaPage {
    head: Option<String>,
    base: Option<String>,
    mode: String,
    files: Vec<HeadlessIndexFile>,
    changes: Vec<HeadlessIndexChange>,
    next_cursor: Option<usize>,
    total_files: usize,
    total_changes: usize,
}

impl HeadlessFilesystemGuard<'_> {
    pub async fn read_index_delta(
        &mut self,
        client: &HeadlessClient,
        from_commit: Option<&str>,
    ) -> Result<HeadlessIndexDelta, HeadlessError> {
        let result = async {
            let mut cursor = 0usize;
            let mut combined: Option<HeadlessIndexDelta> = None;
            let mut expected_totals: Option<(usize, usize)> = None;
            loop {
                let mut arguments = json!({ "cursor": cursor });
                if let Some(commit) = from_commit {
                    arguments["fromCommit"] = json!(commit);
                }
                let value = supervised_request_on_process(
                    &mut self.process,
                    &client.next_id,
                    &client.state,
                    "read-index-delta",
                    arguments,
                    client.inactivity_timeout(),
                    &client.healthy,
                )
                .await?;
                let page: HeadlessIndexDeltaPage = serde_json::from_value(value)?;
                let page_entries = page.files.len() + page.changes.len();
                let totals = (page.total_files, page.total_changes);
                if expected_totals.get_or_insert(totals) != &totals {
                    return Err(HeadlessError::Protocol(
                        "read-index-delta page totals changed".to_owned(),
                    ));
                }
                let delta = combined.get_or_insert_with(|| HeadlessIndexDelta {
                    head: page.head.clone(),
                    base: page.base.clone(),
                    mode: page.mode.clone(),
                    files: Vec::new(),
                    changes: Vec::new(),
                });
                if delta.head != page.head || delta.base != page.base || delta.mode != page.mode {
                    return Err(HeadlessError::Protocol(
                        "read-index-delta page identity changed".to_owned(),
                    ));
                }
                delta.files.extend(page.files);
                delta.changes.extend(page.changes);
                match page.next_cursor {
                    Some(next) if next == cursor + page_entries => cursor = next,
                    Some(_) => {
                        return Err(HeadlessError::Protocol(
                            "read-index-delta cursor did not advance".to_owned(),
                        ));
                    }
                    None if delta.files.len() == page.total_files
                        && delta.changes.len() == page.total_changes =>
                    {
                        break;
                    }
                    None => {
                        return Err(HeadlessError::Protocol(
                            "read-index-delta ended before the declared inventory".to_owned(),
                        ));
                    }
                }
            }
            combined.ok_or_else(|| HeadlessError::Protocol("empty index inventory".to_owned()))
        }
        .await;
        match result {
            Ok(delta) => {
                client.healthy.store(true, Ordering::Release);
                Ok(delta)
            }
            Err(error) => {
                if error.is_process_failure() {
                    quarantine_process(&mut self.process).await;
                    client.healthy.store(false, Ordering::Release);
                }
                Err(error)
            }
        }
    }

    /// Reads the client queue under the filesystem guard, so no capture can run
    /// between the read and the write that depends on it.
    pub async fn read_queue(
        &mut self,
        client: &HeadlessClient,
    ) -> Result<HeadlessQueue, HeadlessError> {
        let result = supervised_request_on_process(
            &mut self.process,
            &client.next_id,
            &client.state,
            "read-queue",
            Value::Null,
            client.inactivity_timeout(),
            &client.healthy,
        )
        .await;
        match result {
            Ok(value) => {
                client.healthy.store(true, Ordering::Release);
                Ok(serde_json::from_value(value)?)
            }
            Err(error) => {
                if error.is_process_failure() {
                    quarantine_process(&mut self.process).await;
                    client.healthy.store(false, Ordering::Release);
                }
                Err(error)
            }
        }
    }

    /// Record a local-change hint for a Bridge write. Synchronization is left
    /// to the maintenance supervisor, which syncs a `queued_local` queue on its
    /// next tick: running `sync-once` here would tie a long operation to the
    /// caller's HTTP request, and cancelling that request quarantines the child
    /// mid-synchronization.
    pub async fn notify_local_change(
        &mut self,
        client: &HeadlessClient,
        path: &str,
    ) -> Result<Value, HeadlessError> {
        let result = supervised_request_on_process(
            &mut self.process,
            &client.next_id,
            &client.state,
            "record-local-change",
            json!({ "paths": [path] }),
            client.inactivity_timeout(),
            &client.healthy,
        )
        .await;
        match result {
            Ok(value) => {
                client.healthy.store(true, Ordering::Release);
                Ok(value)
            }
            Err(error) => {
                if error.is_process_failure() {
                    quarantine_process(&mut self.process).await;
                    client.healthy.store(false, Ordering::Release);
                }
                Err(error)
            }
        }
    }

    /// Same contract as [`HeadlessFilesystemGuard::notify_local_change`], for a
    /// whole batch under one filesystem guard so exactly one capture cycle sees
    /// it: the hints are merged into one queue entry, rename pairs are recorded
    /// as lineage, folders are reconciled, and the batch trailers identify the
    /// commit that captures it.
    pub async fn notify_local_changes(
        &mut self,
        client: &HeadlessClient,
        hint: &LocalChangesHint,
    ) -> Result<Value, HeadlessError> {
        hint.validate()?;
        let result = supervised_request_on_process(
            &mut self.process,
            &client.next_id,
            &client.state,
            "queue-local-changes",
            hint.payload(),
            client.inactivity_timeout(),
            &client.healthy,
        )
        .await;
        match result {
            Ok(value) => {
                client.healthy.store(true, Ordering::Release);
                Ok(value)
            }
            Err(error) => {
                if error.is_process_failure() {
                    quarantine_process(&mut self.process).await;
                    client.healthy.store(false, Ordering::Release);
                }
                Err(error)
            }
        }
    }
}

impl HeadlessClient {
    pub async fn spawn(config: &ClientConfig) -> Result<Self, HeadlessError> {
        let (process, ready) = spawn_process(config).await?;
        info!(state = %redact_state(&ready), "headless client ready");
        Ok(Self {
            inner: Arc::new(Mutex::new(process)),
            next_id: Arc::new(AtomicU64::new(1)),
            state: Arc::new(RwLock::new(ready)),
            healthy: Arc::new(AtomicBool::new(true)),
            config: Arc::new(config.clone()),
            runtime: Arc::new(RwLock::new(HeadlessRuntimeState::default())),
            #[cfg(test)]
            lock_waiters: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        })
    }

    /// Whether the last known device state is paired. This reports pairing
    /// only; a quarantined or restarting child keeps its last known pairing,
    /// see [`Self::is_available`].
    pub fn is_paired(&self) -> bool {
        let state = self.state.read().expect("headless state lock");
        state.get("vault_id").is_some_and(|value| !value.is_null())
            && state.get("device_id").is_some_and(|value| !value.is_null())
    }

    /// Whether the supervised child can currently serve requests: it is
    /// healthy and the restart circuit is closed.
    pub fn is_available(&self) -> bool {
        self.runtime_status().up
    }

    pub fn local_head(&self) -> Option<String> {
        self.state
            .read()
            .expect("headless state lock")
            .get("local_head")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
    }

    pub fn cached_state(&self) -> Value {
        self.state.read().expect("headless state lock").clone()
    }

    pub fn runtime_status(&self) -> HeadlessProcessStatus {
        let runtime = self.runtime.read().expect("headless runtime lock");
        HeadlessProcessStatus {
            up: self.healthy.load(Ordering::Acquire) && !runtime.circuit_open,
            restart_count: runtime.restart_count,
            unexpected_exits: runtime.unexpected_exits,
            circuit_open: runtime.circuit_open,
            recovery_attempts: runtime.recovery_attempts,
            busy: self.filesystem_busy(),
            retry_after_seconds: runtime.recovery_deadline.map(|deadline| {
                let remaining = deadline.saturating_duration_since(Instant::now());
                remaining
                    .as_secs()
                    .saturating_add(u64::from(remaining.subsec_nanos() > 0))
                    .max(1)
            }),
            last_exit_code: runtime.last_exit_code,
            last_exit_signal: runtime.last_exit_signal,
        }
    }

    fn recovery_cooldown_seconds(&self) -> u64 {
        self.config.restart_recovery_cooldown_seconds.max(1)
    }

    /// Attempt a bounded recovery while the restart circuit is open: replace
    /// the child and clear the circuit plus the failure window. Returns `Ok(false)`
    /// when the circuit is already closed.
    pub async fn recover_circuit(&self) -> Result<bool, HeadlessError> {
        if !self
            .runtime
            .read()
            .expect("headless runtime lock")
            .circuit_open
        {
            return Ok(false);
        }
        {
            let mut runtime = self.runtime.write().expect("headless runtime lock");
            runtime.recovery_attempts = runtime.recovery_attempts.saturating_add(1);
            runtime.recovery_deadline = None;
        }
        self.restart().await?;
        {
            let mut runtime = self.runtime.write().expect("headless runtime lock");
            if runtime.circuit_open {
                runtime.circuit_open = false;
                runtime.recovery_deadline = None;
                runtime.failures.clear();
            }
        }
        info!("headless restart circuit recovered");
        Ok(true)
    }

    fn inactivity_timeout(&self) -> Duration {
        Duration::from_secs(self.config.request_inactivity_timeout_seconds.max(1))
    }

    fn register_process_failure(&self, error: &HeadlessError) -> Option<Duration> {
        let mut runtime = self.runtime.write().expect("headless runtime lock");
        let backoff = register_failure(&mut runtime, &self.config, error, Instant::now());
        if runtime.circuit_open {
            self.healthy.store(false, Ordering::Release);
        }
        backoff
    }

    fn record_restart(&self) {
        let mut runtime = self.runtime.write().expect("headless runtime lock");
        runtime.restart_count = runtime.restart_count.saturating_add(1);
    }

    pub fn filesystem_busy(&self) -> bool {
        self.inner.try_lock().is_err()
    }

    #[cfg(test)]
    pub(crate) fn filesystem_waiters(&self) -> usize {
        self.lock_waiters.load(Ordering::SeqCst)
    }

    pub async fn lock_foreground_write(
        &self,
    ) -> Result<HeadlessFilesystemGuard<'_>, HeadlessError> {
        self.lock_foreground_write_until(
            tokio::time::Instant::now()
                + Duration::from_secs(self.config.foreground_write_timeout_seconds.max(1)),
        )
        .await
    }

    pub async fn lock_foreground_write_until(
        &self,
        deadline: tokio::time::Instant,
    ) -> Result<HeadlessFilesystemGuard<'_>, HeadlessError> {
        self.lock_filesystem_until(deadline).await
    }

    pub(crate) fn availability_error(&self) -> HeadlessError {
        let status = self.runtime_status();
        match status.retry_after_seconds.filter(|_| status.circuit_open) {
            Some(retry_after_seconds) => HeadlessError::CircuitPaused {
                retry_after_seconds,
            },
            None => HeadlessError::Unavailable,
        }
    }

    pub async fn lock_filesystem(&self) -> Result<HeadlessFilesystemGuard<'_>, HeadlessError> {
        self.lock_filesystem_until(tokio::time::Instant::now() + self.inactivity_timeout())
            .await
    }

    async fn lock_filesystem_until(
        &self,
        deadline: tokio::time::Instant,
    ) -> Result<HeadlessFilesystemGuard<'_>, HeadlessError> {
        if !self.is_available() {
            return Err(self.availability_error());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(HeadlessError::Busy);
        }
        #[cfg(test)]
        let _waiter = LockWaiter::enter(self.lock_waiters.clone());
        let mut process = tokio::time::timeout_at(deadline, self.inner.lock())
            .await
            .map_err(|_| HeadlessError::Busy)?;
        if !self.is_available() {
            return Err(self.availability_error());
        }
        if let Some(status) = peek_exit_status(process.pid)? {
            self.healthy.store(false, Ordering::Release);
            terminate_process_group(&mut process).await?;
            return Err(exited_error(status, process.pid));
        }
        Ok(HeadlessFilesystemGuard { process })
    }

    pub async fn restart(&self) -> Result<(), HeadlessError> {
        self.healthy.store(false, Ordering::Release);
        let mut process = timeout(self.inactivity_timeout(), self.inner.lock())
            .await
            .map_err(|_| HeadlessError::Timeout)?;
        terminate_process_group(&mut process).await?;
        let (replacement, ready) = spawn_process(&self.config).await?;
        *process = replacement;
        *self.state.write().expect("headless state lock") = ready.clone();
        self.healthy.store(true, Ordering::Release);
        self.record_restart();
        info!(state = %redact_state(&ready), "headless client restarted");
        Ok(())
    }

    pub async fn request(&self, command: &str, arguments: Value) -> Result<Value, HeadlessError> {
        if self
            .runtime
            .read()
            .expect("headless runtime lock")
            .circuit_open
            || !self.healthy.load(Ordering::Acquire)
        {
            return Err(self.availability_error());
        }
        let result = self.request_inner(command, arguments).await;
        match result {
            Ok(value) => {
                self.healthy.store(true, Ordering::Release);
                Ok(value)
            }
            Err(error) => {
                if error.is_process_failure() {
                    self.healthy.store(false, Ordering::Release);
                }
                Err(error)
            }
        }
    }

    async fn request_inner(&self, command: &str, arguments: Value) -> Result<Value, HeadlessError> {
        let inactivity_timeout = self.inactivity_timeout();
        let mut process = timeout(inactivity_timeout, self.inner.lock())
            .await
            .map_err(|_| HeadlessError::Busy)?;
        if !self.healthy.load(Ordering::Acquire) {
            return Err(HeadlessError::Unavailable);
        }
        let result = supervised_request_on_process(
            &mut process,
            &self.next_id,
            &self.state,
            command,
            arguments,
            inactivity_timeout,
            &self.healthy,
        )
        .await;
        if result
            .as_ref()
            .is_err_and(|error| error.is_process_failure())
        {
            warn!(
                command = %command,
                error = %result.as_ref().err().map(ToString::to_string).unwrap_or_default(),
                "headless request failed; quarantining supervised child"
            );
            quarantine_process(&mut process).await;
        }
        result
    }

    pub async fn refresh_state(&self) -> Result<Value, HeadlessError> {
        self.request("read-state", Value::Null).await
    }

    /// See [`HeadlessFilesystemGuard::notify_local_change`].
    pub async fn notify_local_change(&self, path: &str) -> Result<Value, HeadlessError> {
        self.request("record-local-change", json!({ "paths": [path] }))
            .await
    }

    /// See [`HeadlessFilesystemGuard::notify_local_changes`].
    pub async fn notify_local_changes(
        &self,
        hint: &LocalChangesHint,
    ) -> Result<Value, HeadlessError> {
        hint.validate()?;
        self.request("queue-local-changes", hint.payload()).await
    }
}

fn register_failure(
    runtime: &mut HeadlessRuntimeState,
    config: &ClientConfig,
    error: &HeadlessError,
    now: Instant,
) -> Option<Duration> {
    let window = Duration::from_secs(config.restart_failure_window_seconds.max(1));
    while runtime
        .failures
        .front()
        .is_some_and(|failure| now.duration_since(*failure) > window)
    {
        runtime.failures.pop_front();
    }
    runtime.failures.push_back(now);
    if let HeadlessError::Exited {
        pid, code, signal, ..
    } = error
        && runtime.last_counted_exit_pid != *pid
    {
        runtime.unexpected_exits = runtime.unexpected_exits.saturating_add(1);
        runtime.last_counted_exit_pid = *pid;
        runtime.last_exit_code = *code;
        runtime.last_exit_signal = *signal;
    }
    if runtime.failures.len() >= config.restart_max_failures as usize {
        runtime.circuit_open = true;
        runtime.recovery_deadline =
            Some(now + Duration::from_secs(config.restart_recovery_cooldown_seconds.max(1)));
        return None;
    }
    let exponent = runtime.failures.len().saturating_sub(1).min(10) as u32;
    let delay = config
        .restart_base_backoff_seconds
        .max(1)
        .saturating_mul(2_u64.saturating_pow(exponent))
        .min(config.restart_max_backoff_seconds.max(1));
    Some(Duration::from_secs(delay))
}

async fn quarantine_process(process: &mut HeadlessProcess) {
    let _ = terminate_process_group(process).await;
}

#[cfg(target_os = "linux")]
fn peek_exit_status(pid: Option<u32>) -> Result<Option<ExitStatus>, HeadlessError> {
    let Some(pid) = pid else { return Ok(None) };
    let mut info = unsafe { std::mem::zeroed::<libc::siginfo_t>() };
    let result = unsafe {
        libc::waitid(
            libc::P_PID,
            pid as libc::id_t,
            &mut info,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        )
    };
    if result != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    if unsafe { info.si_pid() } == 0 {
        return Ok(None);
    }
    let status = unsafe { info.si_status() };
    let raw = if info.si_code == libc::CLD_EXITED {
        status << 8
    } else {
        status
    };
    Ok(Some(ExitStatus::from_raw(raw)))
}

#[cfg(not(target_os = "linux"))]
fn peek_exit_status(_pid: Option<u32>) -> Result<Option<ExitStatus>, HeadlessError> {
    Ok(None)
}

#[cfg(unix)]
fn signal_owned_group(process: &mut HeadlessProcess) {
    if !process.group_owned {
        return;
    }
    if let Some(pid) = process.pid {
        unsafe {
            libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
        }
    }
}

#[cfg(not(unix))]
fn signal_owned_group(_process: &mut HeadlessProcess) {}

async fn terminate_process_group(process: &mut HeadlessProcess) -> Result<(), HeadlessError> {
    if process.group_owned {
        signal_owned_group(process);
        process.child.start_kill().ok();
        timeout(Duration::from_secs(10), process.child.wait())
            .await
            .map_err(|_| HeadlessError::Timeout)??;
        process.group_owned = false;
    }
    if let Some(path) = process.owner_lock_path.as_ref() {
        verify_flock_released(path).await?;
    }
    Ok(())
}

#[cfg(target_os = "linux")]
async fn verify_flock_released(path: &std::path::Path) -> Result<(), HeadlessError> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(path)?;
        let result = unsafe {
            libc::flock(
                std::os::fd::AsRawFd::as_raw_fd(&file),
                libc::LOCK_EX | libc::LOCK_NB,
            )
        };
        if result == 0 {
            unsafe {
                libc::flock(std::os::fd::AsRawFd::as_raw_fd(&file), libc::LOCK_UN);
            }
            return Ok(());
        }
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::EWOULDBLOCK)
            && error.raw_os_error() != Some(libc::EAGAIN)
        {
            return Err(error.into());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(HeadlessError::Timeout);
        }
        sleep(Duration::from_millis(20)).await;
    }
}

#[cfg(not(target_os = "linux"))]
async fn verify_flock_released(_path: &std::path::Path) -> Result<(), HeadlessError> {
    Ok(())
}

async fn supervised_request_on_process(
    process: &mut HeadlessProcess,
    next_id: &AtomicU64,
    state: &RwLock<Value>,
    command: &str,
    arguments: Value,
    inactivity_timeout: Duration,
    healthy: &AtomicBool,
) -> Result<Value, HeadlessError> {
    let mut active = ActiveRequest::new(process, healthy, command);
    let result = request_on_process(
        &mut *active.process,
        &mut active.trace,
        next_id,
        state,
        command,
        arguments,
        inactivity_timeout,
    )
    .await;
    active.disarm();
    let elapsed = active.trace.started.elapsed();
    let outcome = match &result {
        Ok(_) => "ok",
        Err(error) if error.is_process_failure() => "process_failure",
        Err(_) => "error",
    };
    if elapsed >= SLOW_HEADLESS_COMMAND {
        info!(
            command = %command,
            duration_ms = elapsed.as_millis(),
            outcome,
            checkpoints = %active.trace.summary(),
            "slow headless command finished"
        );
    } else {
        debug!(
            command = %command,
            duration_ms = elapsed.as_millis(),
            outcome,
            checkpoints = %active.trace.summary(),
            "headless command finished"
        );
    }
    result
}

async fn request_on_process(
    process: &mut HeadlessProcess,
    trace: &mut CommandTrace,
    next_id: &AtomicU64,
    state: &RwLock<Value>,
    command: &str,
    arguments: Value,
    inactivity_timeout: Duration,
) -> Result<Value, HeadlessError> {
    if let Some(status) = peek_exit_status(process.pid)? {
        return Err(exited_error(status, process.pid));
    }
    let id = next_id.fetch_add(1, Ordering::Relaxed);
    exchange_until_response(
        &mut process.stdout,
        &mut process.stdin,
        process.pid,
        id,
        command,
        arguments,
        trace,
        state,
        inactivity_timeout,
    )
    .await
}

/// Write one request line, then read protocol lines until the response arrives.
/// Every progress event renews the inactivity window, so the window is armed per
/// line rather than once per request. The transport is generic so the loop can be
/// driven over an in-process pipe, without a child process on a real clock.
#[allow(clippy::too_many_arguments)]
async fn exchange_until_response<R, W>(
    reader: &mut R,
    writer: &mut W,
    pid: Option<u32>,
    id: u64,
    command: &str,
    arguments: Value,
    trace: &mut CommandTrace,
    state: &RwLock<Value>,
    inactivity_timeout: Duration,
) -> Result<Value, HeadlessError>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut request = match arguments {
        Value::Object(map) => map,
        Value::Null => serde_json::Map::new(),
        _ => {
            return Err(HeadlessError::Protocol(
                "request arguments must be an object".to_string(),
            ));
        }
    };
    request.insert("id".to_string(), json!(id));
    request.insert("command".to_string(), json!(command));
    let request_line = serde_json::to_string(&request)?;
    timeout(inactivity_timeout, async {
        writer.write_all(request_line.as_bytes()).await?;
        writer.write_all(b"\n").await?;
        writer.flush().await
    })
    .await
    .map_err(|_| HeadlessError::Timeout)??;

    let mut state_event_seen = false;
    loop {
        let Some(line) = timeout(inactivity_timeout, next_protocol_line(reader))
            .await
            .map_err(|_| HeadlessError::Timeout)??
        else {
            return Err(closed_transport_error(pid)?);
        };
        let message: Value = serde_json::from_str(&line)?;
        match message.get("type").and_then(Value::as_str) {
            Some("event") => match message.get("event").and_then(Value::as_str) {
                Some("progress") if is_valid_progress_event(&message) => {
                    if let Some(point) = message.get("diagnosticPoint").and_then(Value::as_str) {
                        trace.record(point);
                    }
                    continue;
                }
                Some("state")
                    if !state_event_seen
                        && has_exact_keys(&message, &["type", "event", "state"])
                        && message.get("state").is_some_and(is_valid_state) =>
                {
                    state_event_seen = true;
                    *state.write().expect("headless state lock") = message["state"].clone();
                    continue;
                }
                _ => {
                    return Err(HeadlessError::Protocol(
                        "headless client emitted an invalid event".to_string(),
                    ));
                }
            },
            Some("fatal") if is_valid_fatal_message(&message) => {
                return Err(protocol_fatal_error(&message));
            }
            Some("response") => {}
            _ => {
                return Err(HeadlessError::Protocol(
                    "headless client emitted an unknown message".to_string(),
                ));
            }
        }
        if message.get("id").and_then(Value::as_u64) != Some(id) {
            return Err(HeadlessError::Protocol(
                "headless client response id did not match the request".to_string(),
            ));
        }
        match message.get("ok").and_then(Value::as_bool) {
            Some(true) if has_exact_keys(&message, &["type", "id", "ok", "result"]) => {
                let result = message.get("result").cloned().expect("validated result");
                if command == "read-state" {
                    if !is_valid_state(&result) {
                        return Err(HeadlessError::Protocol(
                            "headless client returned an invalid state".to_string(),
                        ));
                    }
                    *state.write().expect("headless state lock") = result.clone();
                } else if command == "maintenance-tick" {
                    let mut cached = state.write().expect("headless state lock");
                    if let Some(local_head) = result.get("local_head") {
                        cached["local_head"] = local_head.clone();
                    }
                    if let Some(status) = result.get("status") {
                        cached["status_label"] = status.clone();
                    }
                }
                return Ok(result);
            }
            Some(false) if is_valid_error_response(&message) => {
                return Err(HeadlessError::Remote {
                    code: message["error"]["code"]
                        .as_str()
                        .expect("validated code")
                        .to_string(),
                    message: message["error"]["message"]
                        .as_str()
                        .expect("validated message")
                        .to_string(),
                });
            }
            Some(true) | Some(false) => {
                return Err(HeadlessError::Protocol(
                    "headless client response is malformed".to_string(),
                ));
            }
            None => {
                return Err(HeadlessError::Protocol(
                    "headless client response is missing its result status".to_string(),
                ));
            }
        }
    }
}

fn has_exact_keys(message: &Value, expected: &[&str]) -> bool {
    let Some(object) = message.as_object() else {
        return false;
    };
    object.len() == expected.len() && expected.iter().all(|key| object.contains_key(*key))
}

fn is_valid_progress_event(message: &Value) -> bool {
    has_exact_keys(message, &["type", "event", "status", "diagnosticPoint"])
        && message
            .get("status")
            .and_then(Value::as_str)
            .is_some_and(|status| !status.is_empty() && status.len() <= 512)
        && message
            .get("diagnosticPoint")
            .and_then(Value::as_str)
            .is_some_and(is_allowed_progress_point)
}

fn is_allowed_progress_point(point: &str) -> bool {
    matches!(
        point,
        "startup"
            | "startup_recovery"
            | "onboarding_approved"
            | "bootstrap_response"
            | "multipart_pack"
            | "pack_persist_write"
            | "pack_persist_read"
            | "index_fs_stat"
            | "index_fs_read_file"
            | "index_fs_read"
            | "index_fs_write"
            | "index_pack"
            | "sync_request"
            | "sync_download"
            | "onboarding_download"
            | "transfer_checkpoint_verification"
            | "apply"
            | "apply_recovery_prepare"
            | "apply_preflight_revalidate"
            | "apply_write"
            | "apply_verify"
            | "apply_local_capture"
            | "apply_finalize"
            | "local_snapshot"
            | "directory_inventory"
            | "file_inventory_check"
            | "local_preservation"
            | "provenance"
            | "upload_prepare"
            | "upload_finalize"
            | "recovery"
            | "recovery_directory_decision"
            | "startup_metadata"
            | "startup_git"
            | "startup_state"
            | "recovery_journal"
            | "recovery_target_commit"
            | "recovery_target_tree"
            | "recovery_file_validation"
            | "recovery_bundle"
            | "recovery_file_apply"
            | "recovery_refs"
            | "recovery_state"
    )
}

fn is_valid_state(value: &Value) -> bool {
    let Some(state) = value.as_object() else {
        return false;
    };
    const ALLOWED_KEYS: &[&str] = &[
        "user_id",
        "vault_id",
        "device_id",
        "device_name",
        "device_ref",
        "server_device_ref",
        "local_main",
        "local_head",
        "initial_import_confirmed",
        "status_label",
        "last_error_code",
        "apply_validation_reason",
        "last_error_details",
        "last_event_seq",
        "last_applied_event_seq",
        "unpaired_baseline_vault_id",
        "unpaired_baseline_main",
        "updated_at",
    ];
    if state
        .keys()
        .any(|key| !ALLOWED_KEYS.contains(&key.as_str()))
    {
        return false;
    }
    [
        "user_id",
        "vault_id",
        "device_id",
        "device_ref",
        "server_device_ref",
        "local_main",
        "local_head",
        "last_error_code",
    ]
    .iter()
    .all(|key| {
        state
            .get(*key)
            .is_some_and(|field| field.is_null() || field.is_string())
    }) && [
        "device_name",
        "unpaired_baseline_vault_id",
        "unpaired_baseline_main",
    ]
    .iter()
    .all(|key| {
        state
            .get(*key)
            .is_none_or(|field| field.is_null() || field.is_string())
    }) && state.get("apply_validation_reason").is_none_or(|field| {
        field.is_null()
            || field
                .as_str()
                .is_some_and(|code| !code.is_empty() && code.len() <= 128)
    }) && state
        .get("last_error_details")
        .is_none_or(|field| field.is_null() || field.is_object())
        && state
            .get("initial_import_confirmed")
            .and_then(Value::as_bool)
            .is_some()
        && state
            .get("status_label")
            .and_then(Value::as_str)
            .is_some_and(|label| !label.is_empty() && label.len() <= 512)
        && state
            .get("last_event_seq")
            .and_then(Value::as_u64)
            .is_some()
        && state
            .get("last_applied_event_seq")
            .and_then(Value::as_u64)
            .is_some()
        && state
            .get("updated_at")
            .and_then(Value::as_str)
            .is_some_and(|timestamp| !timestamp.is_empty() && timestamp.len() <= 128)
}

fn is_valid_protocol_error(message: &Value) -> bool {
    let Some(error) = message.get("error").and_then(Value::as_object) else {
        return false;
    };
    error.len() == 2
        && error
            .get("code")
            .and_then(Value::as_str)
            .is_some_and(|code| !code.is_empty() && code.len() <= 128)
        && error
            .get("message")
            .and_then(Value::as_str)
            .is_some_and(|detail| !detail.is_empty() && detail.len() <= 4096)
}

fn is_valid_error_response(message: &Value) -> bool {
    has_exact_keys(message, &["type", "id", "ok", "error"]) && is_valid_protocol_error(message)
}

fn is_valid_fatal_message(message: &Value) -> bool {
    has_exact_keys(message, &["type", "error"]) && is_valid_protocol_error(message)
}

fn protocol_fatal_error(message: &Value) -> HeadlessError {
    HeadlessError::Protocol(
        message["error"]["message"]
            .as_str()
            .expect("validated fatal message")
            .to_string(),
    )
}

#[cfg(target_os = "linux")]
fn prepare_managed_lock(vault_dir: &str) -> Result<std::path::PathBuf, HeadlessError> {
    use std::os::unix::fs::MetadataExt;

    std::fs::create_dir_all(vault_dir)?;
    let canonical_vault = std::fs::canonicalize(vault_dir)?;
    if !std::fs::metadata(&canonical_vault)?.is_dir() {
        return Err(HeadlessError::Command(
            "managed vault path is not a directory".to_string(),
        ));
    }
    let obts_dir = canonical_vault.join(".obts");
    std::fs::create_dir_all(&obts_dir)?;
    let directory = std::fs::symlink_metadata(&obts_dir)?;
    if !directory.is_dir() || directory.file_type().is_symlink() {
        return Err(HeadlessError::Command(
            "managed lock directory is unsafe".to_string(),
        ));
    }
    std::fs::set_permissions(&obts_dir, std::fs::Permissions::from_mode(0o700))?;

    let c_path = std::ffi::CString::new(canonical_vault.as_os_str().as_encoded_bytes())
        .map_err(|_| HeadlessError::Command("managed vault path is invalid".to_string()))?;
    let mut filesystem = std::mem::MaybeUninit::<libc::statfs>::uninit();
    if unsafe { libc::statfs(c_path.as_ptr(), filesystem.as_mut_ptr()) } != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let filesystem = unsafe { filesystem.assume_init() };
    let supported_filesystems = [
        0x0000_ef53_i64,
        0x5846_5342,
        0x9123_683e_u32 as i64,
        0x794c_7630,
        0x0102_1994,
    ];
    if !supported_filesystems.contains(&(filesystem.f_type as i64)) {
        return Err(HeadlessError::Command(
            "managed lock filesystem is unsupported".to_string(),
        ));
    }

    let lock_path = obts_dir.join("headless-owner.lock");
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&lock_path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.nlink() != 1 {
        return Err(HeadlessError::Command(
            "managed lock file is unsafe".to_string(),
        ));
    }
    file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    drop(file);
    Ok(canonical_vault)
}

async fn spawn_process(config: &ClientConfig) -> Result<(HeadlessProcess, Value), HeadlessError> {
    let parts = shell_words::split(&config.headless_command)
        .map_err(|error| HeadlessError::Command(error.to_string()))?;
    let (program, arguments) = parts
        .split_first()
        .ok_or_else(|| HeadlessError::Command("headless command is empty".to_string()))?;
    #[cfg(target_os = "linux")]
    let owner_lock_path =
        Some(prepare_managed_lock(&config.vault_dir)?.join(".obts/headless-owner.lock"));
    #[cfg(target_os = "linux")]
    let mut child = {
        let lock_path = owner_lock_path.as_ref().expect("Linux managed lock path");
        let canonical_vault = lock_path
            .parent()
            .and_then(std::path::Path::parent)
            .expect("managed lock path has a vault parent");
        let mut flock = Command::new("flock");
        flock
            .arg("--exclusive")
            .arg("--nonblock")
            .arg("--no-fork")
            .arg(&lock_path)
            .arg(program)
            .args(arguments)
            .arg("--vault-dir")
            .arg(&canonical_vault)
            .arg("--server-url")
            .arg(&config.server_url)
            .arg("--device-name")
            .arg(&config.device_name)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        flock.as_std_mut().process_group(0);
        flock.spawn()?
    };
    #[cfg(not(target_os = "linux"))]
    let mut child = {
        let mut command = Command::new(program);
        command
            .args(arguments)
            .arg("--vault-dir")
            .arg(&config.vault_dir)
            .arg("--server-url")
            .arg(&config.server_url)
            .arg("--device-name")
            .arg(&config.device_name)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        command.as_std_mut().process_group(0);
        command.spawn()?
    };
    let stdin = child
        .stdin
        .take()
        .ok_or(HeadlessError::MissingPipe("stdin"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or(HeadlessError::MissingPipe("stdout"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or(HeadlessError::MissingPipe("stderr"))?;
    tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            warn!(message = %line, "headless client stderr");
        }
    });

    let pid = child.id();
    #[cfg(not(target_os = "linux"))]
    let owner_lock_path = None;
    let mut process = HeadlessProcess {
        child,
        pid,
        group_owned: pid.is_some(),
        owner_lock_path,
        stdin,
        stdout: BufReader::new(stdout),
    };
    let ready =
        match read_until_event(&mut process, "ready", config.headless_startup_timeout()).await {
            Ok(ready) => ready,
            Err(error) => {
                let _ = terminate_process_group(&mut process).await;
                return Err(error);
            }
        };
    Ok((process, ready))
}

pub fn spawn_maintenance(
    client: HeadlessClient,
    filesystem: Arc<FilesystemSource>,
    interval: Duration,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let cooldown = Duration::from_secs(client.recovery_cooldown_seconds());
        loop {
            if client.runtime_status().circuit_open {
                let now = Instant::now();
                let due = {
                    let mut runtime = client.runtime.write().expect("headless runtime lock");
                    *runtime.recovery_deadline.get_or_insert(now + cooldown)
                };
                if now >= due {
                    match client.recover_circuit().await {
                        Ok(_) => {}
                        Err(error) => {
                            warn!(error = %error, "headless circuit recovery failed");
                            client
                                .runtime
                                .write()
                                .expect("headless runtime lock")
                                .recovery_deadline = Some(now + cooldown);
                        }
                    }
                }
                sleep(interval).await;
                continue;
            }
            client
                .runtime
                .write()
                .expect("headless runtime lock")
                .recovery_deadline = None;
            match client.request("maintenance-tick", Value::Null).await {
                Ok(result) => {
                    let applied = result.get("applied").and_then(Value::as_bool) == Some(true);
                    let local_head = result.get("local_head").and_then(Value::as_str);
                    if applied || local_head != filesystem.indexed_commit().as_deref() {
                        filesystem.mark_sync_pending();
                    }
                }
                Err(error) if error.is_unpaired() => {}
                Err(error) if error.is_process_failure() => {
                    warn!(error = %error, "headless maintenance failed");
                    match client.register_process_failure(&error) {
                        Some(backoff) => {
                            sleep(backoff).await;
                            if let Err(restart_error) = client.restart().await {
                                warn!(error = %restart_error, "headless client restart failed");
                            }
                        }
                        None => {
                            warn!("headless restart circuit opened after repeated failures");
                        }
                    }
                }
                Err(error) => warn!(error = %error, "headless maintenance failed"),
            }
            sleep(interval).await;
        }
    })
}

/// Read one bounded protocol line. `Ok(None)` means the peer closed the stream
/// between messages; the caller decides which failure that is for its transport.
async fn next_protocol_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
) -> Result<Option<String>, HeadlessError> {
    let mut bytes = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if !bytes.is_empty() {
                return Err(HeadlessError::Protocol(
                    "headless client closed an unterminated JSON-line message".to_string(),
                ));
            }
            return Ok(None);
        }
        if let Some(newline) = available.iter().position(|byte| *byte == b'\n') {
            if bytes.len().saturating_add(newline) > MAX_HEADLESS_MESSAGE_BYTES {
                return Err(HeadlessError::Protocol(
                    "headless client message exceeded the byte limit".to_string(),
                ));
            }
            bytes.extend_from_slice(&available[..newline]);
            reader.consume(newline + 1);
            if bytes.last() == Some(&b'\r') {
                bytes.pop();
            }
            return std::str::from_utf8(&bytes)
                .map(|line| Some(line.to_owned()))
                .map_err(|_| {
                    HeadlessError::Protocol("headless client emitted non-UTF-8 output".to_string())
                });
        }
        if bytes.len().saturating_add(available.len()) > MAX_HEADLESS_MESSAGE_BYTES {
            return Err(HeadlessError::Protocol(
                "headless client message exceeded the byte limit".to_string(),
            ));
        }
        let consumed = available.len();
        bytes.extend_from_slice(available);
        reader.consume(consumed);
    }
}

/// The peer closed the protocol stream: report the child's exit status when it is
/// already visible, otherwise the end of the stream itself.
fn closed_transport_error(pid: Option<u32>) -> Result<HeadlessError, HeadlessError> {
    Ok(match peek_exit_status(pid)? {
        Some(status) => exited_error(status, pid),
        None => HeadlessError::Exited {
            pid,
            code: None,
            signal: None,
        },
    })
}

fn exited_error(status: ExitStatus, pid: Option<u32>) -> HeadlessError {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        HeadlessError::Exited {
            pid,
            code: status.code(),
            signal: status.signal(),
        }
    }
    #[cfg(not(unix))]
    {
        HeadlessError::Exited {
            pid,
            code: status.code(),
            signal: None,
        }
    }
}

async fn read_until_event(
    process: &mut HeadlessProcess,
    event: &str,
    inactivity_timeout: Duration,
) -> Result<Value, HeadlessError> {
    read_event_on(&mut process.stdout, process.pid, event, inactivity_timeout).await
}

/// Read startup lines until `event` arrives, renewing the inactivity window on
/// every progress line. Generic over the transport for the same reason as
/// [`exchange_until_response`].
async fn read_event_on<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    pid: Option<u32>,
    event: &str,
    inactivity_timeout: Duration,
) -> Result<Value, HeadlessError> {
    loop {
        let Some(line) = timeout(inactivity_timeout, next_protocol_line(reader))
            .await
            .map_err(|_| HeadlessError::Timeout)??
        else {
            return Err(closed_transport_error(pid)?);
        };
        let message: Value = serde_json::from_str(&line)?;
        match message.get("type").and_then(Value::as_str) {
            Some("fatal") if is_valid_fatal_message(&message) => {
                return Err(protocol_fatal_error(&message));
            }
            Some("event")
                if message.get("event").and_then(Value::as_str) == Some(event)
                    && has_exact_keys(&message, &["type", "event", "state"])
                    && message.get("state").is_some_and(is_valid_state) =>
            {
                return Ok(message["state"].clone());
            }
            Some("event")
                if message.get("event").and_then(Value::as_str) == Some("progress")
                    && is_valid_progress_event(&message) => {}
            _ => {
                return Err(HeadlessError::Protocol(
                    "headless client emitted an invalid startup message".to_string(),
                ));
            }
        }
    }
}

fn redact_state(state: &Value) -> Value {
    json!({
        "vault_id": state.get("vault_id"),
        "device_id": state.get("device_id"),
        "status_label": state.get("status_label"),
        "last_error_code": state.get("last_error_code"),
        "apply_validation_reason": state.get("apply_validation_reason")
    })
}

impl Drop for HeadlessProcess {
    fn drop(&mut self) {
        signal_owned_group(self);
        let _ = self.child.start_kill();
        self.group_owned = false;
    }
}

#[derive(Debug, Error)]
pub enum HeadlessError {
    #[error("invalid headless command: {0}")]
    Command(String),
    #[error("headless process is missing {0}")]
    MissingPipe(&'static str),
    #[error("headless process exited (pid={pid:?}, code={code:?}, signal={signal:?})")]
    Exited {
        pid: Option<u32>,
        code: Option<i32>,
        signal: Option<i32>,
    },
    #[error("headless process is busy with another bounded operation")]
    Busy,
    #[error("headless protocol failed: {0}")]
    Protocol(String),
    #[error("headless command timed out")]
    Timeout,
    #[error(
        "headless restart circuit is paused; next recovery check in {retry_after_seconds} seconds"
    )]
    CircuitPaused { retry_after_seconds: u64 },
    #[error("headless process is unavailable pending restart")]
    Unavailable,
    #[error("headless command failed ({code}): {message}")]
    Remote { code: String, message: String },
    #[error("headless I/O failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("headless JSON failed: {0}")]
    Json(#[from] serde_json::Error),
}

impl HeadlessError {
    fn is_unpaired(&self) -> bool {
        matches!(self, Self::Remote { code, .. } if code == "not_paired" || code == "onboarding_incomplete")
    }

    fn is_process_failure(&self) -> bool {
        matches!(
            self,
            Self::Exited { .. }
                | Self::Io(_)
                | Self::Json(_)
                | Self::Protocol(_)
                | Self::Timeout
                | Self::Unavailable
        )
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::path::Path;

    use serde_json::{Value, json};

    use crate::config::ClientConfig;

    use super::{HeadlessClient, HeadlessError};

    /// Generous hang guard for a scripted child's startup `ready` line. These
    /// cases configure short request windows, which startup does not share.
    pub(crate) const STARTUP_HANG_GUARD_SECONDS: u64 = 30;

    /// A schema-valid headless state for a paired (`paired == true`) or
    /// unpaired device.
    pub(crate) fn state(paired: bool) -> Value {
        let identity = |value: &str| {
            if paired { json!(value) } else { Value::Null }
        };
        json!({
            "user_id": identity("user-1"),
            "vault_id": identity("vault-1"),
            "device_id": identity("device-1"),
            "device_ref": null,
            "server_device_ref": null,
            "local_main": null,
            "local_head": null,
            "initial_import_confirmed": paired,
            "status_label": if paired { "Synced" } else { "Checking" },
            "last_error_code": null,
            "last_event_seq": 0,
            "last_applied_event_seq": 0,
            "updated_at": "2026-10-01T00:00:00.000Z"
        })
    }

    /// Spawn a supervised child that announces readiness with `state(paired)`
    /// and then runs `body` as a POSIX shell script.
    pub(crate) async fn spawn_scripted_client(
        directory: &Path,
        paired: bool,
        body: &str,
        request_inactivity_timeout_seconds: u64,
    ) -> HeadlessClient {
        let script_path = directory.join("scripted-headless.sh");
        let ready = json!({ "type": "event", "event": "ready", "state": state(paired) });
        std::fs::write(&script_path, format!("printf '%s\\n' '{ready}'\n{body}\n"))
            .expect("write scripted headless child");
        let vault_dir = directory.join("vault");
        std::fs::create_dir_all(&vault_dir).expect("create scripted vault directory");
        let config = ClientConfig {
            headless_command: format!("sh {}", script_path.display()),
            vault_dir: vault_dir.display().to_string(),
            request_inactivity_timeout_seconds,
            headless_startup_timeout_seconds: Some(STARTUP_HANG_GUARD_SECONDS),
            ..ClientConfig::default()
        };
        HeadlessClient::spawn(&config)
            .await
            .expect("spawn scripted headless child")
    }

    pub(crate) fn set_cached_error(client: &HeadlessClient, code: &str) {
        client.state.write().expect("headless state lock")["last_error_code"] =
            Value::String(code.into());
    }

    pub(crate) fn pause_circuit(client: &HeadlessClient) {
        for _ in 0..client.config.restart_max_failures {
            client.register_process_failure(&HeadlessError::Unavailable);
        }
        assert!(client.runtime_status().circuit_open);
    }

    /// Quarantine a scripted child whose body stays silent after reading one
    /// request, the way a supervised timeout quarantines a stuck child.
    pub(crate) async fn quarantine_by_timeout(client: &HeadlessClient) {
        let error = client
            .request("long-command", Value::Null)
            .await
            .expect_err("silent child should time out");
        assert!(matches!(error, HeadlessError::Timeout));
        assert!(!client.runtime_status().up);
    }
}

#[cfg(test)]
mod tests {
    use std::fs::write;
    use std::sync::{Arc, RwLock};
    use std::time::{Duration, Instant};

    use serde_json::{Value, json};
    use tempfile::tempdir;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, ReadHalf, WriteHalf};

    use crate::config::ClientConfig;
    use crate::filesystem::FilesystemSource;

    use super::test_support::STARTUP_HANG_GUARD_SECONDS;
    use super::{
        CommandTrace, CommitTrailer, HeadlessClient, HeadlessError, HeadlessRuntimeState,
        LocalChangesHint, LocalRenamePair, MAX_HEADLESS_MESSAGE_BYTES, MAX_TRACED_CHECKPOINTS,
        exchange_until_response, is_valid_progress_event, read_event_on, register_failure,
        spawn_maintenance,
    };

    /// The inactivity budget a request-driven case arms for every protocol line.
    const REQUEST_WINDOW: Duration = Duration::from_millis(50);
    /// A child pause shorter than [`REQUEST_WINDOW`], so the window is renewed
    /// instead of expiring, on the fastest and the slowest host alike.
    const PROGRESS_PAUSE: Duration = Duration::from_millis(40);
    /// A child pause longer than any budget under test.
    const SILENCE: Duration = Duration::from_millis(1_000);
    /// Guard for waits whose completion is the property; never a verdict.
    const HANG_GUARD: Duration = Duration::from_secs(30);

    /// The child's end of an in-process protocol pipe. Pauses are virtual time, so
    /// a case never measures host speed.
    struct ChildPipe {
        reader: BufReader<ReadHalf<DuplexStream>>,
        writer: WriteHalf<DuplexStream>,
    }

    impl ChildPipe {
        fn new(stream: DuplexStream) -> Self {
            let (reader, writer) = tokio::io::split(stream);
            Self {
                reader: BufReader::new(reader),
                writer,
            }
        }

        /// Read the request line the bridge writes before it reads a response.
        async fn next_request(&mut self) {
            let mut line = String::new();
            self.reader
                .read_line(&mut line)
                .await
                .expect("read request line");
            assert!(
                line.ends_with('\n') && line.contains("\"command\""),
                "the bridge must send one JSON request line: {line:?}"
            );
        }

        /// Send one protocol line. A case may stop reading before its script ends,
        /// which is not a failure of the code under test.
        async fn send(&mut self, message: &str) {
            let _ = self.writer.write_all(message.as_bytes()).await;
            let _ = self.writer.write_all(b"\n").await;
            let _ = self.writer.flush().await;
        }

        async fn send_raw(&mut self, bytes: &[u8]) {
            let _ = self.writer.write_all(bytes).await;
            let _ = self.writer.flush().await;
        }

        async fn pause(&mut self, elapsed: Duration) {
            tokio::time::sleep(elapsed).await;
        }
    }

    /// Both ends of the headless protocol pipe.
    fn protocol_pipe() -> (
        BufReader<ReadHalf<DuplexStream>>,
        WriteHalf<DuplexStream>,
        ChildPipe,
    ) {
        let (parent, child) = tokio::io::duplex(64 * 1024);
        let (parent_reader, parent_writer) = tokio::io::split(parent);
        (
            BufReader::new(parent_reader),
            parent_writer,
            ChildPipe::new(child),
        )
    }

    /// Drive one request over an in-process pipe, the way the bridge drives a
    /// supervised child.
    async fn request_over_pipe(
        reader: &mut BufReader<ReadHalf<DuplexStream>>,
        writer: &mut WriteHalf<DuplexStream>,
        inactivity_timeout: Duration,
        trace: &mut CommandTrace,
    ) -> Result<Value, HeadlessError> {
        exchange_until_response(
            reader,
            writer,
            None,
            1,
            "long-command",
            Value::Null,
            trace,
            &RwLock::new(Value::Null),
            inactivity_timeout,
        )
        .await
    }

    fn valid_state() -> Value {
        json!({
            "user_id": null,
            "vault_id": null,
            "device_id": null,
            "device_ref": null,
            "server_device_ref": null,
            "local_main": null,
            "local_head": null,
            "initial_import_confirmed": false,
            "status_label": "Checking",
            "last_error_code": null,
            "last_event_seq": 0,
            "last_applied_event_seq": 0,
            "updated_at": "2026-09-22T00:00:00.000Z"
        })
    }

    fn ready_line() -> String {
        json!({ "type": "event", "event": "ready", "state": valid_state() }).to_string()
    }

    #[test]
    fn apply_validation_reason_is_optional_and_bounded() {
        let mut state = valid_state();
        assert!(super::is_valid_state(&state));

        state["apply_validation_reason"] = json!("validation_rejected");
        assert!(super::is_valid_state(&state));
        assert_eq!(
            super::redact_state(&state)["apply_validation_reason"],
            "validation_rejected"
        );

        state["apply_validation_reason"] = Value::Null;
        assert!(super::is_valid_state(&state));
        for invalid in [json!(""), json!("x".repeat(129)), json!(7), json!({})] {
            state["apply_validation_reason"] = invalid;
            assert!(!super::is_valid_state(&state));
        }

        state
            .as_object_mut()
            .unwrap()
            .remove("apply_validation_reason");
        state["unknown_internal_field"] = json!(true);
        assert!(!super::is_valid_state(&state));
    }

    #[test]
    fn repeated_process_failures_back_off_and_open_the_circuit() {
        let config = ClientConfig {
            restart_max_failures: 3,
            restart_base_backoff_seconds: 2,
            restart_max_backoff_seconds: 30,
            ..ClientConfig::default()
        };
        let mut runtime = HeadlessRuntimeState::default();
        let start = Instant::now();
        let error = HeadlessError::Exited {
            pid: Some(42),
            code: None,
            signal: Some(9),
        };

        assert_eq!(
            register_failure(&mut runtime, &config, &error, start),
            Some(Duration::from_secs(2))
        );
        assert_eq!(
            register_failure(
                &mut runtime,
                &config,
                &error,
                start + Duration::from_secs(1),
            ),
            Some(Duration::from_secs(4))
        );
        assert_eq!(
            register_failure(
                &mut runtime,
                &config,
                &error,
                start + Duration::from_secs(2),
            ),
            None
        );
        assert!(runtime.circuit_open);
        assert_eq!(runtime.unexpected_exits, 1);
        assert_eq!(runtime.last_exit_signal, Some(9));
    }

    #[test]
    fn business_errors_do_not_qualify_as_process_failures() {
        let error = HeadlessError::Remote {
            code: "not_paired".to_string(),
            message: "not paired".to_string(),
        };
        assert!(error.is_unpaired());
        assert!(!error.is_process_failure());
        assert!(!HeadlessError::Busy.is_process_failure());
    }

    #[test]
    fn progress_points_are_closed_and_accept_known_sync_phases() {
        assert!(is_valid_progress_event(
            &json!({"type":"event","event":"progress","status":"Scanning","diagnosticPoint":"directory_inventory"})
        ));
        assert!(!is_valid_progress_event(
            &json!({"type":"event","event":"progress","status":"Scanning","diagnosticPoint":"Checking /private/path"})
        ));
    }

    // Regression: a command that keeps reporting progress must never be read as
    // hung, so every progress line renews the inactivity window. The clock is
    // virtual: the child's pauses are shorter than the window by construction.
    #[tokio::test(start_paused = true)]
    async fn progress_events_reset_request_inactivity_timeout() {
        let (mut reader, mut writer, mut child) = protocol_pipe();
        let script = tokio::spawn(async move {
            child.next_request().await;
            child.pause(PROGRESS_PAUSE).await;
            child
                .send(r#"{"type":"event","event":"progress","status":"one","diagnosticPoint":"sync_download"}"#)
                .await;
            child.pause(PROGRESS_PAUSE).await;
            child
                .send(r#"{"type":"event","event":"progress","status":"two","diagnosticPoint":"sync_download"}"#)
                .await;
            child.pause(PROGRESS_PAUSE).await;
            child
                .send(r#"{"type":"event","event":"progress","status":"three","diagnosticPoint":"upload_finalize"}"#)
                .await;
            child
                .send(r#"{"type":"response","id":1,"ok":true,"result":{"status":"done"}}"#)
                .await;
        });
        let started = tokio::time::Instant::now();
        let mut trace = CommandTrace::new();
        let result = request_over_pipe(&mut reader, &mut writer, REQUEST_WINDOW, &mut trace)
            .await
            .expect("progress should keep the request alive");
        script.await.expect("scripted child task");

        assert_eq!(result, json!({ "status": "done" }));
        let points: Vec<&str> = trace
            .checkpoints
            .iter()
            .map(|(point, _)| point.as_str())
            .collect();
        assert_eq!(points, ["sync_download", "upload_finalize"]);
        assert!(
            started.elapsed() > REQUEST_WINDOW,
            "the exchange must outlive one window, so each line renewed it: elapsed={:?}",
            started.elapsed()
        );
    }

    #[test]
    fn command_trace_is_bounded_and_collapses_repeated_points() {
        let mut trace = CommandTrace::new();
        trace.record("local_snapshot");
        trace.record("local_snapshot");
        for index in 0..MAX_TRACED_CHECKPOINTS + 3 {
            trace.record(if index % 2 == 0 {
                "sync_download"
            } else {
                "upload_prepare"
            });
        }

        assert_eq!(trace.checkpoints.len(), MAX_TRACED_CHECKPOINTS);
        assert_eq!(trace.checkpoints[0].0, "local_snapshot");
        assert_eq!(trace.omitted, 4);
        assert!(trace.summary().starts_with("local_snapshot@"));
        assert!(trace.summary().ends_with(" (+4 more)"));
    }

    #[tokio::test(start_paused = true)]
    async fn silent_request_exceeds_inactivity_timeout() {
        let (mut reader, mut writer, mut child) = protocol_pipe();
        let _script = tokio::spawn(async move {
            child.next_request().await;
            child.pause(SILENCE).await;
            child
                .send(r#"{"type":"response","id":1,"ok":true,"result":null}"#)
                .await;
        });
        let error = request_over_pipe(
            &mut reader,
            &mut writer,
            Duration::from_millis(25),
            &mut CommandTrace::new(),
        )
        .await
        .expect_err("silence should time out");

        assert!(matches!(error, HeadlessError::Timeout));
    }

    #[tokio::test(start_paused = true)]
    async fn invalid_protocol_traffic_fails_instead_of_renewing_activity() {
        let (mut reader, mut writer, mut child) = protocol_pipe();
        let _script = tokio::spawn(async move {
            child.next_request().await;
            child.send("{}").await;
            child.pause(SILENCE).await;
        });
        let error = request_over_pipe(
            &mut reader,
            &mut writer,
            REQUEST_WINDOW,
            &mut CommandTrace::new(),
        )
        .await
        .expect_err("unknown messages must fail the protocol");

        assert!(matches!(error, HeadlessError::Protocol(_)));
    }

    #[tokio::test]
    async fn malformed_recognized_messages_fail_the_protocol() {
        for message in [
            r#"{"type":"event","event":"state","state":{}}"#,
            r#"{"type":"event","event":"state","state":{"user_id":null,"vault_id":null,"device_id":null,"device_ref":null,"server_device_ref":null,"local_main":null,"local_head":null,"initial_import_confirmed":false,"status_label":"Checking","last_error_code":null,"last_event_seq":0,"last_applied_event_seq":0,"updated_at":"2026-01-01T00:00:00.000Z","extra":"payload"}}"#,
            r#"{"type":"event","event":"progress","status":"active","diagnosticPoint":"sync","extra":"payload"}"#,
            r#"{"type":"response","id":1,"ok":true}"#,
        ] {
            let (mut reader, mut writer, mut child) = protocol_pipe();
            let script = tokio::spawn(async move {
                child.next_request().await;
                child.send(message).await;
            });
            let error = request_over_pipe(
                &mut reader,
                &mut writer,
                Duration::from_millis(250),
                &mut CommandTrace::new(),
            )
            .await
            .expect_err("malformed recognized traffic must fail");
            assert!(matches!(error, HeadlessError::Protocol(_)), "{message}");
            script.await.expect("scripted child task");
        }
    }

    #[tokio::test]
    async fn unterminated_response_at_eof_fails_closed() {
        let (mut reader, mut writer, mut child) = protocol_pipe();
        let script = tokio::spawn(async move {
            child.next_request().await;
            child
                .send_raw(br#"{"type":"response","id":1,"ok":true,"result":null}"#)
                .await;
        });
        let error = request_over_pipe(
            &mut reader,
            &mut writer,
            Duration::from_secs(1),
            &mut CommandTrace::new(),
        )
        .await
        .expect_err("unterminated output must not complete a request");
        script.await.expect("scripted child task");
        assert!(matches!(error, HeadlessError::Protocol(_)));
    }

    #[tokio::test(start_paused = true)]
    async fn oversized_stdout_frame_fails_before_unbounded_accumulation() {
        let (mut reader, mut writer, mut child) = protocol_pipe();
        let _script = tokio::spawn(async move {
            child.next_request().await;
            child
                .send_raw(&vec![b'x'; MAX_HEADLESS_MESSAGE_BYTES + 1])
                .await;
            child.pause(SILENCE).await;
        });
        let error = request_over_pipe(
            &mut reader,
            &mut writer,
            Duration::from_secs(2),
            &mut CommandTrace::new(),
        )
        .await
        .expect_err("oversized child frames must fail");
        assert!(matches!(error, HeadlessError::Protocol(_)));
    }

    // Startup readiness has its own budget, so a child that prints `ready`
    // after the request window still starts.
    #[tokio::test]
    async fn startup_readiness_uses_its_own_budget_beyond_the_request_window() {
        let directory = tempdir().expect("temporary script directory");
        let script_path = directory.path().join("slow-ready.sh");
        write(
            &script_path,
            format!(
                r#"sleep 2
printf '%s\n' '{ready}'
sleep 5
"#,
                ready = ready_line()
            ),
        )
        .expect("write slow ready script");
        let config = ClientConfig {
            headless_command: format!("sh {}", script_path.display()),
            vault_dir: directory.path().join("vault").display().to_string(),
            request_inactivity_timeout_seconds: 1,
            headless_startup_timeout_seconds: Some(STARTUP_HANG_GUARD_SECONDS),
            ..ClientConfig::default()
        };
        let client = tokio::time::timeout(HANG_GUARD, HeadlessClient::spawn(&config))
            .await
            .expect("spawn under the hang guard")
            .expect("startup readiness must outlive the request inactivity window");
        assert!(client.is_available());
    }

    #[tokio::test(start_paused = true)]
    async fn startup_progress_resets_the_inactivity_timeout() {
        let (mut reader, _parent_writer, mut child) = protocol_pipe();
        let ready = ready_line();
        let script = tokio::spawn(async move {
            for status in ["recovering one", "recovering two"] {
                child.pause(PROGRESS_PAUSE).await;
                child
                    .send(&format!(
                        r#"{{"type":"event","event":"progress","status":"{status}","diagnosticPoint":"startup_recovery"}}"#
                    ))
                    .await;
            }
            child.pause(PROGRESS_PAUSE).await;
            child.send(&ready).await;
        });
        let started = tokio::time::Instant::now();
        let state = read_event_on(&mut reader, None, "ready", REQUEST_WINDOW)
            .await
            .expect("startup progress should keep the child alive");
        script.await.expect("scripted child task");

        assert_eq!(state, valid_state());
        assert!(
            started.elapsed() > REQUEST_WINDOW,
            "startup must outlive one window, so each line renewed it: elapsed={:?}",
            started.elapsed()
        );
    }

    #[tokio::test(start_paused = true)]
    async fn startup_silence_exceeds_the_inactivity_timeout() {
        let (mut reader, _parent_writer, mut child) = protocol_pipe();
        let ready = ready_line();
        let _script = tokio::spawn(async move {
            child.pause(SILENCE).await;
            child.send(&ready).await;
        });
        let error = read_event_on(&mut reader, None, "ready", REQUEST_WINDOW)
            .await
            .expect_err("a startup gap above the window must fail the child");

        assert!(matches!(error, HeadlessError::Timeout));
    }

    #[tokio::test]
    async fn supervised_timeout_quarantines_and_restart_recovers() {
        let directory = tempdir().expect("temporary script directory");
        let script_path = directory.path().join("restart.sh");
        let counter_path = directory.path().join("started");
        write(
            &script_path,
            format!(
                r#"if [ ! -f '{counter}' ]; then
  : > '{counter}'
  printf '%s\n' '{ready}'
  read -r _
  sleep 5
else
  printf '%s\n' '{ready}'
  read -r _
  printf '%s\n' '{{"type":"response","id":2,"ok":true,"result":{{"status":"recovered"}}}}'
fi
"#,
                counter = counter_path.display(),
                ready = ready_line()
            ),
        )
        .expect("write restart script");
        let config = ClientConfig {
            headless_command: format!("sh {}", script_path.display()),
            vault_dir: directory.path().join("vault").display().to_string(),
            request_inactivity_timeout_seconds: 1,
            headless_startup_timeout_seconds: Some(STARTUP_HANG_GUARD_SECONDS),
            ..ClientConfig::default()
        };
        let client = HeadlessClient::spawn(&config).await.expect("spawn client");

        let error = client
            .request("long-command", Value::Null)
            .await
            .expect_err("silent child should time out");
        assert!(matches!(error, HeadlessError::Timeout));
        assert!(!client.runtime_status().up);

        client.restart().await.expect("restart quarantined child");
        let result = client
            .request("long-command", Value::Null)
            .await
            .expect("replacement child should answer");
        assert_eq!(result, json!({ "status": "recovered" }));
        assert_eq!(client.runtime_status().restart_count, 1);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn restart_terminates_owned_descendants_and_failed_startup_releases_lock() {
        let directory = tempdir().expect("temporary process-group directory");
        let script_path = directory.path().join("process-group.sh");
        let counter_path = directory.path().join("launch-count");
        let child_pid_path = directory.path().join("descendant.pid");
        let vault_dir = directory.path().join("vault");
        write(
            &script_path,
            format!(
                r#"count=$(cat '{counter}' 2>/dev/null || echo 0)
count=$((count + 1))
printf '%s' "$count" > '{counter}'
(sleep 60) &
echo $! > '{pid}'
if [ "$count" -eq 2 ]; then sleep 60; fi
printf '%s\n' '{ready}'
while read -r request; do printf '%s\n' '{{"type":"response","id":1,"ok":true,"result":{{"status":"ok"}}}}'; done
"#,
                counter = counter_path.display(),
                pid = child_pid_path.display(),
                ready = ready_line()
            ),
        )
        .expect("write process-group script");
        let config = ClientConfig {
            headless_command: format!("sh {}", script_path.display()),
            vault_dir: vault_dir.display().to_string(),
            request_inactivity_timeout_seconds: 1,
            // This case deliberately expects the second child's startup to time out.
            headless_startup_timeout_seconds: Some(1),
            ..ClientConfig::default()
        };
        let client = HeadlessClient::spawn(&config)
            .await
            .expect("spawn managed process");
        let first_descendant: u32 = std::fs::read_to_string(&child_pid_path)
            .expect("read first descendant PID")
            .trim()
            .parse()
            .expect("parse PID");
        assert_ne!(
            std::process::Command::new("flock")
                .args([
                    "--exclusive",
                    "--nonblock",
                    &vault_dir
                        .join(".obts/headless-owner.lock")
                        .display()
                        .to_string(),
                    "true"
                ])
                .status()
                .unwrap()
                .code(),
            Some(0)
        );

        assert!(matches!(
            client.restart().await,
            Err(HeadlessError::Timeout)
        ));
        wait_until_process_exits(first_descendant).await;
        assert_eq!(
            std::process::Command::new("flock")
                .args([
                    "--exclusive",
                    "--nonblock",
                    &vault_dir
                        .join(".obts/headless-owner.lock")
                        .display()
                        .to_string(),
                    "true"
                ])
                .status()
                .unwrap()
                .code(),
            Some(0),
            "failed startup must release the managed lock before another launch"
        );

        client
            .restart()
            .await
            .expect("restart after failed startup");
        wait_until_process_exits(first_descendant).await;
    }

    /// Wait for a signalled descendant to be gone. Delivery and reaping are
    /// asynchronous, so a single `/proc` sample would decide on scheduling.
    #[cfg(target_os = "linux")]
    async fn wait_until_process_exits(pid: u32) {
        tokio::time::timeout(HANG_GUARD, async {
            while process_is_running(pid) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("an owned descendant must be terminated");
    }

    #[cfg(target_os = "linux")]
    fn process_is_running(pid: u32) -> bool {
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
            return false;
        };
        !stat
            .split_whitespace()
            .nth(2)
            .is_some_and(|state| state == "Z")
    }

    #[tokio::test]
    async fn read_index_delta_reassembles_bounded_pages() {
        let directory = tempdir().expect("temporary script directory");
        let script_path = directory.path().join("paged-index.sh");
        write(
            &script_path,
            format!(
                r#"printf '%s\n' '{ready}'
read -r _
printf '%s\n' '{{"type":"response","id":1,"ok":true,"result":{{"head":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","base":null,"mode":"rebuild","files":[{{"path":"one.md","oid":"1111111111111111111111111111111111111111"}}],"changes":[],"next_cursor":1,"total_files":2,"total_changes":0}}}}'
read -r _
printf '%s\n' '{{"type":"response","id":2,"ok":true,"result":{{"head":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","base":null,"mode":"rebuild","files":[{{"path":"two.md","oid":"2222222222222222222222222222222222222222"}}],"changes":[],"next_cursor":null,"total_files":2,"total_changes":0}}}}'
sleep 5
"#,
                ready = ready_line()
            ),
        )
        .expect("write paged index script");
        let config = ClientConfig {
            headless_command: format!("sh {}", script_path.display()),
            vault_dir: directory.path().join("vault").display().to_string(),
            ..ClientConfig::default()
        };
        let client = HeadlessClient::spawn(&config).await.expect("spawn client");
        let mut guard = client.lock_filesystem().await.expect("filesystem lock");

        let delta = guard
            .read_index_delta(&client, None)
            .await
            .expect("reassemble pages");

        assert_eq!(delta.files.len(), 2);
        assert_eq!(delta.files[0].path, "one.md");
        assert_eq!(delta.files[1].path, "two.md");
    }

    #[tokio::test]
    async fn circuit_recovers_automatically_after_cooldown() {
        let directory = tempdir().expect("temporary script directory");
        let script_path = directory.path().join("circuit-recovery.sh");
        let counter_path = directory.path().join("starts");
        write(
            &script_path,
            format!(
                r#"if [ ! -f '{counter}' ]; then
  : > '{counter}'
  echo 0 > '{counter}'
fi
N=$(( $(cat '{counter}') + 1 ))
echo "$N" > '{counter}'
printf '%s\n' '{ready}'
read -r request
ID=$(printf '%s' "$request" | sed 's/.*"id":\([0-9]*\).*/\1/')
printf '%s\n' "{{\"type\":\"response\",\"id\":$ID,\"ok\":true,\"result\":{{\"applied\":false,\"local_head\":null}}}}"
if [ "$N" -lt 4 ]; then
  exit 0
fi
sleep 5
"#,
                counter = counter_path.display(),
                ready = ready_line()
            ),
        )
        .expect("write circuit recovery script");
        let vault_dir = directory.path().join("vault");
        std::fs::create_dir_all(&vault_dir).expect("create vault directory");
        let config = ClientConfig {
            headless_command: format!("sh {}", script_path.display()),
            vault_dir: vault_dir.display().to_string(),
            request_inactivity_timeout_seconds: 1,
            headless_startup_timeout_seconds: Some(STARTUP_HANG_GUARD_SECONDS),
            restart_failure_window_seconds: 900,
            restart_max_failures: 3,
            restart_base_backoff_seconds: 1,
            restart_max_backoff_seconds: 1,
            restart_recovery_cooldown_seconds: 1,
            ..ClientConfig::default()
        };
        let client = HeadlessClient::spawn(&config).await.expect("spawn client");
        let filesystem = Arc::new(FilesystemSource::new(&vault_dir).expect("filesystem source"));
        let maintenance = spawn_maintenance(client.clone(), filesystem, Duration::from_millis(25));
        let recovered = tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                if client.runtime_status().up && client.runtime_status().recovery_attempts >= 1 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await;
        maintenance.abort();

        assert!(recovered.is_ok(), "circuit did not recover automatically");
        let status = client.runtime_status();
        assert!(status.up);
        assert!(!status.circuit_open);
        assert!(status.recovery_attempts >= 1);
    }

    #[tokio::test]
    async fn maintenance_supervisor_restarts_a_quarantined_child() {
        let directory = tempdir().expect("temporary script directory");
        let script_path = directory.path().join("automatic-restart.sh");
        let counter_path = directory.path().join("started");
        write(
            &script_path,
            format!(
                r#"if [ ! -f '{counter}' ]; then
  : > '{counter}'
  printf '%s\n' '{ready}'
  read -r _
  sleep 5
else
  printf '%s\n' '{ready}'
  read -r _
  printf '%s\n' '{{"type":"response","id":2,"ok":true,"result":{{"applied":false,"local_head":null}}}}'
  sleep 5
fi
"#,
                counter = counter_path.display(),
                ready = ready_line()
            ),
        )
        .expect("write automatic restart script");
        let vault_dir = directory.path().join("vault");
        std::fs::create_dir_all(&vault_dir).expect("create vault directory");
        let config = ClientConfig {
            headless_command: format!("sh {}", script_path.display()),
            vault_dir: vault_dir.display().to_string(),
            request_inactivity_timeout_seconds: 1,
            headless_startup_timeout_seconds: Some(STARTUP_HANG_GUARD_SECONDS),
            restart_base_backoff_seconds: 1,
            restart_max_backoff_seconds: 1,
            ..ClientConfig::default()
        };
        let client = HeadlessClient::spawn(&config).await.expect("spawn client");
        let filesystem = Arc::new(FilesystemSource::new(&vault_dir).expect("filesystem source"));
        let maintenance = spawn_maintenance(client.clone(), filesystem, Duration::from_millis(10));
        let observed = tokio::time::timeout(HANG_GUARD, async {
            while client.runtime_status().restart_count == 0 {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await;
        maintenance.abort();

        assert!(
            observed.is_ok(),
            "maintenance supervisor did not restart the child"
        );
        assert!(client.runtime_status().up);
    }

    #[tokio::test]
    async fn cancelled_request_quarantines_and_restart_recovers() {
        let directory = tempdir().expect("temporary script directory");
        let script_path = directory.path().join("cancel-restart.sh");
        let counter_path = directory.path().join("started");
        write(
            &script_path,
            format!(
                r#"if [ ! -f '{counter}' ]; then
  : > '{counter}'
  printf '%s\n' '{ready}'
  read -r _
  sleep 5
else
  printf '%s\n' '{ready}'
  read -r _
  printf '%s\n' '{{"type":"response","id":2,"ok":true,"result":{{"status":"recovered"}}}}'
fi
"#,
                counter = counter_path.display(),
                ready = ready_line()
            ),
        )
        .expect("write cancellation script");
        let config = ClientConfig {
            headless_command: format!("sh {}", script_path.display()),
            vault_dir: directory.path().join("vault").display().to_string(),
            request_inactivity_timeout_seconds: 5,
            headless_startup_timeout_seconds: Some(STARTUP_HANG_GUARD_SECONDS),
            ..ClientConfig::default()
        };
        let client = HeadlessClient::spawn(&config).await.expect("spawn client");
        let request_client = client.clone();
        let request =
            tokio::spawn(async move { request_client.request("long-command", Value::Null).await });
        // Cancelling only quarantines a request that already owns the filesystem.
        tokio::time::timeout(HANG_GUARD, async {
            while !client.filesystem_busy() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the request should own the filesystem before it is cancelled");
        request.abort();
        let _ = request.await;

        assert!(!client.runtime_status().up);
        let quarantined = client
            .request("long-command", Value::Null)
            .await
            .expect_err("quarantined child must reject requests before restart");
        assert!(matches!(quarantined, HeadlessError::Unavailable));
        client.restart().await.expect("restart cancelled child");
        let result = client
            .request("long-command", Value::Null)
            .await
            .expect("replacement child should answer");
        assert_eq!(result, json!({ "status": "recovered" }));
    }

    // Regression for OBTS issue #35: a Bridge write used to run `sync-once`
    // inline while its HTTP caller waited, so a client timeout cancelled the
    // request mid-synchronization and the cancellation guard killed the child.
    #[tokio::test]
    async fn local_change_notification_records_the_hint_without_an_inline_sync() {
        let directory = tempdir().expect("temporary script directory");
        let second_command = directory.path().join("second-command");
        let client = super::test_support::spawn_scripted_client(
            directory.path(),
            true,
            &format!(
                r#"read -r request
case "$request" in
  *'"command":"record-local-change"'*)
    printf '%s\n' '{{"type":"response","id":1,"ok":true,"result":{{"status":"recorded"}}}}' ;;
  *) exit 3 ;;
esac
read -r request
printf '%s\n' "$request" > '{second}'
sleep 5"#,
                second = second_command.display()
            ),
            5,
        )
        .await;

        let mut guard = client.lock_filesystem().await.expect("filesystem lock");
        let notified =
            tokio::time::timeout(HANG_GUARD, guard.notify_local_change(&client, "Note.md")).await;
        drop(guard);

        let recorded = notified
            .expect("the write path must not wait for a synchronization round")
            .expect("the local change hint should be recorded");
        assert_eq!(recorded, json!({ "status": "recorded" }));
        assert!(
            client.runtime_status().up,
            "recording a write must not quarantine the child"
        );
        assert!(
            !second_command.exists(),
            "the write path must leave synchronization to the maintenance supervisor"
        );
    }

    // A batch must reach the child as one `queue-local-changes` message with
    // its paths, rename pairs, folder flag and commit trailers, so one capture
    // cycle sees the whole batch and one commit carries its trailers.
    #[tokio::test]
    async fn batch_local_changes_are_queued_as_one_message() {
        let directory = tempdir().expect("temporary script directory");
        let captured = directory.path().join("queue-local-changes");
        let client = super::test_support::spawn_scripted_client(
            directory.path(),
            true,
            &format!(
                r#"read -r request
printf '%s' "$request" > '{captured}'
printf '%s\n' '{{"type":"response","id":1,"ok":true,"result":{{"status":"queued_local","paths":2,"rename_pairs":1,"directory_intents":1,"commit_trailers":2}}}}'
sleep 5"#,
                captured = captured.display()
            ),
            5,
        )
        .await;

        let hint = LocalChangesHint {
            paths: vec!["Notes/Inbox/Note.md".to_string()],
            rename_pairs: vec![LocalRenamePair {
                source_path: "Notes/Old.md".to_string(),
                destination_path: "Notes/Inbox/Old.md".to_string(),
            }],
            directories_changed: true,
            commit_trailers: vec![
                CommitTrailer {
                    key: "Obts-Origin".to_string(),
                    value: "bridge batch".to_string(),
                },
                CommitTrailer {
                    key: "Obts-Batch".to_string(),
                    value: "batch-0001".to_string(),
                },
            ],
        };
        let mut guard = client.lock_filesystem().await.expect("filesystem lock");
        let recorded = tokio::time::timeout(HANG_GUARD, guard.notify_local_changes(&client, &hint))
            .await
            .expect("queueing a batch must not wait for a synchronization round")
            .expect("the batch hint should be queued");
        drop(guard);

        assert_eq!(recorded["status"], json!("queued_local"));
        let message: Value =
            serde_json::from_str(&std::fs::read_to_string(&captured).expect("captured request"))
                .expect("captured request is JSON");
        assert_eq!(message["command"], json!("queue-local-changes"));
        assert_eq!(message["paths"], json!(["Notes/Inbox/Note.md"]));
        assert_eq!(
            message["rename_pairs"],
            json!([{
                "source_path": "Notes/Old.md",
                "destination_path": "Notes/Inbox/Old.md"
            }])
        );
        assert_eq!(message["directories_changed"], json!(true));
        assert_eq!(
            message["commit_trailers"],
            json!([
                {"key": "Obts-Origin", "value": "bridge batch"},
                {"key": "Obts-Batch", "value": "batch-0001"}
            ])
        );
        assert!(client.runtime_status().up);
    }

    #[test]
    fn batch_local_changes_reject_unsafe_commit_trailers() {
        let base = LocalChangesHint {
            paths: vec!["Note.md".to_string()],
            ..LocalChangesHint::default()
        };
        for trailers in [
            vec![CommitTrailer {
                key: "Obts-Batch".to_string(),
                value: "two\nlines".to_string(),
            }],
            vec![CommitTrailer {
                key: "Obts-Batch".to_string(),
                value: " padded ".to_string(),
            }],
            vec![CommitTrailer {
                key: String::new(),
                value: "batch-1".to_string(),
            }],
            vec![CommitTrailer {
                key: "Obts Batch".to_string(),
                value: "batch-1".to_string(),
            }],
            vec![CommitTrailer {
                key: "Obts-Batch".to_string(),
                value: "x".repeat(201),
            }],
        ] {
            let hint = LocalChangesHint {
                commit_trailers: trailers.clone(),
                ..base.clone()
            };
            assert!(
                matches!(hint.validate(), Err(HeadlessError::Command(_))),
                "{trailers:?} must be refused"
            );
        }
        let empty_path = LocalChangesHint {
            paths: vec![String::new()],
            ..LocalChangesHint::default()
        };
        assert!(matches!(
            empty_path.validate(),
            Err(HeadlessError::Command(_))
        ));
        assert!(base.validate().is_ok());
    }

    #[test]
    fn a_hint_the_client_cannot_read_as_one_line_is_refused() {
        let path = format!("Notes/{}.md", "x".repeat(200));
        let fits = LocalChangesHint {
            paths: vec![path.clone(); 4000],
            ..LocalChangesHint::default()
        };
        assert!(fits.fits_one_message());
        assert!(fits.validate().is_ok());
        assert!(fits.request_bytes() > 4000 * path.len());

        let too_long = LocalChangesHint {
            paths: vec![path; 6000],
            ..LocalChangesHint::default()
        };
        assert!(!too_long.fits_one_message());
        assert!(matches!(
            too_long.validate(),
            Err(HeadlessError::Command(message)) if message.contains("headless message limit")
        ));
    }

    // Regression for OBTS issue #36: quarantining or restarting the child must
    // not make a paired device look unpaired.
    #[tokio::test]
    async fn quarantined_child_keeps_its_last_known_pairing() {
        let directory = tempdir().expect("temporary script directory");
        let client = super::test_support::spawn_scripted_client(
            directory.path(),
            true,
            "read -r _\nsleep 5",
            1,
        )
        .await;
        assert!(client.is_paired());
        assert!(client.is_available());

        super::test_support::quarantine_by_timeout(&client).await;

        assert!(client.is_paired(), "quarantine is not unpairing");
        assert!(!client.is_available());
    }

    #[tokio::test]
    async fn admission_timeout_and_cancel_do_not_quarantine_healthy_owner() {
        let directory = tempdir().unwrap();
        let client = super::test_support::spawn_scripted_client(
            directory.path(),
            true,
            "while read -r _; do :; done",
            1,
        )
        .await;
        let held = client.lock_filesystem().await.unwrap();
        let error = client
            .lock_foreground_write_until(tokio::time::Instant::now() + Duration::from_millis(50))
            .await
            .err()
            .expect("bounded wait must expire");
        assert!(matches!(error, HeadlessError::Busy));
        assert!(client.is_available());
        let started = Arc::new(tokio::sync::Notify::new());
        let waiting_client = client.clone();
        let wait_started = started.clone();
        let waiting = tokio::spawn(async move {
            wait_started.notify_one();
            waiting_client.lock_foreground_write().await.is_ok()
        });
        started.notified().await;
        // The waiter runs while the guard is held, so it cannot have completed.
        assert!(!waiting.is_finished());
        waiting.abort();
        assert!(waiting.await.unwrap_err().is_cancelled());
        assert!(client.is_available());
        drop(held);
        assert!(client.lock_foreground_write().await.is_ok());
    }

    #[tokio::test]
    async fn paused_circuit_errors_and_status_share_supervisor_cooldown() {
        let directory = tempdir().unwrap();
        let client = super::test_support::spawn_scripted_client(
            directory.path(),
            true,
            "while read -r _; do :; done",
            1,
        )
        .await;
        super::test_support::pause_circuit(&client);
        let status = client.runtime_status();
        assert!(status.retry_after_seconds.is_some());
        assert!(status.retry_after_seconds.unwrap() <= 300);
        let error = client.lock_foreground_write().await.err().unwrap();
        assert!(
            matches!(error, HeadlessError::CircuitPaused { retry_after_seconds } if Some(retry_after_seconds) == status.retry_after_seconds)
        );
        assert!(client.is_paired());
        assert!(!client.is_available());
    }

    #[tokio::test]
    async fn unpaired_child_reports_unpaired_while_available() {
        let directory = tempdir().expect("temporary script directory");
        let client = super::test_support::spawn_scripted_client(
            directory.path(),
            false,
            "read -r _\nsleep 5",
            1,
        )
        .await;

        assert!(client.is_available());
        assert!(!client.is_paired());
    }
}
