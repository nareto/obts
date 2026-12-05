import { AsyncLocalStorage } from 'node:async_hooks';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';

import {
  API_VERSION,
  type ConnectionStatusResponse,
  type CreateConnectionResponse
} from '../shared/types.js';
import { PLUGIN_VERSION } from '../../obsidian-plugin/src/version.js';
import { NodeDataAdapter } from './nodeDataAdapter.js';
import type { ManagedHeadlessOwnership } from './managedHeadlessOwnership.js';

export type ObtsPluginSettings = {
  serverUrl: string;
  deviceId?: string;
  vaultId?: string;
  deviceName: string;
};

export type LocalPluginState = {
  user_id: string | null;
  vault_id: string | null;
  device_id: string | null;
  device_name?: string | null;
  device_ref: string | null;
  server_device_ref: string | null;
  local_main: string | null;
  local_head: string | null;
  initial_import_confirmed: boolean;
  status_label: string;
  last_error_code: string | null;
  apply_validation_reason?: string | null;
  last_error_details?: Record<string, unknown> | null;
  last_event_seq: number;
  last_applied_event_seq: number;
  unpaired_baseline_vault_id?: string | null;
  unpaired_baseline_main?: string | null;
  updated_at: string;
};

export type OnboardingStage =
  | 'awaiting_browser'
  | 'approved'
  | 'analyzing'
  | 'awaiting_confirmation'
  | 'registering'
  | 'applying_uploading'
  | 'uploading_proposal'
  | 'awaiting_conflict'
  | 'complete'
  | 'blocked';

export type OnboardingAnalysis = {
  selection: 'new_vault' | 'existing_vault';
  vaultId: string | null;
  vaultName: string;
  expectedMain: string | null;
  rootCommit: string | null;
  classification:
    | 'new_empty'
    | 'new_with_content'
    | 'server_to_empty'
    | 'use_server_direct'
    | 'identical'
    | 'stale_baseline'
    | 'shared_baseline_divergent'
    | 'independent_divergent';
  proposalBase: string | null;
  localFingerprint: string;
  localFileCount: number;
  localBytes: number;
};

export type OnboardingAnalysisLocalSummary = {
  fingerprint: string | null;
  file_count: number;
  bytes: number;
};

export type OnboardingJournal = {
  version: 1;
  stage: OnboardingStage;
  connection: Record<string, unknown>;
  early_disposition?: 'use_server' | null;
  pending_summary?: OnboardingAnalysisLocalSummary | null;
  analysis: OnboardingAnalysis | null;
  selected_mode: 'initialize' | 'use_server' | 'merge' | null;
  registered_device_id?: string | null;
  proposal_commit?: string | null;
  last_error_code: string | null;
  updated_at: string;
};

export type QueueState = {
  pending_commit: string | null;
  pending_proposal_base?: string | null;
  pending_rename_pairs?: Array<{ source_path: string; destination_path: string }>;
  pending_capture_id?: string | null;
  expected_device_ref: string | null;
  status: 'idle' | 'queued_local' | 'uploading' | 'uploaded' | 'merged' | 'conflicted' | 'blocked_recovery';
  attempts: number;
  change_seq?: number;
  changed_paths?: string[];
  updated_at: string;
};

export type RebuildResult = {
  status: string;
  main: string;
  recoveryCommit?: string;
  preservedPendingCommit?: string;
};

export type SyncResult = { status: string; main?: string; conflictId?: string };

export type IndexDelta = {
  head: string | null;
  base: string | null;
  mode: 'incremental' | 'rebuild' | 'diverged' | 'unavailable';
  files: Array<{ path: string; oid: string }>;
  changes: Array<{
    path: string;
    kind: 'add' | 'modify' | 'delete';
    oid: string | null;
  }>;
};

export type CommitTrailer = {
  key: string;
  value: string;
};

export type LocalRenamePair = {
  source_path: string;
  destination_path: string;
};

export type QueueLocalChangesRequest = {
  paths?: string[];
  rename_pairs?: LocalRenamePair[];
  directories_changed?: boolean;
  commit_trailers?: CommitTrailer[];
};

export type QueueLocalChangesResult = {
  status: 'queued_local';
  paths: number;
  rename_pairs: number;
  directory_intents: number;
  commit_trailers: number;
};

export type HeadlessMaintenanceResult = {
  applied: boolean;
  sync_performed: boolean;
  scan_mode: 'none' | 'incremental' | 'full';
  status: string;
  local_head: string | null;
};

type SharedClientCore = {
  initialize(): Promise<void>;
  readState(): Promise<LocalPluginState>;
  readPrimaryState(): Promise<LocalPluginState | null>;
  readBackupState(): Promise<LocalPluginState | null>;
  readQueue(): Promise<QueueState>;
  readPendingOnboarding(): Promise<{ journal: OnboardingJournal; secret: string } | null>;
  readDeviceToken(): Promise<string>;
  startOnboarding(localVaultName?: string, earlyDisposition?: 'use_server' | null): Promise<CreateConnectionResponse>;
  pollOnboarding(connectionId: string, secret: string): Promise<ConnectionStatusResponse>;
  analyzeOnboarding(connectionId: string, secret: string): Promise<OnboardingAnalysis>;
  finishOnboarding(
    connectionId: string,
    secret: string,
    analysis: OnboardingAnalysis | null | undefined,
    mode: 'initialize' | 'use_server' | 'merge' | undefined
  ): Promise<SyncResult>;
  cancelOnboarding(): Promise<void>;
  recordLocalChangeHint(paths: string[]): Promise<void>;
  recordLocalRenameHint(sourcePath: string, destinationPath: string): Promise<void>;
  queueLocalChanges(request: QueueLocalChangesRequest): Promise<QueueLocalChangesResult>;
  syncOnce(options?: { confirmInitialImport?: boolean; fullAudit?: boolean; hintedCapture?: boolean }): Promise<SyncResult>;
  pullAndApply(allowDestructive: boolean): Promise<boolean>;
  reconcileDeviceBlocked(fromCaughtError?: boolean, triggeringErrorCode?: string | null): Promise<{ applied: boolean; status: string }>;
  pollRemoteEventsAndApply(options?: { deltaApply?: boolean }): Promise<{ applied: boolean; status: string }>;
  replaceLocalWithServer(): Promise<{ status: string; main: string }>;
  rebuildFromServerMain(): Promise<RebuildResult>;
  renameCurrentDevice(deviceName: string): Promise<string>;
  unpairCurrentDevice(): Promise<{ status: 'Not paired' }>;
  resetLocalPairingState(): Promise<{ status: 'Not paired'; recoveryBundleId: string | null }>;
  reportDeviceStatus(): Promise<void>;
  reportDeviceStatusIfDue(): Promise<void>;
  flushDeviceStatusReports(): Promise<void>;
  stopDeviceStatusReports(): void;
  markBlocked(code: string, details?: Record<string, unknown>): Promise<void>;
  backgroundScanDecision(): Promise<{ required: boolean; mode: 'none' | 'incremental' | 'full' }>;
};

type SharedClientInternals = SharedClientCore & {
  createLocalCommit(...args: any[]): Promise<any>;
  importPack(...args: any[]): Promise<any>;
  readBlob(...args: any[]): Promise<any>;
  updateRef(...args: any[]): Promise<any>;
  createRecoveryBundle(...args: any[]): Promise<any>;
  writeTargetFilesFromJournal(...args: any[]): Promise<any>;
  writeState(state: unknown): Promise<void>;
  pull(...args: any[]): Promise<any>;
  pullChunk(input: Record<string, unknown>): Promise<any>;
  putPushChunk(input: Record<string, unknown>): Promise<any>;
  completeConnection(...args: any[]): Promise<any>;
  getDeviceSelf(token: string): Promise<any>;
  commitExists(commit: string): Promise<boolean>;
  isAncestor(ancestor: string, descendant: string): Promise<boolean>;
  listTreeBlobOids(commit: string): Promise<Map<string, string>>;
};

type MutableMethod = (...args: any[]) => any;

type PathMutationGate = { ready: Promise<void>; release(): void };

type SharedModule = {
  installPathMutationGate: (adapter: NodeDataAdapter, owner: object) => PathMutationGate;
  ObtsClientCore: new (plugin: NodePluginHost) => SharedClientCore;
  PluginBlockedError: new (code: string, message: string) => Error & { code: string };
  TransportError: new (status: number, code: string, message: string, details?: unknown) => Error & {
    status: number;
    code: string;
    details?: unknown;
  };
};

type NodePluginHost = ReturnType<typeof createNodePluginHost>;

export const HEADLESS_REQUEST_DEADLINES_MS = { control: 60_000, transfer: 180_000 } as const;

export type HeadlessRequestClass = keyof typeof HEADLESS_REQUEST_DEADLINES_MS;

export type HeadlessClientOptions = {
  requestDeadlinesMs?: Partial<Record<HeadlessRequestClass, number>>;
};

type RequestScopeState = {
  signal: AbortSignal;
  deadlinesMs: Record<HeadlessRequestClass, number>;
};

const requestScope = new AsyncLocalStorage<RequestScopeState>();

const TRANSFER_PATHNAMES = [
  /^(?:\/.*)?\/api\/v1\/connections\/[^/]+\/bootstrap(?:-chunk)?$/u,
  /^(?:\/.*)?\/api\/v1\/vaults\/[^/]+\/sync\/(?:pull|pull-chunk|push)$/u,
  /^(?:\/.*)?\/api\/v1\/vaults\/[^/]+\/sync\/push-transfers(?:\/.*)?$/u
];

export function classifyHeadlessRequest(_method: string, url: string): HeadlessRequestClass {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return 'control';
  }
  return TRANSFER_PATHNAMES.some((pattern) => pattern.test(pathname)) ? 'transfer' : 'control';
}

function requestTimeoutError(requestClass: HeadlessRequestClass, deadlineMs: number): Error {
  return Object.assign(new Error(`The ${requestClass} request exceeded its ${deadlineMs} ms deadline.`), {
    name: 'TimeoutError',
    requestClass,
    deadlineMs
  });
}

function requestAbortError(): Error {
  return Object.assign(new Error('The request was aborted because the headless client is stopping.'), { name: 'AbortError' });
}

const shared = loadSharedModule();
export const PluginBlockedError = shared.PluginBlockedError;
export const TransportError = shared.TransportError;

export class ObtsPluginClient {
  readonly settings: ObtsPluginSettings;
  private readonly host: NodePluginHost;
  readonly client: SharedClientInternals;
  readonly git: Record<string, MutableMethod>;
  readonly recovery: Record<string, MutableMethod>;
  readonly transport: Record<string, MutableMethod>;
  private readonly requestAbortController = new AbortController();
  private readonly requestScopeState: RequestScopeState;

  constructor(
    vaultDir: string,
    settings: ObtsPluginSettings,
    managedHeadlessOwner?: ManagedHeadlessOwnership | null,
    options?: HeadlessClientOptions
  ) {
    this.settings = settings;
    const deadlinesMs = { ...HEADLESS_REQUEST_DEADLINES_MS } as Record<HeadlessRequestClass, number>;
    for (const requestClass of Object.keys(deadlinesMs) as HeadlessRequestClass[]) {
      const override = options?.requestDeadlinesMs?.[requestClass];
      if (typeof override === 'number' && Number.isFinite(override) && override > 0) deadlinesMs[requestClass] = override;
    }
    this.requestScopeState = { signal: this.requestAbortController.signal, deadlinesMs };
    this.host = createNodePluginHost(vaultDir, settings);
    this.host.managedHeadlessOwner = managedHeadlessOwner ?? null;
    this.host.pathMutationGate = shared.installPathMutationGate(this.host.app.vault.adapter, this.host);
    this.host.flushOpenMarkdownEditorsToDisk = () => this.flushEditorBuffersToDisk();
    this.client = new shared.ObtsClientCore(this.host) as SharedClientInternals;
    this.git = exposeMutableMethods(this.client, ['createLocalCommit', 'importPack', 'readBlob']);
    this.git.setLocalHead = (commit: string) => this.client.updateRef('refs/heads/local', commit, null, true);
    this.git.setLocalMain = (commit: string) => this.client.updateRef('refs/heads/main', commit, null, true);
    this.recovery = {};
    exposeCompatibleRecovery(this.recovery, this.client);
    this.transport = exposeMutableMethods(this.client, ['pullChunk', 'putPushChunk', 'completeConnection']);
    exposeCompatiblePull(this.transport, this.client);
    exposeDirectMutableMethod(this, this.client, 'writeTargetFilesFromJournal');
  }

  stopDeviceStatusReports(): void {
    this.client.stopDeviceStatusReports();
  }

  runInRequestScope<T>(fn: () => Promise<T>): Promise<T> {
    return requestScope.run(this.requestScopeState, fn);
  }

  abortRequests(): void {
    if (!this.requestAbortController.signal.aborted) this.requestAbortController.abort(requestAbortError());
  }

  get unloaded(): boolean {
    return this.host.unloaded;
  }

  set unloaded(value: boolean) {
    this.host.unloaded = value;
  }

  setProgressListener(listener: ((status: string, diagnosticPoint: string) => void) | null): void {
    this.host.operationProgressListener = listener;
  }

  flushEditorBuffersToDisk(): Promise<void> {
    return Promise.resolve();
  }

  initialize(): Promise<void> {
    return this.client.initialize();
  }

  readState(): Promise<LocalPluginState> {
    return this.client.readState();
  }

  readPrimaryState(): Promise<LocalPluginState | null> {
    return this.client.readPrimaryState();
  }

  readBackupState(): Promise<LocalPluginState | null> {
    return this.client.readBackupState();
  }

  readQueue(): Promise<QueueState> {
    return this.client.readQueue();
  }

  readPendingOnboarding(): Promise<{ journal: OnboardingJournal; secret: string } | null> {
    return this.client.readPendingOnboarding();
  }

  readDeviceToken(): Promise<string> {
    return this.client.readDeviceToken();
  }

  startOnboarding(localVaultName?: string, earlyDisposition?: 'use_server' | null): Promise<CreateConnectionResponse> {
    if (localVaultName?.trim()) this.host.vaultName = localVaultName.trim();
    return this.client.startOnboarding(localVaultName, earlyDisposition);
  }

  pollOnboarding(connectionId: string, secret: string): Promise<ConnectionStatusResponse> {
    return this.client.pollOnboarding(connectionId, secret);
  }

  analyzeOnboarding(connectionId: string, secret: string): Promise<OnboardingAnalysis> {
    return this.client.analyzeOnboarding(connectionId, secret);
  }

  finishOnboarding(input: {
    connectionId: string;
    secret: string;
    analysis?: OnboardingAnalysis | null;
    mode?: 'initialize' | 'use_server' | 'merge';
  }): Promise<SyncResult> {
    return this.client.finishOnboarding(input.connectionId, input.secret, input.analysis, input.mode);
  }

  cancelOnboarding(): Promise<void> {
    return this.client.cancelOnboarding();
  }

  recordLocalChangeHint(paths: string[]): Promise<void> {
    return this.client.recordLocalChangeHint(paths);
  }

  recordLocalRenameHint(sourcePath: string, destinationPath: string): Promise<void> {
    return this.client.recordLocalRenameHint(sourcePath, destinationPath);
  }

  queueLocalChanges(request: QueueLocalChangesRequest): Promise<QueueLocalChangesResult> {
    return this.client.queueLocalChanges(request);
  }

  syncOnce(options?: { confirmInitialImport?: boolean; fullAudit?: boolean; hintedCapture?: boolean }): Promise<SyncResult> {
    return this.client.syncOnce(options);
  }

  pullAndApply(options: { allowDestructive: boolean }): Promise<boolean> {
    return this.client.pullAndApply(options.allowDestructive);
  }

  reconcileDeviceBlocked(fromCaughtError = false, triggeringErrorCode: string | null = null): Promise<{ applied: boolean; status: string }> {
    return this.client.reconcileDeviceBlocked(fromCaughtError, triggeringErrorCode);
  }

  pollRemoteEventsAndApply(): Promise<{ applied: boolean; status: string }> {
    return this.client.pollRemoteEventsAndApply();
  }

  replaceLocalWithServer(): Promise<{ status: string; main: string }> {
    return this.client.replaceLocalWithServer();
  }

  rebuildFromServerMain(): Promise<RebuildResult> {
    return this.client.rebuildFromServerMain();
  }

  renameCurrentDevice(deviceName: string): Promise<string> {
    return this.client.renameCurrentDevice(deviceName);
  }

  unpairCurrentDevice(): Promise<{ status: 'Not paired' }> {
    return this.client.unpairCurrentDevice();
  }

  resetLocalPairingState(): Promise<{ status: 'Not paired'; recoveryBundleId: string | null }> {
    return this.client.resetLocalPairingState();
  }

  reportDeviceStatus(): Promise<void> {
    return this.client.reportDeviceStatus();
  }

  markBlocked(code: string, details?: Record<string, unknown>): Promise<void> {
    return this.client.markBlocked(code, details);
  }

  async readIndexDelta(fromCommit: string | null = null): Promise<IndexDelta> {
    const state = await this.client.readState();
    const head = state.local_head;
    if (!head || !(await this.client.commitExists(head))) {
      return { head: null, base: null, mode: 'unavailable', files: [], changes: [] };
    }
    const targetEntries = await this.client.listTreeBlobOids(head);
    let base: string | null = null;
    let mode: IndexDelta['mode'] = 'rebuild';
    let priorEntries = new Map<string, string>();
    if (typeof fromCommit === 'string') {
      if (!(await this.client.commitExists(fromCommit)) || !(await this.client.isAncestor(fromCommit, head))) {
        return { head, base: fromCommit, mode: 'diverged', files: [], changes: [] };
      }
      base = fromCommit;
      mode = 'incremental';
      priorEntries = await this.client.listTreeBlobOids(fromCommit);
    }
    const files = [...targetEntries.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([path, oid]) => ({ path, oid }));
    const paths = [...new Set([...priorEntries.keys(), ...targetEntries.keys()])].sort();
    const changes: IndexDelta['changes'] = [];
    for (const path of paths) {
      const before = priorEntries.get(path);
      const after = targetEntries.get(path);
      if (before === after) continue;
      changes.push({
        path,
        kind: before === undefined ? 'add' : after === undefined ? 'delete' : 'modify',
        oid: after ?? null
      });
    }
    return { head, base, mode, files, changes };
  }

  async maintenanceTick(): Promise<HeadlessMaintenanceResult> {
    try {
      const [queue, decision] = await Promise.all([
        this.client.readQueue(),
        this.client.backgroundScanDecision()
      ]);
      const syncPerformed = Boolean(
        queue.pending_commit || queue.status === 'queued_local' || decision.required
      );
      const result = syncPerformed
        ? await this.client.syncOnce(decision.required
          ? { fullAudit: decision.mode === 'full' }
          : { fullAudit: false, hintedCapture: true })
        : await this.client.pollRemoteEventsAndApply({ deltaApply: true });
      if (!syncPerformed) {
        if ((result as { applied?: boolean }).applied) await this.client.reportDeviceStatus().catch(() => undefined);
        else await this.client.reportDeviceStatusIfDue().catch(() => undefined);
      }
      const state = await this.client.readState();
      return {
        applied: !syncPerformed && Boolean((result as { applied?: boolean }).applied),
        sync_performed: syncPerformed,
        scan_mode: decision.mode,
        status: state.status_label,
        local_head: state.local_head
      };
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error &&
          (error.code === 'catchup_local_changes' || error.code === 'catchup_recovery_required')) {
        try {
          const recoveryRequired = error.code === 'catchup_recovery_required';
          const state = await this.client.readState();
          await this.client.writeState({
            ...state,
            status_label: recoveryRequired ? 'Out of sync — local recovery required' : 'Out of sync',
            last_error_code: error.code,
            apply_validation_reason: null,
            last_error_details: null,
            updated_at: new Date().toISOString()
          });
        } catch {}
      }
      throw error;
    }
  }

  writeState(state: unknown): Promise<void> {
    return this.client.writeState(state);
  }
}

function exposeMutableMethods(target: SharedClientInternals, names: string[]): Record<string, MutableMethod> {
  const exposed: Record<string, MutableMethod> = {};
  for (const name of names) exposeDirectMutableMethod(exposed, target, name);
  return exposed;
}

function exposeDirectMutableMethod(owner: object, target: SharedClientInternals, name: string): void {
  Object.defineProperty(owner, name, {
    configurable: true,
    enumerable: true,
    get: () => (target[name as keyof SharedClientInternals] as MutableMethod).bind(target),
    set: (method: MutableMethod) => {
      (target as unknown as Record<string, MutableMethod>)[name] = method;
    }
  });
}

function exposeCompatibleRecovery(owner: Record<string, MutableMethod>, target: SharedClientInternals): void {
  Object.defineProperty(owner, 'createRecoveryBundle', {
    configurable: true,
    enumerable: true,
    get: () => {
      const createRecoveryBundle = target.createRecoveryBundle.bind(target);
      return (input: Record<string, any>) => createRecoveryBundle(
        input.operationType,
        input.targetMain,
        input.affectedPaths,
        input.journal ?? null
      );
    },
    set: (method: MutableMethod) => {
      target.createRecoveryBundle = async (operationType, targetMain, affectedPaths, journal = null) => {
        const state = await target.readState();
        return await method({
          vaultId: state.vault_id ?? 'unknown',
          deviceId: state.device_id ?? 'unknown',
          operationType,
          targetMain: targetMain ?? 'unknown',
          priorLocalMain: state.local_main,
          priorLocalDeviceRef: state.server_device_ref,
          affectedPaths,
          platform: process.platform,
          pluginVersion: PLUGIN_VERSION,
          journal
        });
      };
    }
  });
}

function exposeCompatiblePull(owner: Record<string, MutableMethod>, target: SharedClientInternals): void {
  Object.defineProperty(owner, 'pull', {
    configurable: true,
    enumerable: true,
    get: () => {
      const pull = target.pull.bind(target);
      return (input: Record<string, any>) => pull(
        input.vaultId,
        input.deviceId,
        input.deviceToken,
        input.currentLocalMain,
        input.requestedTarget ?? 'latest',
        input.currentEventSeq
      );
    },
    set: (method: MutableMethod) => {
      target.pull = (vaultId, deviceId, deviceToken, currentLocalMain, requestedTarget, currentEventSeq) => method({
        vaultId,
        deviceId,
        deviceToken,
        currentLocalMain,
        requestedTarget,
        currentEventSeq
      });
    }
  });
}

function loadSharedModule(): SharedModule {
  const runtime = {
    Plugin: class {},
    PluginSettingTab: class {},
    Setting: class {},
    Notice: class {},
    Modal: class {},
    Platform: { isMobile: false },
    requestUrl: nodeRequestUrl,
    apiVersion: 'node-headless',
    obtsApiVersion: API_VERSION,
    obtsPluginVersion: PLUGIN_VERSION
  };
  (globalThis as typeof globalThis & { __OBTS_CLIENT_RUNTIME__?: unknown }).__OBTS_CLIENT_RUNTIME__ = runtime;
  try {
    const require = createRequire(import.meta.url);
    for (const candidate of ['../../obsidian-plugin/src/main.cjs', '../../../obsidian-plugin/src/main.cjs']) {
      try {
        return require(candidate) as SharedModule;
      } catch (error) {
        if (!isMissingSharedModule(error, candidate)) throw error;
      }
    }
    throw new Error('Could not locate the shared OBTS client module.');
  } finally {
    delete (globalThis as typeof globalThis & { __OBTS_CLIENT_RUNTIME__?: unknown }).__OBTS_CLIENT_RUNTIME__;
  }
}

function createNodePluginHost(vaultDir: string, settings: ObtsPluginSettings) {
  const adapter = new NodeDataAdapter(vaultDir);
  const host = {
    app: {
      vault: {
        adapter,
        getName: () => host.vaultName
      }
    },
    settings,
    managedHeadlessOwner: null as ManagedHeadlessOwnership | null,
    vaultName: settings.vaultId ?? 'OBTS Headless Vault',
    lifecycleAbortController: new AbortController(),
    unloaded: false,
    pathMutationGate: null as PathMutationGate | null,
    syncQueued: false,
    isApplying: false,
    clientReady: true,
    clientInitialization: null,
    lastCheckingProgressAt: 0,
    deviceNameRevision: 0,
    operationProgressListener: null as ((status: string, diagnosticPoint: string) => void) | null,
    initializationDiagnosticPoint: 'startup',
    setInitializationStage: (label: string, diagnosticPoint?: string) => {
      host.initializationDiagnosticPoint = diagnosticPoint || 'startup';
      host.operationProgressListener?.(label, host.initializationDiagnosticPoint);
    },
    updateInitializationProgress: (message: string) => host.operationProgressListener?.(message, host.initializationDiagnosticPoint),
    setOperationProgress: (status: string, diagnosticPoint: string) => host.operationProgressListener?.(status, diagnosticPoint),
    setStatus: (_status: string) => undefined,
    markFullScanCompleted: () => undefined,
    handlePluginCompatibility: (_compatibility: unknown) => undefined,
    sendTroubleshootingSnapshot: async (_trigger: string, _details?: Record<string, unknown>) => false,
    flushOpenMarkdownEditorsToDisk: async (): Promise<void> => {},
    saveSettings: async (): Promise<void> => {}
  };
  return host;
}

function isMissingSharedModule(error: unknown, candidate: string): boolean {
  return error instanceof Error
    && 'code' in error
    && error.code === 'MODULE_NOT_FOUND'
    && error.message.includes(candidate);
}

async function nodeRequestUrl(options: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
}): Promise<{
  status: number;
  headers: Record<string, string>;
  text: string;
  json?: unknown;
  arrayBuffer: ArrayBuffer;
}> {
  const method = options.method ?? 'GET';
  const scope = requestScope.getStore();
  if (scope?.signal.aborted) throw requestAbortError();
  const requestClass = classifyHeadlessRequest(method, options.url);
  const deadlineMs = (scope?.deadlinesMs ?? HEADLESS_REQUEST_DEADLINES_MS)[requestClass];
  const controller = new AbortController();
  const onScopeAbort = (): void => controller.abort(requestAbortError());
  scope?.signal.addEventListener('abort', onScopeAbort, { once: true });
  const timer = setTimeout(() => controller.abort(requestTimeoutError(requestClass, deadlineMs)), deadlineMs);
  try {
    const request: RequestInit = {
      method,
      signal: controller.signal,
      ...(options.headers === undefined ? {} : { headers: options.headers }),
      ...(options.body === undefined ? {} : { body: options.body })
    };
    const response = await fetch(options.url, request);
    const arrayBuffer = await response.arrayBuffer();
    const text = Buffer.from(arrayBuffer).toString('utf8');
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers.entries()),
      text,
      json,
      arrayBuffer
    };
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
    scope?.signal.removeEventListener('abort', onScopeAbort);
  }
}
