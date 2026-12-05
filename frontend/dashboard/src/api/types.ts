export type StatusLabel =
  | 'Synced'
  | 'Paused'
  | 'Deleting'
  | 'Preparing upload'
  | 'Uploading'
  | 'Applying'
  | 'Checking'
  | 'Merging'
  | 'Ahead'
  | 'Behind'
  | 'Offline'
  | 'Status unknown'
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

export type Session = {
  user_id: string;
  csrf_token: string;
  recent_auth_expires_at: string;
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

export type MetadataConflictRule = { field: string; strategy: 'latest_timestamp' };
export type VaultSyncSettings = {
  vault_id: string;
  current_main: string;
  root_ignore_oid: string | null;
  root_ignore: string | null;
  metadata_conflict_rules: MetadataConflictRule[];
};
export type VaultSyncSettingsPreview = {
  vault_id: string;
  expected_main: string;
  expected_root_ignore_oid: string | null;
  preview_tree: string;
  review_fingerprint: string;
  root_ignore_oid: string | null;
  affected_paths: string[];
  affected_directories: string[];
  metadata_conflict_rules: MetadataConflictRule[];
  changes_main: boolean;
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

export type ConnectionReview = {
  connection_id: string;
  verification_code: string;
  status: 'pending' | 'approved' | 'consumed' | 'denied' | 'expired';
  plugin_version: string;
  device_name: string;
  local_vault_name: string;
  local_summary: {
    has_content: boolean;
    syncable_file_count: number;
    syncable_bytes: number;
    has_detached_baseline: boolean;
  };
  vaults: Array<Pick<VaultSummary, 'vault_id' | 'display_name' | 'current_main' | 'status'>>;
};

export type DeviceRemovalState = {
  state: 'pending' | 'failed';
  retryable: boolean;
  /** Public-safe code of the last failed attempt; null while pending. */
  error_code: string | null;
};

export type DashboardDevice = {
  device_id: string;
  device_name: string;
  status: string;
  revoked_at: string | null;
  removal: DeviceRemovalState | null;
  status_label: StatusLabel;
  last_seen_at: string | null;
  device_ref_head: string | null;
  last_applied_main: string | null;
  last_successful_sync_at: string | null;
  local_status_label: StatusLabel | null;
  local_error_code: string | null;
  local_queue_status: string | null;
  local_main: string | null;
  local_head: string | null;
  plugin_version: string | null;
  path_capabilities: Record<string, unknown> | null;
  last_status_report_at: string | null;
  status_report_fresh: boolean;
  status_report_age_seconds: number | null;
  ahead_of_main: boolean;
  behind_main: boolean;
  blocked: boolean;
  offline: boolean;
};

export type DashboardConflict = ConflictRecord & {
  device_name: string;
  conflict_type: string;
  stale: boolean;
  status_label: StatusLabel;
};

export type DashboardActivity = {
  event_id: string;
  event_seq: number;
  event_type: string;
  label: string;
  created_at: string;
  device_id?: string;
  conflict_id?: string;
  main?: string | null;
};

export type MaintenanceRow = {
  key: string;
  label: string;
  status_label: StatusLabel;
  /** `null` until the first server-side readiness sample completes. */
  last_checked_at: string | null;
  detail: string;
  action?: 'start_git_maintenance' | 'view_backup_contract';
};

export type DiagnosticBreadcrumb = {
  point: string;
  outcome: string;
  value_kind: string;
  size_bucket: string;
  error_code: string;
};

type DiagnosticEventBase = {
  event_id: string;
  plugin_version: string;
  obsidian_version: string;
  platform_family: string;
  flow: string;
  stage: string;
  failure_code: string;
  error_class: string;
  retryable: boolean;
  breadcrumbs: DiagnosticBreadcrumb[];
  received_at: string;
};

export type TroubleshootingDiagnosticContext = {
  attempt_id: string;
  trigger: string;
  phase: string;
  outcome: string;
  safe_error_code: string;
  client_state: string;
  lease_state: string;
  state_source: string;
  paired: boolean;
  status_class: string;
  queue_state: string;
  apply_journal: string;
  onboarding_journal: string;
  transfer_journal: string;
  pending_applied_ack: string;
  cursor_guard: string;
  reconcile_guard: string;
  reconcile_timestamp: string;
  reconcile_error: string;
  reconcile_cursors: string;
  server_device_status: string;
  server_vault_status: string;
  request_outcome: string;
  http_status: string;
  cursor_relations: {
    local_head_to_local_main: string;
    server_ref_to_local_head: string;
    local_main_to_server_main: string;
    event_to_applied: string;
    event_to_server: string;
  };
};

export type SyncTimingPhase = {
  point: string;
  elapsed_bucket: string;
};

export type SyncTimingAttempt = {
  attempt_id: string;
  trigger: string;
  outcome: string;
  runtime: string;
  error_code: string;
  elapsed_bucket: string;
  hidden_bucket: string;
  suspended_bucket: string;
  scan_mode: string;
  apply_mode: string;
  scan_files_bucket: string;
  target_changes_bucket: string;
  event_lag_bucket: string;
  phases: SyncTimingPhase[];
};

export type DiagnosticEvent = DiagnosticEventBase & (
  | { schema_version: 1 }
  | { schema_version: 2; context: TroubleshootingDiagnosticContext }
  | { schema_version: 3; phase: string; phase_id: string; observation: 'stalled' | 'completed' | 'abandoned' | 'interrupted'; elapsed_bucket: 'under_30s' | '30s_to_1m' | '1m_to_5m' | '5m_to_15m' | 'over_15m' }
  | { schema_version: 4; batch_id: string; attempts: SyncTimingAttempt[] }
);

export type DiagnosticEventsResponse = {
  ingestion_enabled: boolean;
  retention_days: number;
  events: DiagnosticEvent[];
  next_cursor: string | null;
};

export type DashboardHealthState = 'verified' | 'not_ready' | 'stale' | 'pending' | 'failed';

/** Cached readiness verdict. Only `state: 'verified'` means the last completed check passed and is recent. */
export type DashboardHealth = {
  status: 'ready' | 'not_ready';
  checks: Record<string, boolean>;
  detail: string | null;
  git_version: string;
  /** Completion time of the newest sample (also set for failed ones); `null` before the first sample. */
  checked_at: string | null;
  /** A sample is running; the other fields still describe the previous one. */
  checking: boolean;
  stale: boolean;
  state: DashboardHealthState;
};

export type DashboardSummary = {
  vault: Pick<VaultSummary, 'vault_id' | 'display_name' | 'current_main' | 'status'>;
  devices: DashboardDevice[];
  recommended_plugin_version: string;
  unresolved_conflict_count: number;
  conflicts: DashboardConflict[];
  recent_activity: DashboardActivity[];
  maintenance: MaintenanceRow[];
  health: DashboardHealth;
  name_portability?: NamePortabilitySummary;
};

export type RestrictedNamePlatform = 'android';
export type NamePortabilitySummary = {
  rule_version: number;
  restricted_platforms: RestrictedNamePlatform[];
  unportable_path_count: number;
  restricted_devices: Array<{ device_id: string; device_name: string; platform: RestrictedNamePlatform; blocked: boolean }>;
};
export type NameRepairRename = {
  from: string;
  to: string;
  kind: 'file' | 'directory';
  reasons: Array<'reserved_characters' | 'case_collision'>;
};
export type NameRepairPreview = {
  vault_id: string;
  rule_version: number;
  expected_main: string;
  preview_tree: string;
  review_fingerprint: string;
  renames: NameRepairRename[];
  link_updates: Array<{ path: string; link_count: number }>;
  changes_main: boolean;
};
export type NameRepairResult = {
  vault_id: string;
  previous_main: string;
  current_main: string;
  renamed_count: number;
  link_updated_count: number;
};

export type PerFileResolutionChoice =
  | 'keep_server'
  | 'use_device'
  | 'keep_both_files'
  | 'insert_both_blocks'
  | 'manual';

export type ConflictResolutionKind = PerFileResolutionChoice | 'per_file';

export type DirectoryProposalIntent = {
  intent_id: string;
  generation: number;
  op: 'create' | 'delete';
  path: string;
};

export type DirectoryConflictContext = {
  proposal: { proposal_id: string; intents: DirectoryProposalIntent[] };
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
  directory_context?: DirectoryConflictContext;
  validator_results: Record<string, unknown>;
  validator_summary: Record<string, unknown>;
  created_at: string;
  resolved_at?: string;
  resolution_kind?: ConflictResolutionKind;
  resolution_commit?: string;
};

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
  conflict: ConflictRecord;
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
  content_redacted?: boolean;
  content: string | null;
  bytes: number | null;
  sha256: string | null;
};

export type ConflictPreviewDirectory = DirectoryConflictReview & {
  outcome: 'server' | 'device';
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

export type ConflictResolutionSubmission = {
  resolutionKind: ConflictResolutionKind;
  manualFiles?: Record<string, string | null>;
  manualFilePlan?: ManualFilePlanEntry[];
  perFile?: PerFileResolutionEntry[];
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

export type CommitOriginKind =
  | 'device'
  | 'merge'
  | 'conflict_resolution'
  | 'restore'
  | 'revert'
  | 'name_repair'
  | 'sync_settings'
  | 'unknown';

export type CommitOrigin = {
  kind: CommitOriginKind;
  label: string;
  device_id?: string;
  device_name?: string;
  trailer_origin?: string;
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

export type CommitRevertSides = {
  current: { label: string; sha: string };
  before: { label: string; sha: string | null };
};

export type CommitRevertPackage = ConflictReviewPackage & {
  mode: 'revert';
  revert: CommitRevertSummary;
  sides: CommitRevertSides;
  directory_outcomes: CommitDirectoryOutcome[];
  directory_outcomes_available: boolean;
  sensitive_content_redacted: boolean;
};

export type RevertPreviewResponse = {
  sha: string;
  expected_main: string;
  current_main: string;
  tree: string;
  review_fingerprint: string;
  changes_main: boolean;
  files: ConflictPreviewFile[];
  directory_outcomes: Array<CommitDirectoryOutcome & { outcome: 'revert' | 'current' }>;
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

export type CommitListQuery = {
  cursor?: string;
  limit?: number;
  batch?: string;
};

export type RevertSubmission = ConflictResolutionSubmission & { revealSensitive?: boolean };
