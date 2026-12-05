import type { DiagnosticEvent } from './diagnostics.js';

export const API_VERSION = '2026-07-12.browser-onboarding';

/**
 * The read-only view of a value. A committed metadata state is shared with readers instead of being
 * copied per request, so everything a reader receives is deeply readonly.
 */
export type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;

export type StatusLabel =
  | 'Synced'
  | 'Uploading'
  | 'Applying'
  | 'Checking'
  | 'Merging'
  | 'Ahead'
  | 'Behind'
  | 'Offline'
  | 'Conflict resolution needed'
  | 'Out of sync'
  | 'Out of sync — file exceeds upload limit'
  | 'Out of sync — upload limit exceeded'
  | 'Out of sync — local recovery required'
  | 'Out of sync — file names need repair'
  | 'Stale review'
  | 'Blocked'
  | 'Needs recovery'
  | 'Integrity failure';

export type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    request_id: string;
    details?: Record<string, unknown>;
  };
};

export type SetupRequest = {
  username: string;
  password: string;
  display_name?: string;
};

export type LoginRequest = {
  username: string;
  password: string;
};

export type LoginResponse = {
  user_id: string;
  csrf_token: string;
  recent_auth_expires_at: string;
};

export type CreateVaultRequest = {
  display_name: string;
};

export type VaultSummary = {
  vault_id: string;
  display_name: string;
  owner_user_id: string;
  current_main: string;
  status: 'active' | 'blocked_integrity' | 'deleting';
  created_at: string;
  updated_at: string;
};

export type VaultDeletionStatus = {
  vault_id: string;
  status: 'deleting' | 'deleted';
  requested_at: string;
  completed_at: string | null;
  receipt_expires_at: string | null;
  retry_at: string | null;
  error_code: 'storage_unavailable' | 'unattributed_residue' | 'metadata_unavailable' | null;
};

export type VaultDeletionListResponse = {
  deletions: VaultDeletionStatus[];
};

export type ConnectionLocalSummary = {
  has_content: boolean;
  syncable_file_count: number;
  syncable_bytes: number;
  has_detached_baseline: boolean;
};

export type CreateConnectionRequest = {
  plugin_version: string;
  device_name: string;
  local_vault_name: string;
  local_summary: ConnectionLocalSummary;
};

export type CreateConnectionResponse = {
  connection_id: string;
  connection_secret: string;
  authorization_url: string;
  verification_code: string;
  credential_salt: string;
  expires_at: string;
  poll_interval_ms: number;
};

export type ConnectionStatusResponse =
  | { status: 'pending'; expires_at: string }
  | { status: 'denied' | 'expired' }
  | {
      status: 'approved';
      selection: 'new_vault' | 'existing_vault';
      vault_id: string | null;
      vault_name: string;
      expected_main: string | null;
      expires_at: string;
    }
  | {
      status: 'consumed';
      selection: 'new_vault' | 'existing_vault';
      expected_main: string | null;
      mode: CompleteConnectionRequest['mode'];
      vault_id: string;
      vault_name: string;
      device_id: string;
    };

export type ConnectionBootstrapManifest = {
  api_version: typeof API_VERSION;
  connection_id: string;
  vault_id: string;
  vault_name: string;
  root_commit: string;
  target_main: string;
  root_ignore_oid: string | null;
  changed_paths: string[];
  target_file_sizes: Record<string, number>;
  explicit_directories: string[];
};

export type CompleteConnectionRequest = {
  mode: 'initialize' | 'use_server' | 'merge';
  expected_main: string | null;
  root_ignore_capability?: 'root-ignore-v1';
  proposal_kind?: 'new_vault_import' | 'independent_vault_merge' | 'shared_baseline_merge';
  proposal_base?: string | null;
};

export type CompleteConnectionResponse = {
  user_id: string;
  vault_id: string;
  vault_name: string;
  root_commit: string;
  current_main: string;
  device_id: string;
  device_token: string;
  device_ref: string;
  mode: CompleteConnectionRequest['mode'];
};

export type DeviceSelfResponse = {
  user_id: string;
  vault_id: string;
  device_id: string;
  device_name: string;
  device_ref: string;
  server_device_ref: string | null;
  current_main: string;
  vault_status: 'active' | 'blocked_integrity';
  status: 'paired' | 'synced' | 'ahead' | 'review_needed' | 'blocked_recovery' | 'revoked';
  last_applied_main: string | null;
  last_applied_event_seq: number;
  event_seq: number;
};

export type DeviceStatusReport = {
  plugin_version: string;
  local_status_label: string;
  local_error_code: string | null;
  local_queue_status: string | null;
  local_main: string | null;
  local_head: string | null;
  path_capabilities?: Record<string, unknown> | null;
};

export type DeviceNameResponse = {
  device_id: string;
  device_name: string;
};

export type DeviceStatusResponse = {
  status: 'ok';
  device_name: string;
  vault_status: 'active' | 'blocked_integrity';
  plugin: import('./pluginCompatibility.js').PluginCompatibility;
};

export type DiagnosticEventView = DiagnosticEvent & {
  received_at: string;
};

export type DiagnosticEventsResponse = {
  ingestion_enabled: boolean;
  retention_days: number;
  events: Array<DeepReadonly<DiagnosticEventView>>;
  next_cursor: string | null;
};

export type DirectoryIntent = {
  op: 'create' | 'delete';
  path: string;
};

export type DirectoryProposalIntent = DirectoryIntent & {
  intent_id: string;
  generation: number;
  provenance: 'legacy' | 'local_v2';
  base_main: string | null;
  base_event_seq: number;
  replaces_intent_id: string | null;
  recreated_after_delete: boolean;
  created_at: string | null;
};

export type DirectoryProposal = {
  schema_version: 2;
  proposal_id: string;
  base_main: string | null;
  base_event_seq: number;
  intents: DirectoryProposalIntent[];
};

export type DirectoryIntentAcknowledgement = {
  intent_id: string;
  generation: number;
};

export type DirectoryProposalAcknowledgement = {
  proposal_id: string;
  status: 'accepted' | 'conflicted' | 'duplicate';
  acknowledged_intents: DirectoryIntentAcknowledgement[];
};

export type RenamePair = { source_path: string; destination_path: string };

export type DevicePushManifest = {
  api_version: typeof API_VERSION;
  plugin_version?: string;
  vault_id: string;
  device_id: string;
  expected_device_ref: string | null;
  target_commit: string;
  packfile_sha256: string;
  packfile_bytes: number;
  client_known_main: string | null;
  root_ignore_capability?: 'root-ignore-v1';
  root_ignore_oid?: string | null;
  base_commit?: string | null;
  rename_pairs?: RenamePair[];
  attempt_id?: string;
  directory_intents?: DirectoryIntent[];
  directory_proposal?: DirectoryProposal;
};

export type PushResult =
  | {
      status: 'noop';
      device_ref: string;
      main: string;
      event_seq: number;
      directory_ack?: DirectoryProposalAcknowledgement;
    }
  | {
      status: 'merged';
      device_ref: string;
      main: string;
      merge_commit: string;
      event_seq: number;
      directory_ack?: DirectoryProposalAcknowledgement;
    }
  | {
      status: 'conflicted';
      device_ref: string;
      main: string;
      conflict_id: string;
      event_seq: number;
      directory_ack?: DirectoryProposalAcknowledgement;
    }
  | {
      status: 'rejected';
      code: string;
      message: string;
    };

export type DevicePullRequest = {
  api_version: typeof API_VERSION;
  plugin_version?: string;
  vault_id: string;
  device_id: string;
  current_local_main: string | null;
  requested_target: 'latest' | string;
  root_ignore_capability?: 'root-ignore-v1';
  current_event_seq?: number;
};

export type DevicePullManifest = {
  api_version: typeof API_VERSION;
  vault_id: string;
  device_id: string;
  target_main: string;
  root_ignore_oid: string | null;
  changed_paths: string[];
  target_file_sizes: Record<string, number>;
  current_local_main_is_ancestor: boolean | null;
  event_seq: number;
  directory_intents: DirectoryIntent[];
  explicit_directories: string[];
  directory_acknowledgements: DirectoryIntentAcknowledgement[];
};

export const CHUNK_TRANSFER_CAPABILITY = 'git-object-pack-chunks-v1' as const;
export const ASYNC_PUSH_FINALIZE_CAPABILITY = 'async-push-finalize-v1' as const;
export const DIRECTORY_PROPOSAL_CAPABILITY = 'directory-proposals-v2' as const;
export const RENAME_PAIRS_CAPABILITY = 'rename-pairs-v1' as const;

export type SyncCapabilities = {
  capabilities: Array<
    | typeof CHUNK_TRANSFER_CAPABILITY
    | typeof ASYNC_PUSH_FINALIZE_CAPABILITY
    | typeof DIRECTORY_PROPOSAL_CAPABILITY
    | typeof RENAME_PAIRS_CAPABILITY
  >;
  max_chunk_bytes: number;
  target_chunk_bytes: number;
  max_transfer_bytes: number;
  max_transfer_chunks: number;
};

export type ChunkPushCreateRequest = {
  api_version: typeof API_VERSION;
  plugin_version?: string;
  vault_id: string;
  device_id: string;
  expected_device_ref: string | null;
  target_commit: string;
  client_known_main: string | null;
  root_ignore_capability?: 'root-ignore-v1';
  root_ignore_oid?: string | null;
  base_commit?: string | null;
  rename_pairs?: RenamePair[];
  directory_intents?: DirectoryIntent[];
  directory_proposal?: DirectoryProposal;
  attempt_id: string;
  chunk_count: number;
  plan_sha256: string;
};

export type ChunkPushDescriptor = {
  transfer_id: string;
  capability: typeof CHUNK_TRANSFER_CAPABILITY;
  status: 'open' | 'processing' | 'completed' | 'rejected' | 'aborted';
  target_commit: string;
  chunk_count: number;
  received_chunks: number[];
  max_chunk_bytes: number;
  max_transfer_bytes: number;
  expires_at: string;
  poll_after_ms?: number;
  processing_error_code?: 'server_git_error' | 'server_processing_error';
  processing_attempts?: number;
  result?: PushResult;
};

export type ChunkPushReceipt = {
  transfer_id: string;
  chunk_index: number;
  chunk_sha256: string;
  received_bytes: number;
  idempotent: boolean;
};

export type ChunkPullRequest = DevicePullRequest & {
  cursor: number;
};

export type ChunkPullManifest = Omit<DevicePullManifest, 'target_file_sizes'> & {
  target_file_sizes?: Record<string, number>;
  capability: typeof CHUNK_TRANSFER_CAPABILITY;
  cursor: number;
  next_cursor: number;
  complete: boolean;
  chunk_sha256: string;
  chunk_bytes: number;
};

export type ChunkBootstrapRequest = {
  api_version: typeof API_VERSION;
  plugin_version?: string;
  cursor: number;
  requested_target: 'latest' | string;
  root_ignore_capability?: 'root-ignore-v1';
};

export type ChunkBootstrapManifest = Omit<ConnectionBootstrapManifest, 'target_file_sizes'> & {
  target_file_sizes?: Record<string, number>;
  capability: typeof CHUNK_TRANSFER_CAPABILITY;
  cursor: number;
  next_cursor: number;
  complete: boolean;
  chunk_sha256: string;
  chunk_bytes: number;
};

export type DirectoryConflictContext = {
  proposal: DirectoryProposal;
  base_explicit_dirs: string[];
  server_explicit_dirs: string[];
  clean_intent_ids: string[];
  conflicting_intent_ids: string[];
  affected_roots: string[];
  expected_event_seq: number;
};

export type ConflictRecord = {
  conflict_id: string;
  vault_id: string;
  device_id: string;
  status: 'open' | 'resolved';
  base_commit: string;
  current_main: string;
  device_commit: string;
  expected_main: string;
  affected_paths: string[];
  affected_path_count: number;
  merge_sequence: number;
  merge_policy_version: string;
  conflict_kind: 'content' | 'directory' | 'mixed';
  rename_pairs?: RenamePair[];
  directory_context?: DirectoryConflictContext;
  validator_results: Record<string, unknown>;
  validator_summary: Record<string, unknown>;
  created_at: string;
  resolved_at?: string;
  resolved_by_user_id?: string;
  resolution_kind?: ConflictResolutionKind;
  resolution_commit?: string;
  resolution_request_hash?: string;
};

export type PerFileResolutionChoice =
  | 'keep_server'
  | 'use_device'
  | 'keep_both_files'
  | 'insert_both_blocks'
  | 'manual';

export type ConflictResolutionKind = PerFileResolutionChoice | 'per_file';

export type ConflictPathOperation = 'absent' | 'unchanged' | 'added' | 'modified' | 'deleted' | 'renamed';

export type ConflictReviewPath = {
  group_id: string;
  kind: 'same_path' | 'rename_rename' | 'rename_delete' | 'rename_edit' | 'delete_edit' | 'path_collision' | 'path_overlap';
  base_path: string | null;
  server_path: string | null;
  device_path: string | null;
  server_operation: ConflictPathOperation;
  device_operation: ConflictPathOperation;
  affected_paths: string[];
};

export type ConflictReviewFile = {
  path: string;
  content_kind: 'text' | 'large_text' | 'binary';
  /**
   * True when this path is sensitive plugin content that stays redacted until the owner reveals it with
   * recent authentication. Redacted files carry no content and accept only whole-file choices.
   */
  content_redacted?: boolean;
  base_content: string | null;
  server_content: string | null;
  device_content: string | null;
  base_bytes: number | null;
  server_bytes: number | null;
  device_bytes: number | null;
  base_sha256: string | null;
  server_sha256: string | null;
  device_sha256: string | null;
  source_diff: string;
  rendered_markdown_diff: string | null;
};

export type DirectoryConflictReview = {
  root: string;
  server_state: 'present' | 'deleted';
  device_state: 'present' | 'deleted';
  affected_paths: string[];
};

export type ConflictReviewPackage = {
  conflict: DeepReadonly<ConflictRecord>;
  stale: boolean;
  expected_main: string;
  current_main: string;
  device_name: string;
  path_conflicts: ConflictReviewPath[];
  files: ConflictReviewFile[];
  directory_conflicts: DirectoryConflictReview[];
  choices: ConflictResolutionKind[];
};

export type ConflictResolutionPreview = {
  conflict_id: string;
  resolution_kind: ConflictResolutionKind;
  expected_main: string;
  current_main: string;
  tree: string;
  files: ConflictPreviewFile[];
  directory_conflicts: ConflictPreviewDirectory[];
};

export type ConflictPreviewFile = {
  path: string;
  operation: 'retained' | 'updated' | 'added' | 'copied' | 'deleted';
  provenance: 'server' | 'device' | 'both' | 'manual';
  source_path: string | null;
  content_kind: 'text' | 'large_text' | 'binary';
  /** True when sensitive plugin content stays hidden until the owner reveals it. */
  content_redacted?: boolean;
  content: string | null;
  bytes: number | null;
  sha256: string | null;
};

export type ConflictPreviewDirectory = DirectoryConflictReview & {
  outcome: 'server' | 'device';
};

export type CommitOriginKind =
  | 'device'
  | 'merge'
  | 'conflict_resolution'
  | 'restore'
  | 'revert'
  | 'name_repair'
  | 'sync_settings'
  | 'unknown';

/** Where one canonical commit came from, derived from its trailers, its event and its author. */
export type CommitOrigin = {
  kind: CommitOriginKind;
  label: string;
  device_id?: string;
  device_name?: string;
  /** `Obts-Origin` trailer text when the author supplied one. */
  trailer_origin?: string;
  /** `Obts-Batch` trailer id when the author supplied one. */
  batch?: string;
};

export type CommitSummary = {
  sha: string;
  short_sha: string;
  tree: string;
  first_parent: string | null;
  committed_at: string;
  author_name: string;
  subject: string;
  changed_file_count: number;
  origin: CommitOrigin;
};

/** Bounded `Obts-Batch` trailer search backing the `?batch=` deep link. */
export type CommitBatchSearch = {
  batch: string;
  found: boolean;
  scanned: number;
  exhausted: boolean;
};

export type CommitListResponse = {
  current_main: string;
  commits: CommitSummary[];
  next_cursor: string | null;
  batch: CommitBatchSearch | null;
};

export type CommitChange = {
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  path: string;
  old_path: string | null;
};

/** What reverting the commit would do to the explicit directory ledger, inverted from its event. */
export type CommitDirectoryOutcome = {
  root: string;
  action: 'remove' | 'recreate';
};

export type CommitDetailResponse = {
  sha: string;
  short_sha: string;
  tree: string;
  first_parent: string | null;
  committed_at: string;
  author_name: string;
  subject: string;
  origin: CommitOrigin;
  current_main: string;
  changed_file_count: number;
  changes: CommitChange[];
  directory_outcomes: CommitDirectoryOutcome[];
  directory_outcomes_available: boolean;
  revert: { supported: boolean; reason: 'no_changes' | null };
};

export type CommitRevertSummary = {
  sha: string;
  short_sha: string;
  subject: string;
  committed_at: string;
  first_parent: string | null;
  changed_file_count: number;
  root_commit: boolean;
};

/**
 * Both sides of a revert review, named by provenance instead of by device: the second side is the commit's
 * first parent, so it is history rather than another device's copy.
 */
export type CommitRevertSides = {
  current: { label: string; sha: string };
  before: { label: string; sha: string | null };
};

/**
 * The revert review package. `conflict` and `device_name` carry the ordinary conflict shape so the workbench
 * can render either mode from one model; `mode` decides which labels the workbench uses.
 */
export type CommitRevertPackage = Omit<ConflictReviewPackage, 'choices'> & {
  mode: 'revert';
  revert: CommitRevertSummary;
  sides: CommitRevertSides;
  directory_outcomes: CommitDirectoryOutcome[];
  directory_outcomes_available: boolean;
  sensitive_content_redacted: boolean;
  choices: ConflictResolutionKind[];
};

export type RevertPreviewRequest = {
  expected_main: string;
  expected_tree?: string;
  review_fingerprint?: string;
  resolution_kind: ConflictResolutionKind;
  manual_files?: Record<string, string | null>;
  manual_file_plan?: ManualFilePlanEntry[];
  per_file?: PerFileResolutionEntry[];
  reveal_sensitive?: boolean;
};

export type RevertPreviewFile = ConflictPreviewFile;

export type RevertPreviewDirectory = CommitDirectoryOutcome & { outcome: 'revert' | 'current' };

export type RevertPreviewResponse = {
  sha: string;
  expected_main: string;
  current_main: string;
  tree: string;
  review_fingerprint: string;
  changes_main: boolean;
  files: RevertPreviewFile[];
  directory_outcomes: RevertPreviewDirectory[];
};

export type RevertApplyResponse = {
  status: 'reverted';
  reverted_sha: string;
  revert_commit: string;
  previous_main: string;
  main: string;
  event_seq: number;
  idempotent: boolean;
};

export type ManualFilePlanEntry = {
  path: string;
  content: string | null;
};

export type PerFileResolutionEntry = {
  paths: string[];
  choice: PerFileResolutionChoice;
  manual_file_plan?: ManualFilePlanEntry[];
};

export type ResolveConflictRequest = {
  expected_main: string;
  expected_tree?: string;
  resolution_kind: ConflictResolutionKind;
  manual_files?: Record<string, string | null>;
  manual_file_plan?: ManualFilePlanEntry[];
  per_file?: PerFileResolutionEntry[];
};

export type ResolveConflictResponse = {
  status: 'resolved';
  conflict_id: string;
  main: string;
  resolution_commit: string;
  event_seq: number;
  idempotent: boolean;
};

export type NoteHistoryVersion = {
  commit: string;
  parent_commit: string | null;
  tree: string;
  path: string;
  operation_type: 'create' | 'update' | 'delete' | 'rename' | 'restore' | 'merge' | 'conflict_resolution' | 'revert';
  timestamp: string;
  author_name: string;
  author_email: string;
  subject: string;
  previous_path?: string;
  device_id?: string;
  user_id?: string;
  conflict_id?: string;
  merge_sequence?: number;
  revert_of?: string;
};

export type NoteHistoryQueryResponse = {
  path: string;
  current_main: string;
  versions: NoteHistoryVersion[];
};

export type NoteHistoryVersionResponse = {
  path: string;
  commit: string;
  content: string | null;
  source_diff: string;
  rendered_markdown_diff: string | null;
  metadata_only: boolean;
  content_redacted: boolean;
};

export type DiagnosticsExport = {
  generated_at: string;
  vault: {
    vault_id: string;
    status: 'active' | 'blocked_integrity';
    current_main: string;
  };
  devices: Array<{
    device_id: string;
    status: string;
    last_seen_at: string | null;
    last_successful_sync_at: string | null;
    local_status_label: string | null;
    local_error_code: string | null;
  }>;
  conflicts: Array<{
    conflict_id: string;
    device_id: string;
    status: 'open' | 'resolved';
    affected_path_count: number;
    created_at: string;
    resolved_at?: string;
  }>;
  event_cursor: number;
  operation_counts: Record<string, number>;
  health: {
    status: 'ready' | 'not_ready';
    checks: Record<string, boolean>;
    detail: string | null;
  };
  redactions: string[];
};

export type NoteRestoreResponse = {
  status: 'restored';
  path: string;
  source_path: string;
  source_commit: string;
  main: string;
  restore_commit: string;
  event_seq: number;
};

export type MaintenanceStartResponse = {
  status: 'completed';
  event_seq: number;
  started_event_seq: number;
  detail: string;
};

export type EventEnvelope = {
  event_id: string;
  event_seq: number;
  event_type:
    | 'main_advanced'
    | 'device_ref_updated'
    | 'device_sync_rejected'
    | 'device_recovery_required'
    | 'conflict_created'
    | 'conflict_review_refreshed'
    | 'conflict_resolved'
    | 'note_restored'
    | 'commit_reverted'
    | 'device_state_changed'
    | 'vault_maintenance_started'
    | 'vault_maintenance_finished';
  vault_id: string;
  resource_ids: Record<string, string>;
  commit_cursors: Record<string, string | null>;
  payload: Record<string, unknown>;
  created_at: string;
};
