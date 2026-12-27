# Safety Contract

## OBTS-SAF-001: Captured Local Versions Remain Recoverable

Once OBTS acknowledges a coherent local-content version as captured, that exact version remains recoverable from at least one discoverable preservation root until the owner explicitly authorizes its deletion.

Preservation roots are:

- the visible local file or directory state;
- reachable local Git state under `.obts/git`;
- a complete, checksum-verifiable recovery bundle;
- a durable received or processing server proposal;
- a protected server device, conflict, recovery, or canonical-history ref.

Recoverability requires content bytes plus enough path, identity, and provenance information to restore the version. A status label, unverified manifest, commit ID without reachable objects, or metadata row without its Git state is not a preservation root.

## Capture Boundary

A filesystem watcher event is not capture. A version is captured only after OBTS has:

1. flushed relevant editor buffers when the host permits it;
2. obtained one coherent local snapshot;
3. durably published that snapshot as reachable local Git or complete recovery evidence; and
4. persisted enough coordination state to discover it after restart.

Edits that exist only in an application buffer before the capture boundary are outside this guarantee. Total loss of the only device before any off-device preservation root exists is also outside the synchronization guarantee and belongs to independent backup risk.

## Derived Safety Properties

### OBTS-SAF-002: Destructive Apply Requires Recovery

Before overwriting, deleting, renaming, rebuilding, or replacing syncable local content, OBTS must publish complete recovery evidence for every affected captured local version. Failure to create or verify that evidence blocks the operation.

Immediately before each mutation, OBTS revalidates the affected path identity inside the same adapter-gate critical section as the mutation (OBTS-PER-GATE-001). An unexpected local edit is never a reason to block setup or sync: the client preserves the latest visible bytes, defers only target mutations whose paths or hierarchy overlap that edit, and completes the apply of independent server state. This remains true for repeated edits during file application, snapshot capture, recovery-bundle publication, and local proposal creation; completion never waits for a user-idle window. An edit after a captured snapshot remains visible and creates a durable follow-up scan/capture obligation. Local/server divergence is submitted through the ordinary proposal protocol for server-side integration or conflict handling; the client does not choose a semantic winner or surface a local-edit safety block. This guarantee concerns persisted vault changes; unsaved editor-buffer loss before the capture boundary remains outside OBTS-SAF-001.

#### Writer Boundary And Named Residuals

The compare/mutate exclusion guarantee covers writers using the mutating methods of the same application's `vault.adapter` instance, including editor autosave, Obsidian core and other plugins. The shared headless adapter uses the same gate; the Bridge's Rust writer retains its separate headless/filesystem guard. A gate excludes storage interleaving, not stale editor-buffer authorship: local work authored on pre-apply M0 must retain that proposal base through server settlement (OBTS-SYNC-STALE-001). It must never silently replace canonical target C as a fresh C-based fast-forward. Unknown authorship uses the oldest provable unsettled base; known fresh changes remain a separate cohort. A forced flush skips an open view whose text is byte-identical to its path at an unsettled horizon base: the view has not reloaded the applied target and authored nothing on that base, whose bytes stay preserved there. Writing it back would only revert the target and re-propose the base bytes after every apply while the view stays open.

Named residuals, not claims of all-writer atomicity:

- **ExternalWriter:** Git, filesystem tools, other editors and other processes bypass the same-instance adapter gate. Final checks and native exclusive creation are best-effort against them; a write at the compare/mutate seam can still be lost.
- **AdapterBypass:** pre-captured adapter functions, `adapter.fs` and private helpers bypass installed wrappers. Installation drains already-admitted adapter work; it cannot intercept later direct use of captured functions.
- **WatchdogContinuation:** the desktop adapter's 60-second watchdog may reject a Promise while its filesystem operation continues, outliving the gate's rejection/release boundary.
- **UnobservableOrUnverifiedHost:** same-size, same-rounded-mtime writes can emit no modify event; durable provenance does not prove event completeness. Android native filesystem and iOS behavior were not source-verified and require real-device evidence. Unsaved buffers remain outside capture; the finite post-apply horizon cannot prove that every old buffer reloaded.

**LegacyQueuedBase** is the upgrade residual: already-queued C-parent proposals without recorded authoring provenance retain legacy behavior. Never invent their base or relabel C as the original authoring base. Legacy apply journals with recorded pre-apply `local_main` use it for deferred work.

### OBTS-SAF-003: Uploaded Proposals Remain Reachable

Authentication, validation, ref movement, retry, timeout, disconnect, server restart, and merge classification must not discard valid durably received proposal bytes. Equal and covered history is idempotent, descendants may advance the protected device ref, and divergence becomes protected conflict history. Canonical `main` movement changes integration input, not whether accepted bytes remain preserved.

### OBTS-SAF-004: Git And Directory Outcomes Are Atomic

A proposal's Git content and causal explicit-directory outcome are accepted or conflicted as one canonical operation. Recovery must not expose a Git ref movement without the prepared directory, event, conflict, and acknowledgement effects required to finish it.

### OBTS-SAF-005: Restart Rolls Forward Or Blocks

After process termination or inconsistent durable state, startup may resume idempotently, roll forward an already-committed durable transition, or block with preserved recovery evidence. It must not infer completion from an incomplete phase, choose a semantic winner, move refs backward, or clear the last preservation root.

### OBTS-SAF-006: Physical Directory Deletion Is Non-Recursive And Identity-Safe

Canonical directory deletion never authorizes recursive local deletion. Clients remove only pre-existing empty directories, deepest first, after identity and emptiness revalidation. New files, non-empty descendants, changed identities, or unsupported inspection block deletion or become local work.

### OBTS-SAF-007: Recovery, Restore, And Reversal Are Forward-Only

Conflict resolution, note restore, and commit revert advance canonical history through new commits or explicit durable outcomes. They do not rewrite published history or reset refs over later work.

A revert is always a forward commit, never a ref reset: the reverted commit becomes a parent of the new main, so the reverted tree and every later commit stay reachable. Undoing a revert is another ordinary revert (`OBTS-SYNC-REVERT-001`).

### OBTS-SAF-008: Whole-Vault Deletion Is Durable, Scoped, And Forward-Only

A whole-vault deletion is a server-owned lifecycle, not a hidden-vault flag or a recursive directory tombstone. Admission closes first; the server then durably publishes deletion intent and access revocation before erasure or a successful acceptance response. Existing admitted work, including detached or late asynchronous processors and HTTP-buffer callbacks, is drained or safely rejected while the deletion barrier remains in force. Erasure is idempotent and may be partial across retries and restart. Completion is published only after every attributable server Git/history, metadata, transfer/temp, device/connection/credential, and diagnostic residue is removed and final metadata completion is durable.

The lifecycle is active or integrity-blocked -> deleting -> deleted receipt -> receipt expired. An unfinished deletion retains retry state indefinitely; only a completed receipt expires 30 days after its completion. Expiry is not reopening, recreation, or barrier release. A completed or expired target cannot return to an active state.

Deletion preserves local client files, independent Bridge filesystem/PostgreSQL state, and existing backups. It provides logical application-data deletion only; it makes no physical secure-erasure claim for storage snapshots or backup media. The server assumes one owner/process for a data directory and that prior instance subprocesses have stopped before restart recovery. Ordinary filesystem durability is assumed at its supported boundary.

### OBTS-SAF-009: Onboarding Recovery State Is Monotonic

Approved enrollment, initializing-device identity, immutable transfer target, imported chunk cursor, final transfer manifest, recovery publication, apply, and acknowledgement are separate durable boundaries. Restart resumes from the latest verified boundary and never returns a registered device to browser authorization.

A final imported transfer chunk remains represented by a complete checkpoint until the next onboarding or apply boundary is durable. Process termination, mobile suspension, request loss, canonical-main movement, or supervisor restart must not move a verified transfer cursor backward, discard the only complete manifest, require a second device registration, or repeat already completed bulk transfer merely because the response was lost.

### OBTS-SAF-010: Ignored Content Remains Local And Recoverable

A policy change cannot treat formerly synced but newly ignored visible files or directories as user-authorized deletion. All clients may continue to write ignored paths in their local vault; exclusion applies to capture and derived projection, not the local write. Such content remains visible and local-only; older captured versions remain reachable through their existing preservation roots. Pull/apply skips policy-removal writes and physical directory deletion, records that disposition in durable restart evidence, and revalidates collisions before attempting any replacement. Policy edits during scanning, upload, apply or recovery never change an in-flight attempt's or journal's meaning. An incapable old client stops before an unsafe pull, write, or acknowledgement. Canonical history, accepted proposal bytes and Bridge retained audit do not disappear when current-state projection excludes ignored content. Re-enabling a path may expose distinct local copies and must preserve them for ordinary conflict reconciliation rather than silently adopting a historical winner.

## Fault Model

Required safety analysis and testing cover:

- process termination and restart at every durable phase;
- duplicate, delayed, reordered, lost, and retried network requests or replies;
- stale main, device-ref, event, and directory baselines;
- transient and persistent Git failures;
- disk-full, permission, missing-file, truncated/corrupt-state, and failed-publication errors;
- plugin reload and foreground mobile suspension;
- concurrent local edits during scan, transfer, and apply;
- partial metadata/Git backup restore and inconsistent projections;
- changed root ignore rules during scan, immutable transfer, apply and restart, with an offline old client, conflicting local-only copies, and a Bridge write/projection race.

Explicit exclusions unless separately mitigated are malicious trusted operators, compromised live server code, simultaneous destruction of all preservation roots, undetectable hardware corruption, and unsaved editor-buffer loss before capture.

## Formalization Policy

Formal models may refine these IDs but never redefine them silently. `OBTS-FM-001` covers `OBTS-SAF-001`, `OBTS-SAF-002`, and `OBTS-SAF-005` for one client, one path, a concurrent local edit, recovery publication, apply phases, one crash, and restart. Its `PublishInitialBundle` and `PublishPostWriteBundle` actions explicitly state the complete, flushed, checksum-verifiable, atomically published storage guarantee they assume; the model does not prove that the implementation or a platform realizes that guarantee. Its `OBTSApplyJournalHeal` companion (revision 72) bounds `OBTS-PER-JOURNAL-001` for one apply, one path, and at most one candidate bundle: quarantine before the active bytes change, identity-bound reconstruction, evidence-derived phase, the no-visible-mutation retirement proof that additionally needs the window's own readable lock identity, and the fail-closed block. It assumes crash-safe publication and checksum-verified bundles; it proves neither filesystem atomicity nor adapter behavior. Its `OBTSApplyLock` companion (revision 112) bounds `OBTS-PER-LOCK-001` for two plugin instances in one mobile app process, two applies, one kill and one lost journal, with every read of evidence and the removal of the lock as separate steps. It assumes that no second program syncs the folder of a mobile app.

`OBTS-FM-002` is the accepted composed distributed refinement of `OBTS-SAF-001` through `OBTS-SAF-006` and the named synchronization, persistence, and Bridge obligations. Its exact bounds, assumptions, gates, transition mapping, and implementation-recovery regression live in `architecture/models/formal/README.md` and ADR 0008.

`OBTS-FM-003` is the accepted architecture-stage refinement of Bridge row lifecycle and ownership. Independent required rows/kinds/sizes, normal-or-singleton shape, retained shared singleton ownership, cancellation/drain, partial commit/restart/replay and completion-after-all-rows/cleanup replace the inadequate one-row-per-file abstraction. Hard input/normal-batch and ownership guarantees do not imply a numerical encoded-singleton ceiling or RSS bound. SQL/compiler, lexical equivalence, API format/order, parser behavior and production conformance require implementation/deployment evidence. See ADR 0009 and the formal trace map for corrected claims and reviewed implementation gaps.
