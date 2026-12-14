import { assertRecord, ValidationError } from './validators.js';

export const DIAGNOSTIC_SCHEMA_VERSION = 1 as const;
export const TROUBLESHOOTING_DIAGNOSTIC_SCHEMA_VERSION = 2 as const;
export const PHASE_DIAGNOSTIC_SCHEMA_VERSION = 3 as const;
export const SYNC_TIMING_DIAGNOSTIC_SCHEMA_VERSION = 4 as const;
export const diagnosticElapsedBuckets = ['under_30s', '30s_to_1m', '1m_to_5m', '5m_to_15m', 'over_15m'] as const;
export const phaseDiagnosticObservations = ['stalled', 'completed', 'abandoned', 'interrupted'] as const;
export const DIAGNOSTIC_MAX_BODY_BYTES = 8 * 1024;
export const DIAGNOSTIC_MAX_BREADCRUMBS = 16;

// Schema 4 identifies work, not progress: one bounded batch of finished sync
// attempts. Counts and durations are bucketed so a record cannot carry vault
// content, sizes or exact timing to a different trust boundary than schema 3.
export const syncTimingTriggers = ['startup', 'interval', 'visibility', 'watcher', 'user', 'headless'] as const;
export const syncTimingOutcomes = ['completed', 'abandoned', 'failed'] as const;
export const syncTimingRuntimes = ['foreground', 'headless'] as const;
export const syncTimingScanModes = ['none', 'hinted', 'incremental', 'full'] as const;
export const syncTimingApplyModes = ['none', 'ref_only', 'delta', 'full'] as const;
export const syncTimingDurationBuckets = ['under_250ms', 'under_1s', 'under_5s', 'under_30s', '30s_to_1m', '1m_to_5m', '5m_to_15m', 'over_15m'] as const;
export const syncTimingCountBuckets = ['none', 'one', 'two_to_five', 'six_to_twenty', 'twenty_one_to_hundred', 'over_hundred', 'unknown'] as const;
export const SYNC_TIMING_MAX_ATTEMPTS = 6;
export const SYNC_TIMING_MAX_PHASES = 6;

export const diagnosticPlatforms = ['ios', 'android', 'desktop', 'unknown'] as const;
export const diagnosticFlows = ['onboarding', 'sync', 'apply', 'recovery', 'rebuild', 'plugin'] as const;
export const diagnosticStages = [
  'browser_handoff',
  'approval_poll',
  'bootstrap_request',
  'multipart_parse',
  'pack_persist',
  'pack_index',
  'tree_read',
  'sync_request',
  'apply',
  'recovery',
  'plugin_lifecycle',
  'unknown'
] as const;
export const diagnosticFailureCodesV1 = [
  'invalid_json',
  'missing_buffer_dependency',
  'operation_interrupted_by_reload',
  'sync_lease_blocked',
  'null_pack_slice',
  'pack_index_failed',
  'adapter_read_failed',
  'adapter_write_failed',
  'adapter_stat_failed',
  'multipart_parse_failed',
  'request_failed',
  'onboarding_failed',
  'sync_failed',
  'object_too_large_for_chunk',
  'directory_recovery_decision_required',
  'directory_recovery_changed',
  'directory_recovery_journal_invalid',
  'recovery_failed',
  'operation_stalled',
  'unknown'
] as const;
export const diagnosticFailureCodesV2 = ['troubleshooting_snapshot'] as const;
export const diagnosticFailureCodesV4 = ['sync_timing'] as const;
export const diagnosticFailureCodes = [...diagnosticFailureCodesV1, ...diagnosticFailureCodesV2, ...diagnosticFailureCodesV4] as const;
export const diagnosticErrorClasses = ['type_error', 'transport_error', 'blocked_error', 'error', 'unknown'] as const;
export const diagnosticPoints = [
  'onboarding_approved',
  'bootstrap_response',
  'multipart_pack',
  'pack_persist_write',
  'pack_persist_read',
  'index_fs_stat',
  'index_fs_read_file',
  'index_fs_read',
  'index_fs_write',
  'index_pack',
  'sync_request',
  'sync_download',
  'onboarding_download',
  'transfer_checkpoint_verification',
  'apply',
  'apply_recovery_prepare',
  'apply_preflight_revalidate',
  'apply_write',
  'apply_verify',
  'apply_local_capture',
  'apply_finalize',
  'local_snapshot',
  'directory_inventory',
  'file_inventory_check',
  'local_preservation',
  'provenance',
  'upload_prepare',
  'upload_finalize',
  'recovery',
  'recovery_directory_decision',
  'startup_metadata',
  'startup_git',
  'startup_state',
  'recovery_journal',
  'recovery_target_commit',
  'recovery_target_tree',
  'recovery_file_validation',
  'recovery_bundle',
  'recovery_file_apply',
  'recovery_refs',
  'recovery_state'
] as const;
export const diagnosticOutcomes = ['started', 'returned', 'succeeded', 'failed'] as const;
export const diagnosticValueKinds = ['buffer', 'uint8array', 'arraybuffer', 'string', 'null', 'other', 'unknown'] as const;
export const diagnosticSizeBuckets = ['empty', 'under_64k', 'under_1m', 'under_16m', 'under_64m', 'over_64m', 'unknown'] as const;
export const diagnosticIoCodes = [
  'none',
  'enoent',
  'eexist',
  'eisdir',
  'enotdir',
  'enotempty',
  'eacces',
  'eperm',
  'eio',
  'invalid_type',
  'unknown'
] as const;
export const troubleshootingTriggers = [
  'manual',
  'reconcile_start',
  'reconcile_guard',
  'reconcile_finish',
  'reconcile_failure'
] as const;
export const troubleshootingPhases = [
  'none',
  'requesting_server',
  'checking_guard',
  'applying',
  'finished',
  'failed'
] as const;
export const troubleshootingOutcomes = ['observed', 'succeeded', 'skipped', 'blocked', 'failed'] as const;
export const troubleshootingSafeErrorCodes = [
  'none',
  'device_blocked',
  'conflict_review_required',
  'server_recovery_required',
  'blocked_integrity',
  'device_revoked',
  'device_identity_mismatch',
  'not_paired',
  'sync_lease_blocked',
  'operation_interrupted_by_reload',
  'local_state_incomplete',
  'same_device_non_fast_forward',
  'apply_recovery_required',
  'apply_journal_recovery_required',
  'onboarding_context_required',
  'onboarding_identity_mismatch',
  'onboarding_snapshot_changed',
  'invalid_transfer_checkpoint',
  'applied_main_acknowledgement_failed',
  'recovery_evidence_missing',
  'recovery_checksum_mismatch',
  'recovery_identity_mismatch',
  'recovery_target_policy_mismatch',
  'recovery_state_corrupt',
  'catchup_recovery_required',
  'catchup_local_changes',
  'local_files_diverge_from_journal',
  'local_changed_during_apply',
  'preflight_hash_changed',
  'recovery_bundle_failed',
  'directory_recovery_decision_required',
  'directory_recovery_changed',
  'directory_recovery_journal_invalid',
  'directory_delete_failed',
  'directory_identity_unavailable',
  'directory_inspection_failed',
  'directory_materialization_failed',
  'object_too_large_for_chunk',
  'unportable_target_paths',
  'pack_preparation_failed',
  'network_error',
  'http_error',
  'sync_error',
  'unknown'
] as const;
export const troubleshootingClientStates = ['uninitialized', 'initializing', 'ready', 'unloaded'] as const;
export const troubleshootingLeaseStates = ['available', 'owned_active', 'other_active', 'retiring', 'restart_required', 'unknown'] as const;
export const troubleshootingStateSources = ['primary', 'backup', 'default', 'unreadable'] as const;
export const troubleshootingStatusClasses = [
  'unpaired',
  'checking',
  'synced',
  'ahead',
  'behind',
  'review',
  'recovery',
  'out_of_sync',
  'unsafe',
  'retrying',
  'other'
] as const;
export const troubleshootingQueueStates = [
  'absent',
  'idle',
  'hint_only',
  'pending_upload',
  'conflicted',
  'invalid',
  'unreadable'
] as const;
export const troubleshootingJournalStates = [
  'absent',
  'planned',
  'recovery_bundle_written',
  'writing_files',
  'verifying',
  'committed',
  'blocked_recovery',
  'present_unclassified',
  'invalid',
  'unreadable'
] as const;
export const troubleshootingOnboardingStates = [
  'absent',
  'awaiting_browser',
  'approved',
  'analyzing',
  'awaiting_confirmation',
  'awaiting_conflict',
  'registered',
  'blocked',
  'complete',
  'other',
  'invalid',
  'unreadable'
] as const;
export const troubleshootingPresenceStates = ['absent', 'present', 'invalid', 'unreadable'] as const;
export const troubleshootingCursorGuardStates = [
  'not_observed',
  'no_preservation',
  'local_main',
  'local_head',
  'server_ref',
  'event_cursor',
  'multiple'
] as const;
export const troubleshootingGuardChecks = ['unchanged', 'changed', 'unknown'] as const;
export const troubleshootingReconcileGuards = [
  'not_observed',
  'unchanged',
  'timestamp_changed',
  'error_changed',
  'cursor_changed',
  'multiple'
] as const;
export const troubleshootingCursorRelations = [
  'both_null',
  'left_null',
  'right_null',
  'equal',
  'different',
  'unknown'
] as const;
export const troubleshootingSequenceRelations = ['equal', 'ahead', 'behind', 'invalid', 'unknown'] as const;
export const troubleshootingServerDeviceStatuses = [
  'not_observed',
  'paired',
  'synced',
  'ahead',
  'review_needed',
  'blocked_recovery',
  'revoked',
  'unknown'
] as const;
export const troubleshootingServerVaultStatuses = ['not_observed', 'active', 'blocked_integrity', 'unknown'] as const;
export const troubleshootingRequestOutcomes = ['not_attempted', 'succeeded', 'blocked', 'transport_failed', 'http_failed', 'failed'] as const;
export const troubleshootingHttpStatuses = [
  'none',
  'success',
  'http_400',
  'http_401',
  'http_403',
  'http_404',
  'http_409',
  'http_413',
  'http_429',
  'http_500',
  'http_502',
  'http_503',
  'http_504',
  'other_4xx',
  'other_5xx',
  'network',
  'unknown'
] as const;

export type DiagnosticPlatform = (typeof diagnosticPlatforms)[number];
export type DiagnosticFlow = (typeof diagnosticFlows)[number];
export type DiagnosticStage = (typeof diagnosticStages)[number];
export type DiagnosticFailureCodeV1 = (typeof diagnosticFailureCodesV1)[number];
export type DiagnosticFailureCodeV2 = (typeof diagnosticFailureCodesV2)[number];
export type DiagnosticFailureCodeV4 = (typeof diagnosticFailureCodesV4)[number];
export type DiagnosticFailureCode = DiagnosticFailureCodeV1 | DiagnosticFailureCodeV2 | DiagnosticFailureCodeV4;
export type DiagnosticErrorClass = (typeof diagnosticErrorClasses)[number];
export type DiagnosticPoint = (typeof diagnosticPoints)[number];
export type DiagnosticOutcome = (typeof diagnosticOutcomes)[number];
export type DiagnosticValueKind = (typeof diagnosticValueKinds)[number];
export type DiagnosticSizeBucket = (typeof diagnosticSizeBuckets)[number];
export type DiagnosticIoCode = (typeof diagnosticIoCodes)[number];
export type TroubleshootingTrigger = (typeof troubleshootingTriggers)[number];
export type TroubleshootingPhase = (typeof troubleshootingPhases)[number];
export type TroubleshootingOutcome = (typeof troubleshootingOutcomes)[number];
export type TroubleshootingSafeErrorCode = (typeof troubleshootingSafeErrorCodes)[number];
export type TroubleshootingCursorRelation = (typeof troubleshootingCursorRelations)[number];
export type TroubleshootingSequenceRelation = (typeof troubleshootingSequenceRelations)[number];

export type DiagnosticBreadcrumb = {
  point: DiagnosticPoint;
  outcome: DiagnosticOutcome;
  value_kind: DiagnosticValueKind;
  size_bucket: DiagnosticSizeBucket;
  error_code: DiagnosticIoCode;
};

type DiagnosticEventFields<TFailureCode extends DiagnosticFailureCode> = {
  event_id: string;
  plugin_version: string;
  obsidian_version: string;
  platform_family: DiagnosticPlatform;
  flow: DiagnosticFlow;
  stage: DiagnosticStage;
  failure_code: TFailureCode;
  error_class: DiagnosticErrorClass;
  retryable: boolean;
  breadcrumbs: DiagnosticBreadcrumb[];
};

export type DiagnosticEventV1 = DiagnosticEventFields<DiagnosticFailureCodeV1> & {
  schema_version: typeof DIAGNOSTIC_SCHEMA_VERSION;
};

export type RecoveryDiagnosticSummary = {
  apply_read: 'valid' | 'absent' | 'invalid' | 'unreadable' | 'oversized';
  transfer_read: 'valid' | 'absent' | 'invalid' | 'unreadable' | 'oversized';
  consent: 'saved' | 'missing' | 'unknown';
  checkpoint: 'complete' | 'partial' | 'unknown';
  apply_error: TroubleshootingSafeErrorCode;
};

export type TroubleshootingDiagnosticContext = {
  recovery_summary?: RecoveryDiagnosticSummary;
  attempt_id: string;
  trigger: TroubleshootingTrigger;
  phase: TroubleshootingPhase;
  outcome: TroubleshootingOutcome;
  safe_error_code: TroubleshootingSafeErrorCode;
  client_state: (typeof troubleshootingClientStates)[number];
  lease_state: (typeof troubleshootingLeaseStates)[number];
  state_source: (typeof troubleshootingStateSources)[number];
  paired: boolean;
  status_class: (typeof troubleshootingStatusClasses)[number];
  queue_state: (typeof troubleshootingQueueStates)[number];
  apply_journal: (typeof troubleshootingJournalStates)[number];
  onboarding_journal: (typeof troubleshootingOnboardingStates)[number];
  transfer_journal: (typeof troubleshootingPresenceStates)[number];
  pending_applied_ack: (typeof troubleshootingPresenceStates)[number];
  cursor_guard: (typeof troubleshootingCursorGuardStates)[number];
  reconcile_guard: (typeof troubleshootingReconcileGuards)[number];
  reconcile_timestamp: (typeof troubleshootingGuardChecks)[number];
  reconcile_error: (typeof troubleshootingGuardChecks)[number];
  reconcile_cursors: (typeof troubleshootingGuardChecks)[number];
  server_device_status: (typeof troubleshootingServerDeviceStatuses)[number];
  server_vault_status: (typeof troubleshootingServerVaultStatuses)[number];
  request_outcome: (typeof troubleshootingRequestOutcomes)[number];
  http_status: (typeof troubleshootingHttpStatuses)[number];
  cursor_relations: {
    local_head_to_local_main: TroubleshootingCursorRelation;
    server_ref_to_local_head: TroubleshootingCursorRelation;
    local_main_to_server_main: TroubleshootingCursorRelation;
    event_to_applied: TroubleshootingSequenceRelation;
    event_to_server: TroubleshootingSequenceRelation;
  };
};

export type DiagnosticEventV2 = Omit<
  DiagnosticEventFields<DiagnosticFailureCodeV2>,
  'flow' | 'stage' | 'failure_code' | 'error_class' | 'retryable' | 'breadcrumbs'
> & {
  schema_version: typeof TROUBLESHOOTING_DIAGNOSTIC_SCHEMA_VERSION;
  flow: 'recovery';
  stage: 'recovery';
  failure_code: 'troubleshooting_snapshot';
  error_class: 'blocked_error' | 'unknown';
  retryable: false;
  breadcrumbs: [];
  context: TroubleshootingDiagnosticContext;
};

export type PhaseDiagnosticObservation = (typeof phaseDiagnosticObservations)[number];
export type DiagnosticElapsedBucket = (typeof diagnosticElapsedBuckets)[number];
export type DiagnosticEventV3 = Omit<DiagnosticEventFields<DiagnosticFailureCodeV1>, 'flow' | 'stage' | 'failure_code' | 'error_class' | 'retryable' | 'breadcrumbs'> & {
  schema_version: typeof PHASE_DIAGNOSTIC_SCHEMA_VERSION;
  flow: 'plugin';
  stage: 'plugin_lifecycle';
  failure_code: 'operation_stalled';
  error_class: 'unknown';
  retryable: false;
  breadcrumbs: [];
  phase: DiagnosticPoint;
  phase_id: string;
  observation: PhaseDiagnosticObservation;
  elapsed_bucket: DiagnosticElapsedBucket;
};

export type SyncTimingTrigger = (typeof syncTimingTriggers)[number];
export type SyncTimingOutcome = (typeof syncTimingOutcomes)[number];
export type SyncTimingRuntime = (typeof syncTimingRuntimes)[number];
export type SyncTimingScanMode = (typeof syncTimingScanModes)[number];
export type SyncTimingApplyMode = (typeof syncTimingApplyModes)[number];
export type SyncTimingDurationBucket = (typeof syncTimingDurationBuckets)[number];
export type SyncTimingCountBucket = (typeof syncTimingCountBuckets)[number];

export type SyncTimingPhase = {
  point: DiagnosticPoint;
  elapsed_bucket: SyncTimingDurationBucket;
};

export type SyncTimingAttempt = {
  attempt_id: string;
  trigger: SyncTimingTrigger;
  outcome: SyncTimingOutcome;
  runtime: SyncTimingRuntime;
  error_code: TroubleshootingSafeErrorCode;
  elapsed_bucket: SyncTimingDurationBucket;
  hidden_bucket: SyncTimingDurationBucket;
  suspended_bucket: SyncTimingDurationBucket;
  scan_mode: SyncTimingScanMode;
  apply_mode: SyncTimingApplyMode;
  scan_files_bucket: SyncTimingCountBucket;
  target_changes_bucket: SyncTimingCountBucket;
  event_lag_bucket: SyncTimingCountBucket;
  phases: SyncTimingPhase[];
};

export type DiagnosticEventV4 = Omit<DiagnosticEventFields<DiagnosticFailureCodeV4>, 'flow' | 'stage' | 'failure_code' | 'error_class' | 'retryable' | 'breadcrumbs'> & {
  schema_version: typeof SYNC_TIMING_DIAGNOSTIC_SCHEMA_VERSION;
  flow: 'sync';
  stage: 'sync_request';
  failure_code: 'sync_timing';
  error_class: 'unknown';
  retryable: false;
  breadcrumbs: [];
  batch_id: string;
  attempts: SyncTimingAttempt[];
};

export type DiagnosticEvent = DiagnosticEventV1 | DiagnosticEventV2 | DiagnosticEventV3 | DiagnosticEventV4;

const EVENT_KEYS = [
  'schema_version',
  'event_id',
  'plugin_version',
  'obsidian_version',
  'platform_family',
  'flow',
  'stage',
  'failure_code',
  'error_class',
  'retryable',
  'breadcrumbs'
] as const;
const EVENT_V2_KEYS = [...EVENT_KEYS, 'context'] as const;
const EVENT_V3_KEYS = [...EVENT_KEYS, 'phase', 'phase_id', 'observation', 'elapsed_bucket'] as const;
const EVENT_V4_KEYS = [...EVENT_KEYS, 'batch_id', 'attempts'] as const;
const SYNC_TIMING_ATTEMPT_KEYS = [
  'attempt_id',
  'trigger',
  'outcome',
  'runtime',
  'error_code',
  'elapsed_bucket',
  'hidden_bucket',
  'suspended_bucket',
  'scan_mode',
  'apply_mode',
  'scan_files_bucket',
  'target_changes_bucket',
  'event_lag_bucket',
  'phases'
] as const;
const SYNC_TIMING_PHASE_KEYS = ['point', 'elapsed_bucket'] as const;
const BREADCRUMB_KEYS = ['point', 'outcome', 'value_kind', 'size_bucket', 'error_code'] as const;
const TROUBLESHOOTING_CONTEXT_KEYS = [
  'attempt_id',
  'trigger',
  'phase',
  'outcome',
  'safe_error_code',
  'client_state',
  'lease_state',
  'state_source',
  'paired',
  'status_class',
  'queue_state',
  'apply_journal',
  'onboarding_journal',
  'transfer_journal',
  'pending_applied_ack',
  'cursor_guard',
  'reconcile_guard',
  'reconcile_timestamp',
  'reconcile_error',
  'reconcile_cursors',
  'server_device_status',
  'server_vault_status',
  'request_outcome',
  'http_status',
  'cursor_relations'
] as const;
const CURSOR_RELATION_KEYS = [
  'local_head_to_local_main',
  'server_ref_to_local_head',
  'local_main_to_server_main',
  'event_to_applied',
  'event_to_server'
] as const;
const EVENT_ID_PATTERN = /^dgr_[0-9a-f]{32}$/u;
const ATTEMPT_ID_PATTERN = /^(?:none|rca_[0-9a-f]{32})$/u;
const PHASE_ID_PATTERN = /^dph_[0-9a-f]{32}$/u;
const SYNC_TIMING_ID_PATTERN = /^stm_[0-9a-f]{32}$/u;
const LEGACY_VERSION_PATTERN = /^(?:unknown|[0-9]+(?:\.[0-9]+){1,3}(?:[-+][0-9A-Za-z.-]+)?)$/u;
const TROUBLESHOOTING_VERSION_PATTERN = /^(?:unknown|[0-9]+(?:\.[0-9]+){1,3})$/u;

export function parseDiagnosticEvent(value: unknown): DiagnosticEvent {
  assertRecord(value);
  if (value.schema_version === DIAGNOSTIC_SCHEMA_VERSION) {
    assertExactKeys(value, EVENT_KEYS);
    return { schema_version: DIAGNOSTIC_SCHEMA_VERSION, ...parseEventFields(value, diagnosticFailureCodesV1) };
  }
  if (value.schema_version === PHASE_DIAGNOSTIC_SCHEMA_VERSION) {
    assertExactKeys(value, EVENT_V3_KEYS);
    const fields = parseEventFields(value, diagnosticFailureCodesV1);
    if (fields.flow !== 'plugin' || fields.stage !== 'plugin_lifecycle' || fields.failure_code !== 'operation_stalled' || fields.error_class !== 'unknown' || fields.retryable || fields.breadcrumbs.length !== 0) {
      throw new ValidationError('invalid_request', 'Invalid phase diagnostic envelope.');
    }
    const phaseId = readBoundedString(value, 'phase_id', 36);
    if (!PHASE_ID_PATTERN.test(phaseId)) throw new ValidationError('invalid_request', 'Invalid phase diagnostic ID.');
    return {
      ...fields,
      schema_version: PHASE_DIAGNOSTIC_SCHEMA_VERSION,
      flow: 'plugin', stage: 'plugin_lifecycle', failure_code: 'operation_stalled', error_class: 'unknown', retryable: false, breadcrumbs: [],
      phase: readEnum(value, 'phase', diagnosticPoints),
      phase_id: phaseId,
      observation: readEnum(value, 'observation', phaseDiagnosticObservations),
      elapsed_bucket: readEnum(value, 'elapsed_bucket', diagnosticElapsedBuckets)
    };
  }
  if (value.schema_version === SYNC_TIMING_DIAGNOSTIC_SCHEMA_VERSION) {
    assertExactKeys(value, EVENT_V4_KEYS);
    const fields = parseEventFields(value, diagnosticFailureCodesV4);
    if (fields.flow !== 'sync' || fields.stage !== 'sync_request' || fields.failure_code !== 'sync_timing' || fields.error_class !== 'unknown' || fields.retryable || fields.breadcrumbs.length !== 0) {
      throw new ValidationError('invalid_request', 'Invalid sync timing diagnostic envelope.');
    }
    const batchId = readBoundedString(value, 'batch_id', 36);
    if (!SYNC_TIMING_ID_PATTERN.test(batchId)) throw new ValidationError('invalid_request', 'Invalid sync timing batch ID.');
    if (!Array.isArray(value.attempts) || value.attempts.length === 0 || value.attempts.length > SYNC_TIMING_MAX_ATTEMPTS) {
      throw new ValidationError('invalid_request', 'attempts must be a bounded non-empty array.');
    }
    const attempts = value.attempts.map((attempt) => parseSyncTimingAttempt(attempt));
    if (new Set(attempts.map((attempt) => attempt.attempt_id)).size !== attempts.length) {
      throw new ValidationError('invalid_request', 'Sync timing attempt IDs must be distinct.');
    }
    return {
      ...fields,
      schema_version: SYNC_TIMING_DIAGNOSTIC_SCHEMA_VERSION,
      flow: 'sync', stage: 'sync_request', failure_code: 'sync_timing', error_class: 'unknown', retryable: false, breadcrumbs: [],
      batch_id: batchId,
      attempts
    };
  }
  if (value.schema_version === TROUBLESHOOTING_DIAGNOSTIC_SCHEMA_VERSION) {
    assertExactKeys(value, EVENT_V2_KEYS);
    const fields = parseEventFields(value, diagnosticFailureCodesV2);
    return {
      ...fields,
      schema_version: TROUBLESHOOTING_DIAGNOSTIC_SCHEMA_VERSION,
      flow: 'recovery',
      stage: 'recovery',
      failure_code: 'troubleshooting_snapshot',
      error_class: fields.error_class as 'blocked_error' | 'unknown',
      retryable: false,
      breadcrumbs: [],
      context: parseTroubleshootingContext(value.context)
    };
  }
  throw new ValidationError('unsupported_diagnostic_schema', 'Unsupported diagnostic schema version.');
}

function parseEventFields<const T extends readonly DiagnosticFailureCode[]>(
  value: Record<string, unknown>,
  allowedFailureCodes: T
): DiagnosticEventFields<T[number]> {
  const eventId = readBoundedString(value, 'event_id', 40);
  if (!EVENT_ID_PATTERN.test(eventId)) {
    throw new ValidationError('invalid_request', 'Invalid diagnostic event ID.');
  }
  if (typeof value.retryable !== 'boolean') {
    throw new ValidationError('invalid_request', 'retryable must be a boolean.');
  }
  if (!Array.isArray(value.breadcrumbs) || value.breadcrumbs.length > DIAGNOSTIC_MAX_BREADCRUMBS) {
    throw new ValidationError('invalid_request', 'breadcrumbs must be a bounded array.');
  }
  const flow = readEnum(value, 'flow', diagnosticFlows);
  const stage = readEnum(value, 'stage', diagnosticStages);
  const failureCode = readEnum(value, 'failure_code', allowedFailureCodes);
  const errorClass = readEnum(value, 'error_class', diagnosticErrorClasses);
  const breadcrumbs = value.breadcrumbs.map((item) => parseBreadcrumb(item));
  if (
    value.schema_version === TROUBLESHOOTING_DIAGNOSTIC_SCHEMA_VERSION &&
    (
      flow !== 'recovery' ||
      stage !== 'recovery' ||
      failureCode !== 'troubleshooting_snapshot' ||
      (errorClass !== 'blocked_error' && errorClass !== 'unknown') ||
      value.retryable ||
      breadcrumbs.length > 0
    )
  ) {
    throw new ValidationError('invalid_request', 'Invalid troubleshooting diagnostic envelope.');
  }
  return {
    event_id: eventId,
    plugin_version: readVersion(value, 'plugin_version', value.schema_version === DIAGNOSTIC_SCHEMA_VERSION),
    obsidian_version: readVersion(value, 'obsidian_version', value.schema_version === DIAGNOSTIC_SCHEMA_VERSION),
    platform_family: readEnum(value, 'platform_family', diagnosticPlatforms),
    flow,
    stage,
    failure_code: failureCode,
    error_class: errorClass,
    retryable: value.retryable,
    breadcrumbs
  };
}

function parseSyncTimingAttempt(value: unknown): SyncTimingAttempt {
  assertRecord(value);
  assertExactKeys(value, SYNC_TIMING_ATTEMPT_KEYS);
  const attemptId = readBoundedString(value, 'attempt_id', 36);
  if (!SYNC_TIMING_ID_PATTERN.test(attemptId)) throw new ValidationError('invalid_request', 'Invalid sync timing attempt ID.');
  if (!Array.isArray(value.phases) || value.phases.length > SYNC_TIMING_MAX_PHASES) {
    throw new ValidationError('invalid_request', 'phases must be a bounded array.');
  }
  const phases = value.phases.map((phase) => {
    assertRecord(phase);
    assertExactKeys(phase, SYNC_TIMING_PHASE_KEYS);
    return {
      point: readEnum(phase, 'point', diagnosticPoints),
      elapsed_bucket: readEnum(phase, 'elapsed_bucket', syncTimingDurationBuckets)
    };
  });
  if (new Set(phases.map((phase) => phase.point)).size !== phases.length) {
    throw new ValidationError('invalid_request', 'Sync timing phase points must be distinct.');
  }
  return {
    attempt_id: attemptId,
    trigger: readEnum(value, 'trigger', syncTimingTriggers),
    outcome: readEnum(value, 'outcome', syncTimingOutcomes),
    runtime: readEnum(value, 'runtime', syncTimingRuntimes),
    error_code: readEnum(value, 'error_code', troubleshootingSafeErrorCodes),
    elapsed_bucket: readEnum(value, 'elapsed_bucket', syncTimingDurationBuckets),
    hidden_bucket: readEnum(value, 'hidden_bucket', syncTimingDurationBuckets),
    suspended_bucket: readEnum(value, 'suspended_bucket', syncTimingDurationBuckets),
    scan_mode: readEnum(value, 'scan_mode', syncTimingScanModes),
    apply_mode: readEnum(value, 'apply_mode', syncTimingApplyModes),
    scan_files_bucket: readEnum(value, 'scan_files_bucket', syncTimingCountBuckets),
    target_changes_bucket: readEnum(value, 'target_changes_bucket', syncTimingCountBuckets),
    event_lag_bucket: readEnum(value, 'event_lag_bucket', syncTimingCountBuckets),
    phases
  };
}

function parseTroubleshootingContext(value: unknown): TroubleshootingDiagnosticContext {
  assertRecord(value);
  assertExactKeys(value, value.recovery_summary === undefined ? TROUBLESHOOTING_CONTEXT_KEYS : [...TROUBLESHOOTING_CONTEXT_KEYS, 'recovery_summary']);
  const attemptId = readBoundedString(value, 'attempt_id', 36);
  if (!ATTEMPT_ID_PATTERN.test(attemptId)) {
    throw new ValidationError('invalid_request', 'Invalid troubleshooting attempt ID.');
  }
  if (typeof value.paired !== 'boolean') {
    throw new ValidationError('invalid_request', 'paired must be a boolean.');
  }
  assertRecord(value.cursor_relations);
  assertExactKeys(value.cursor_relations, CURSOR_RELATION_KEYS);
  return {
    ...(value.recovery_summary === undefined ? {} : { recovery_summary: parseRecoverySummary(value.recovery_summary) }),
    attempt_id: attemptId,
    trigger: readEnum(value, 'trigger', troubleshootingTriggers),
    phase: readEnum(value, 'phase', troubleshootingPhases),
    outcome: readEnum(value, 'outcome', troubleshootingOutcomes),
    safe_error_code: readEnum(value, 'safe_error_code', troubleshootingSafeErrorCodes),
    client_state: readEnum(value, 'client_state', troubleshootingClientStates),
    lease_state: readEnum(value, 'lease_state', troubleshootingLeaseStates),
    state_source: readEnum(value, 'state_source', troubleshootingStateSources),
    paired: value.paired,
    status_class: readEnum(value, 'status_class', troubleshootingStatusClasses),
    queue_state: readEnum(value, 'queue_state', troubleshootingQueueStates),
    apply_journal: readEnum(value, 'apply_journal', troubleshootingJournalStates),
    onboarding_journal: readEnum(value, 'onboarding_journal', troubleshootingOnboardingStates),
    transfer_journal: readEnum(value, 'transfer_journal', troubleshootingPresenceStates),
    pending_applied_ack: readEnum(value, 'pending_applied_ack', troubleshootingPresenceStates),
    cursor_guard: readEnum(value, 'cursor_guard', troubleshootingCursorGuardStates),
    reconcile_guard: readEnum(value, 'reconcile_guard', troubleshootingReconcileGuards),
    reconcile_timestamp: readEnum(value, 'reconcile_timestamp', troubleshootingGuardChecks),
    reconcile_error: readEnum(value, 'reconcile_error', troubleshootingGuardChecks),
    reconcile_cursors: readEnum(value, 'reconcile_cursors', troubleshootingGuardChecks),
    server_device_status: readEnum(value, 'server_device_status', troubleshootingServerDeviceStatuses),
    server_vault_status: readEnum(value, 'server_vault_status', troubleshootingServerVaultStatuses),
    request_outcome: readEnum(value, 'request_outcome', troubleshootingRequestOutcomes),
    http_status: readEnum(value, 'http_status', troubleshootingHttpStatuses),
    cursor_relations: {
      local_head_to_local_main: readEnum(value.cursor_relations, 'local_head_to_local_main', troubleshootingCursorRelations),
      server_ref_to_local_head: readEnum(value.cursor_relations, 'server_ref_to_local_head', troubleshootingCursorRelations),
      local_main_to_server_main: readEnum(value.cursor_relations, 'local_main_to_server_main', troubleshootingCursorRelations),
      event_to_applied: readEnum(value.cursor_relations, 'event_to_applied', troubleshootingSequenceRelations),
      event_to_server: readEnum(value.cursor_relations, 'event_to_server', troubleshootingSequenceRelations)
    }
  };
}

function parseRecoverySummary(value: unknown): RecoveryDiagnosticSummary {
  assertRecord(value);
  assertExactKeys(value, ['apply_read', 'transfer_read', 'consent', 'checkpoint', 'apply_error']);
  const reads = ['valid', 'absent', 'invalid', 'unreadable', 'oversized'] as const;
  return {
    apply_read: readEnum(value, 'apply_read', reads),
    transfer_read: readEnum(value, 'transfer_read', reads),
    consent: readEnum(value, 'consent', ['saved', 'missing', 'unknown'] as const),
    checkpoint: readEnum(value, 'checkpoint', ['complete', 'partial', 'unknown'] as const),
    apply_error: readEnum(value, 'apply_error', troubleshootingSafeErrorCodes)
  };
}

export function diagnosticPayloadBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function parseBreadcrumb(value: unknown): DiagnosticBreadcrumb {
  assertRecord(value);
  assertExactKeys(value, BREADCRUMB_KEYS);
  return {
    point: readEnum(value, 'point', diagnosticPoints),
    outcome: readEnum(value, 'outcome', diagnosticOutcomes),
    value_kind: readEnum(value, 'value_kind', diagnosticValueKinds),
    size_bucket: readEnum(value, 'size_bucket', diagnosticSizeBuckets),
    error_code: readEnum(value, 'error_code', diagnosticIoCodes)
  };
}

function assertExactKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedKeys = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      throw new ValidationError('invalid_request', `Unknown field: ${key}.`);
    }
  }
  for (const key of allowed) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      throw new ValidationError('invalid_request', `Missing field: ${key}.`);
    }
  }
}

function readBoundedString(record: Record<string, unknown>, key: string, maxLength: number): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new ValidationError('invalid_request', `Invalid field: ${key}.`);
  }
  return value;
}

function readVersion(record: Record<string, unknown>, key: string, allowLegacySuffix: boolean): string {
  const value = readBoundedString(record, key, 80);
  const pattern = allowLegacySuffix ? LEGACY_VERSION_PATTERN : TROUBLESHOOTING_VERSION_PATTERN;
  if (!pattern.test(value)) {
    throw new ValidationError('invalid_request', `Invalid field: ${key}.`);
  }
  return value;
}

function readEnum<const T extends readonly string[]>(record: Record<string, unknown>, key: string, values: T): T[number] {
  const value = record[key];
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
    throw new ValidationError('invalid_request', `Invalid field: ${key}.`);
  }
  return value as T[number];
}
