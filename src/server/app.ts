import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import Fastify, { errorCodes, LogController, type FastifyInstance, type FastifyReply, type FastifyRequest, type RouteOptions } from 'fastify';

import { DIAGNOSTIC_MAX_BODY_BYTES } from '../shared/diagnostics.js';
import { newId, nowIso } from '../shared/ids.js';
import { isSyncableVaultPath, PathPolicyViolation } from '../shared/pathPolicy.js';
import { MAX_ROOT_IGNORE_BYTES, RootIgnorePolicyError } from '../shared/rootIgnore.cjs';
import { isRestrictedNamePlatform, NAME_RESTRICTION_RULE_VERSION, RESTRICTED_NAME_PLATFORMS } from '../shared/namePortability.cjs';
import { validateMetadataConflictRules } from './frontmatterTimestampMerge.js';
import {
  describePluginCompatibility,
  isPluginVersionAtLeast,
  LEGACY_PLUGIN_VERSION,
  RECOMMENDED_PLUGIN_VERSION,
  type PluginCompatibility
} from '../shared/pluginCompatibility.js';
import {
  API_VERSION,
  CHUNK_TRANSFER_CAPABILITY,
  type ChunkBootstrapManifest,
  type ChunkPullManifest,
  type ConflictRecord,
  type DevicePullManifest,
  type DevicePullRequest,
  type DirectoryConflictContext,
  type DirectoryIntent,
  type DirectoryIntentAcknowledgement,
  type ConflictResolutionKind,
  type EventEnvelope,
  type ManualFilePlanEntry,
  type NoteHistoryVersion,
  type PerFileResolutionChoice,
  type PerFileResolutionEntry
} from '../shared/types.js';
import {
  assertRecord,
  readCommitId,
  readDisplayName,
  parseChunkBootstrapRequest,
  parseChunkPullRequest,
  parseChunkPushCreateRequest,
  parseDevicePullRequest,
  parseDevicePushManifest,
  parseJsonObject,
  readNonNegativeInteger,
  readOptionalBoolean,
  readOptionalString,
  readString,
  ValidationError
} from '../shared/validators.js';
import { AuthError, AuthService, ownedVaultOrThrow } from './authService.js';
import { ChunkTransferService, type ChunkTransferOptions } from './chunkTransferService.js';
import { ConnectionService } from './connectionService.js';
import { createServerConfig, ensureServerDirectories, type ServerConfig } from './config.js';
import { DashboardEventHub, type DashboardEventOptions } from './dashboardEvents.js';
import { DeviceRemovalService, type DeviceRemovalOptions } from './deviceRemovalService.js';
import { DiagnosticService } from './diagnosticService.js';
import { GitCommandError, GitDurabilityError, GitService, sha256Hex } from './gitService.js';
import { GitMaintenanceScheduler, type GitMaintenanceOptions } from './gitMaintenance.js';
import { LIVE_REF_TRANSITION_GRACE_MS } from './liveRefTransition.js';
import {
  directorySnapshotAtEvent,
  hasDurableDeletionRecord,
  MetadataCleanupError,
  MetadataPublicationError,
  MetadataStore,
  isDeviceRevoked,
  type DeepReadonly,
  type ConnectionRequestRow,
  type DeviceRemovalJob,
  type DeviceRow,
  type MetadataDb,
  type MetadataPersistenceAdapter,
  type SyncOperationRow
} from './metadataStore.js';
import {
  applyReadinessOverride,
  projectDashboardHealth,
  ReadinessSampler,
  type CurrentReadinessOverride,
  type DashboardHealth,
  type ReadinessSource,
  type ReadinessSummary
} from './readinessSampler.js';
import { type Admission, VaultLifecycleCoordinator, type VaultLifecycleOptions } from './vaultLifecycleCoordinator.js';
import { OperationalLog, type OperationalFields, RequestLogContext, pushLogFields, safeErrorFields, safeReportedPluginVersion, silentOperationalLog } from './operationalLog.js';
import {
  commitPreparedNameRepair,
  commitPreparedRevert,
  commitRecoveredDirectoryState,
  isSensitiveHistoryPath,
  recoveredDirectoryEventPayload,
  SyncService
} from './syncService.js';

export type ObtsServer = {
  app: FastifyInstance;
  config: ServerConfig;
  store: MetadataStore;
  git: GitService;
  auth: AuthService;
  connections: ConnectionService;
  diagnostics: DiagnosticService;
  sync: SyncService;
  gitMaintenance: GitMaintenanceScheduler;
  chunkTransfers: ChunkTransferService;
  lifecycle: VaultLifecycleCoordinator;
  readiness: ReadinessSampler;
  dashboardEvents: DashboardEventHub;
};

let dashboardRootPromise: Promise<string> | null = null;

// The same relative place from `src/server` and from `dist/src/server`.
const pluginDistributionRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'obsidian-plugin');
const PLUGIN_FILES = ['main.js', 'manifest.json', 'styles.css'];

async function syncableTargetFileSizes(
  git: GitService,
  vaultId: string,
  commit: string
): Promise<Record<string, number>> {
  const sizes: Record<string, number> = {};
  for (const entry of await git.listTreeEntries(vaultId, commit)) {
    if (entry.type === 'blob' && entry.size !== null && isSyncableVaultPath(entry.path)) {
      sizes[entry.path] = entry.size;
    }
  }
  return sizes;
}

export type CreateObtsServerOptions = {
  operationalLog?: OperationalLog;
  onRoute?: (route: RouteOptions) => void;
  metadataPersistence?: Partial<MetadataPersistenceAdapter>;
  /** Deep readiness sampler tuning. Defaults: start on ready, sample every five minutes. */
  readiness?: { intervalMs?: number; now?: () => number; autoStart?: boolean };
  /** Dashboard event stream tuning (heartbeat, caps, backpressure). Defaults are production values. */
  dashboardEvents?: DashboardEventOptions;
  /** Permanent device removal tuning (drain timeout) and failure-injection checkpoints for tests. */
  deviceRemoval?: DeviceRemovalOptions;
  /** Automatic pack consolidation thresholds (OBTS-PER-MAINT-001). Defaults are production values. */
  gitMaintenance?: GitMaintenanceOptions;
  /** Transfer processing retry backoff. Defaults are production values. */
  transfers?: ChunkTransferOptions;
  /** Vault deletion retry delay. Defaults are production values. */
  vaultLifecycle?: VaultLifecycleOptions;
};

export async function createObtsServer(
  overrides: Partial<ServerConfig> & { dataDir: string },
  options: CreateObtsServerOptions = {}
): Promise<ObtsServer> {
  const log = options.operationalLog ?? silentOperationalLog;
  const requestLog = new RequestLogContext(log);
  const config = createServerConfig(overrides);
  await ensureServerDirectories(config);
  const store = new MetadataStore(config.dataDir, options.metadataPersistence);
  await log.startup('metadata_initialized', async () => await store.initialize());
  const git = new GitService(config);
  const lifecycle = new VaultLifecycleCoordinator(store, git, config, log, options.vaultLifecycle);
  lifecycle.restoreDurableBarriers(await store.snapshot());
  await log.startup('deletions_reconciled', async () => await lifecycle.reconcileDeletingVaultRows());
  lifecycle.restoreDurableBarriers(await store.snapshot());
  await log.startup('receipts_expired', async () => await lifecycle.expireReceipts());
  await log.startup('root_commits_populated', async () => await populateVaultRootCommits(store, git));
  await log.startup('operations_reconciled', async () => await reconcileStartupOperations(store, git, log));
  await log.startup('conflict_refs_protected', async () => await ensureProtectedConflictRefs(store, git, undefined, log));
  await log.startup('integrity_scanned', async () => await markInconsistentVaults(store, git, log));
  const auth = new AuthService(store);
  const connections = new ConnectionService(store, git, config.publicBaseUrl, lifecycle);
  const diagnostics = new DiagnosticService(store, config, log);
  await log.startup('diagnostics_initialized', async () => await diagnostics.initialize());
  const sync = new SyncService(store, git, config.maxUploadBytes, lifecycle, log);
  const gitMaintenance = new GitMaintenanceScheduler({
    git,
    store,
    log,
    runExclusive: async (vaultId, action) => await sync.withVaultSerialization(vaultId, action)
  }, options.gitMaintenance);
  sync.attachGitMaintenance(gitMaintenance);
  await log.startup('operation_history_compacted', async () => {
    const recovered = await store.snapshot();
    for (const vault of recovered.vaults) {
      if (vault.status === 'active' && !hasDurableDeletionRecord(recovered, vault.vault_id)) {
        await sync.archiveStartupHistory(vault.vault_id);
      }
    }
  });
  const chunkTransfers = new ChunkTransferService(config, git, sync, lifecycle, {}, log, options.transfers);
  lifecycle.attachTransferLifecycle(chunkTransfers);
  await log.startup('transfers_initialized', async () => await chunkTransfers.initialize(async (session) =>
    // A projection read: the resolver receives detached rows owned by this caller instead of the
    // shared committed state, and only the four rows it needs are copied.
    await store.read((db) => {
      const vault = db.vaults.find((candidate) => candidate.vault_id === session.vault_id);
      const device = db.devices.find((candidate) => candidate.device_id === session.device_id);
      const user = device ? db.users.find((candidate) => candidate.user_id === device.user_id) : undefined;
      const token = device
        ? db.tokens.find((candidate) => candidate.kind === 'device' && candidate.device_id === device.device_id && candidate.revoked_at === null)
        : undefined;
      if (
        !vault || vault.status !== 'active' || hasDurableDeletionRecord(db, vault.vault_id) ||
        !device || device.vault_id !== vault.vault_id || device.status === 'revoked' || device.revoked_at !== null ||
        !user || user.disabled || user.user_id !== vault.owner_user_id ||
        !token || token.user_id !== user.user_id || token.vault_id !== vault.vault_id
      ) return null;
      return { user, vault, device, token };
    })));
  await log.startup('pending_jobs_started', async () => await lifecycle.startPendingJobs());
  const deviceRemovals = new DeviceRemovalService(store, git, lifecycle, sync, chunkTransfers, options.deviceRemoval, log);
  await log.startup('device_removals_resumed', async () => await deviceRemovals.resumePending());
  const readinessNow = options.readiness?.now ?? Date.now;
  const readiness = new ReadinessSampler({
    run: async (source) => await buildReadinessSummary(config, store, git, lifecycle, chunkTransfers, log, source),
    now: readinessNow,
    // Health is server-wide, so a verdict change is pushed to every open stream as an account invalidation.
    onVerdictChange: () => dashboardEvents.broadcastAccountInvalidation(),
    ...(options.readiness?.intervalMs === undefined ? {} : { intervalMs: options.readiness.intervalMs }),
    onFailure: (error) => log.backgroundFailure('readiness_sample', error)
  });
  const currentReadinessOverride = (): CurrentReadinessOverride | null => {
    if (!store.isReady() || !lifecycle.isReady()) {
      return { detail: 'metadata lifecycle durability is unavailable', failedChecks: 'all' };
    }
    if (git.isDurabilityUnavailable()) {
      return { detail: 'Git repository durability is uncertain', failedChecks: ['git', 'persistent_state'] };
    }
    if (!chunkTransfers.isReady()) {
      return { detail: 'transfer storage is unavailable', failedChecks: ['persistent_state'] };
    }
    return null;
  };
  // Observation-only projection of the newest completed sample. It never starts or awaits a deep
  // check; current authoritative failures and the selected vault's own state override a cached result.
  async function dashboardHealth(vault: { vault_id: string; status: string; current_main: string }): Promise<DashboardHealth> {
    let override = currentReadinessOverride();
    if (override === null && vault.status === 'blocked_integrity') {
      override = { detail: 'vault persistent state is blocked by an integrity failure', failedChecks: ['persistent_state'] };
    }
    if (override === null && vault.status === 'active') {
      try {
        if ((await git.getRef(vault.vault_id, 'refs/heads/main')) !== vault.current_main) {
          const db = await store.snapshot();
          const result = await checkVaultMainRef(db, vault.vault_id, git);
          if (!result.ok) override = { detail: result.error, failedChecks: ['persistent_state'] };
        }
      } catch {
        override = { detail: 'server Git store cannot be read', failedChecks: ['persistent_state'] };
      }
    }
    return projectDashboardHealth({ view: readiness.view(), nowMs: readinessNow(), override });
  }
  const dashboardEvents = new DashboardEventHub(
    store,
    async (sessionId) => await auth.authenticateSession(sessionId, { touch: false }),
    options.dashboardEvents
  );
  const app = Fastify({
    logger: false,
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: () => newId('req')
  });
  if (options.onRoute) app.addHook('onRoute', options.onRoute);
  app.addContentTypeParser(
    'application/x-git-packed-objects',
    { parseAs: 'buffer', bodyLimit: config.transferChunkBytes },
    (_request, body, done) => done(null, body)
  );
  // The Android app labels a body-less POST as form data. An empty body carries no media, so treat it
  // as no body whatever its declared type; any other unregistered type stays unsupported.
  app.addContentTypeParser('*', (request, _payload, done) => {
    if (hasEmptyBody(request)) done(null, undefined);
    else done(new errorCodes.FST_ERR_CTP_INVALID_MEDIA_TYPE(), undefined);
  });
  await app.register(cookie, { secret: config.sessionSecret });
  await app.register(multipart, {
    limits: {
      fileSize: config.maxUploadBytes,
      files: 1,
      fields: 2
    }
  });
  await log.startup('pending_merges_resumed', async () => await sync.resumePendingMerges());

  async function authenticateSession(request: FastifyRequest) {
    const session = await auth.authenticateSession(request.cookies[config.sessionCookieName]);
    requestLog.annotate(request, { user_id: session.user.user_id });
    return session;
  }

  // Every authenticated device request holds a device lease, and every vault-scoped request a vault
  // admission, so permanent device removal and whole-vault deletion can drain exactly the work that may
  // still touch the device ref, identity or vault. Fastify does not run onResponse/onError when a client
  // aborts mid-request (only onRequestAbort), and an aborted request's handler keeps running and may still
  // write. Resources are therefore released exactly once, when the request lifecycle ended (response sent,
  // errored, aborted or the socket closed) AND the route handler is not running. The invariant is that a
  // handler body only ever executes while its fence is held: a request aborted before its handler starts
  // releases immediately and the wrapper below then refuses to run the handler, whereas an aborted request
  // whose handler is already running keeps the fence until that handler settles.
  type RequestFence = {
    lease: Admission | null;
    admission: Admission | null;
    ended: boolean;
    aborted: boolean;
    handler: 'pending' | 'running' | 'done';
    pipelineClosed: boolean;
    released: boolean;
    hijacked: boolean;
  };
  const requestFences = new WeakMap<FastifyRequest, RequestFence>();
  function fenceOf(request: FastifyRequest): RequestFence {
    let fence = requestFences.get(request);
    if (fence === undefined) {
      fence = {
        lease: null, admission: null, ended: false, aborted: false, handler: 'pending',
        pipelineClosed: false, released: false, hijacked: false
      };
      requestFences.set(request, fence);
    }
    return fence;
  }
  function releaseFenceIfSettled(request: FastifyRequest): void {
    const fence = requestFences.get(request);
    if (fence === undefined || fence.released || !fence.ended) return;
    if (fence.handler === 'running' || (fence.handler === 'pending' && !fence.pipelineClosed && !fence.aborted)) return;
    fence.released = true;
    const { admission, lease } = fence;
    fence.admission = null;
    fence.lease = null;
    admission?.release();
    lease?.release();
  }
  function holdForRequest(request: FastifyRequest, kind: 'lease' | 'admission', held: Admission): void {
    const fence = fenceOf(request);
    if (fence.hijacked) {
      held.release();
      throw new Error(`A hijacked (streaming) request must not acquire a device ${kind}.`);
    }
    if (fence.released || fence[kind] !== null) {
      held.release();
      return;
    }
    fence[kind] = held;
  }
  function endRequestLifecycle(request: FastifyRequest, cause: { pipelineClosed?: boolean; aborted?: boolean }): void {
    const fence = fenceOf(request);
    fence.ended = true;
    if (cause.pipelineClosed === true) fence.pipelineClosed = true;
    if (cause.aborted === true) fence.aborted = true;
    releaseFenceIfSettled(request);
  }
  /** Fastify's own thenable test (wrap-thenable), so non-native thenables are tracked like promises. */
  function isThenable(value: unknown): value is PromiseLike<unknown> {
    return value !== null && value !== undefined && typeof (value as { then?: unknown }).then === 'function';
  }
  /**
   * A handler that never started because its request was aborted: nothing to send and nobody to send it to.
   * If the connection is somehow still usable the client must not hang, so that case is an explicit error.
   */
  function skippedHandlerResult(request: FastifyRequest, reply: FastifyReply): Promise<undefined> {
    if (reply.sent || request.raw.aborted || reply.raw.destroyed || request.raw.socket?.destroyed === true) {
      return Promise.resolve(undefined);
    }
    return Promise.reject(new AuthError(503, 'request_cancelled', 'The request was cancelled before it started.'));
  }
  app.addHook('onRoute', (routeOptions) => {
    const handler = routeOptions.handler;
    routeOptions.handler = function fencedHandler(this: unknown, request: FastifyRequest, reply: FastifyReply) {
      const fence = fenceOf(request);
      if (request.raw.aborted === true) endRequestLifecycle(request, { aborted: true });
      const settle = () => {
        fence.handler = 'done';
        releaseFenceIfSettled(request);
      };
      // Never run a handler body unfenced: its lease/admission was already released (or the request died).
      if (fence.released || fence.aborted) {
        settle();
        return skippedHandlerResult(request, reply);
      }
      fence.handler = 'running';
      // A hijacked reply only ends at raw socket close, so a streaming route must hold no lease or admission.
      const hijack = reply.hijack.bind(reply);
      reply.hijack = () => {
        if (fence.lease !== null || fence.admission !== null) {
          throw new Error('A route that hijacks its reply must not hold a device lease or vault admission.');
        }
        fence.hijacked = true;
        return hijack();
      };
      let result: unknown;
      try {
        result = (handler as (this: unknown, request: FastifyRequest, reply: FastifyReply) => unknown).call(this, request, reply);
      } catch (error) {
        settle();
        throw error;
      }
      if (isThenable(result)) {
        return Promise.resolve(result).then((value) => { settle(); return value; }, (error: unknown) => { settle(); throw error; });
      }
      settle();
      return result;
    } as typeof routeOptions.handler;
  });
  async function authenticateDevice(request: FastifyRequest, vaultId?: string) {
    const device = vaultId === undefined
      ? await auth.authenticateDeviceAnyVault(request.headers.authorization)
      : await auth.authenticateDevice(request.headers.authorization, vaultId);
    if (fenceOf(request).lease === null) {
      holdForRequest(request, 'lease', await lifecycle.acquireDeviceLease(device.vault.vault_id, device.device.device_id));
    }
    requestLog.annotate(request, {
      vault_id: device.vault.vault_id, device_id: device.device.device_id, user_id: device.user.user_id,
      plugin_version: safeReportedPluginVersion(device.device.plugin_version ?? 'unknown')
    });
    return device;
  }

  app.addHook('onRequest', async (request, reply) => {
    requestLog.annotate(request, {});
    reply.raw.once('close', () => {
      if (!reply.raw.writableFinished) requestLog.completed(request);
      endRequestLifecycle(request, { aborted: !reply.raw.writableFinished });
    });
  });
  // Set by preClose. Fastify answers requests that arrive while it closes with `connection: close`, but
  // a request admitted before shutdown is answered as keep-alive (fastify >= 5.11.1 no longer cuts it),
  // and `server.close()` only ends connections that are idle when it runs, so that socket would hold the
  // close open for the client's keep-alive window. Closing it with the response ends the wait.
  let shuttingDown = false;
  app.addHook('onSend', async (request, reply, payload) => {
    requestLog.observeErrorPayload(request, reply, payload);
    if (shuttingDown) reply.header('connection', 'close');
    return payload;
  });
  app.addHook('onRequestAbort', async (request) => {
    requestLog.completed(request);
    endRequestLifecycle(request, { aborted: true });
  });

  app.addHook('onRequest', async (request, reply) => {
    setApiCorsHeaders(request, reply);
    const params = request.params as { vaultId?: string };
    const vaultId = params.vaultId;
    const path = request.url.split('?')[0] ?? request.url;
    if (!vaultId || path.startsWith('/api/v1/vault-deletions/') ||
      (request.method === 'DELETE' && /^\/api\/v1\/vaults\/[^/]+$/u.test(path)) ||
      // Device removal drains device work itself and takes vault admission only for short steps, so it
      // must not hold an admission that a concurrent whole-vault deletion would have to wait for.
      (request.method === 'DELETE' && /^\/api\/v1\/vaults\/[^/]+\/devices\/[^/]+$/u.test(path)) ||
      isSyncLifecycleLockingRoute(request.method, path)) return;
    const sessionCookie = request.cookies[config.sessionCookieName];
    const authorization = request.headers.authorization;
    if (sessionCookie) {
      const session = await authenticateSession(request);
      const owned = await store.read((db) =>
        db.vaults.some((candidate) => candidate.vault_id === vaultId && candidate.owner_user_id === session.user.user_id));
      if (!owned) throw new AuthError(404, 'not_found', 'Resource not found.');
      requestLog.annotate(request, { vault_id: vaultId });
      holdForRequest(request, 'admission', await lifecycle.acquireAdmission(vaultId));
      return;
    }
    if (authorization) {
      const device = await authenticateDevice(request, vaultId);
      holdForRequest(request, 'admission', await lifecycle.acquireAdmission(device.vault.vault_id));
    }
  });
  app.addHook('onError', async (request) => endRequestLifecycle(request, { pipelineClosed: true }));
  app.addHook('onResponse', async (request) => endRequestLifecycle(request, { pipelineClosed: true }));
  app.addHook('onResponse', async (request, reply) => requestLog.completed(request, reply));
  lifecycle.startReceiptExpiryMaintenance();
  app.addHook('onReady', async () => {
    if (options.readiness?.autoStart !== false) readiness.start();
  });
  // Streams are long-lived connections that would otherwise keep the HTTP server from closing, and
  // Fastify runs preClose before server.close(), so they are terminated here and not in onClose.
  app.addHook('preClose', async () => {
    shuttingDown = true;
    dashboardEvents.close();
  });
  app.addHook('onClose', async () => {
    dashboardEvents.close();
    // Drain the owned sampler before any dependency it reads (metadata, Git, transfers) closes.
    await readiness.close();
    // Stop scheduling consolidation and let a running one finish before its dependencies close.
    gitMaintenance.close();
    await gitMaintenance.whenIdle();
    await chunkTransfers.close();
    await lifecycle.close();
    await store.close();
  });

  app.setErrorHandler((error, request, reply) => {
    const normalized = error instanceof Error ? error : new Error('Unknown error');
    const deletionMetadataFailure = isVaultDeletionMutation(request) &&
      (normalized instanceof MetadataCleanupError || normalized instanceof MetadataPublicationError);
    const transferDurabilityFailure = isTransferDurabilityRoute(request) && normalized instanceof GitDurabilityError;
    if (!deletionMetadataFailure && !transferDurabilityFailure &&
        !(normalized instanceof AuthError || normalized instanceof ValidationError ||
          normalized instanceof PathPolicyViolation || normalized instanceof RootIgnorePolicyError ||
          isMultipartInvalidJsonError(normalized) || isMultipartLimitError(normalized) ||
          frameworkClientError(normalized) !== null)) {
      requestLog.annotate(request, safeErrorFields(normalized));
    }
    void sendError(
      deletionMetadataFailure
        ? new AuthError(503, 'deletion_unavailable', 'Deletion lifecycle metadata is unavailable.')
        : transferDurabilityFailure
          ? new AuthError(503, 'transfer_unavailable', 'Transfer storage is unavailable.')
          : normalized,
      request,
      reply
    );
  });

  app.options('/api/v1/*', async (_request, reply) => reply.status(204).send());

  app.get('/api/v1/sync/capabilities', async () => chunkTransfers.capabilities());

  app.get('/health/live', async () => ({ status: 'ok' }));

  app.get('/health/ready', async (request, reply) => {
    // Explicit probes want a fresh deep check; concurrent probes and the periodic sample share one run.
    const sampled = applyReadinessOverride(await readiness.sample(), currentReadinessOverride());
    if (sampled.status !== 'ready') {
      requestLog.annotate(request, { error_code: 'not_ready', failed_checks: Object.entries(sampled.checks).filter(([, ok]) => !ok).map(([name]) => name).join(',') });
      return reply.status(503).send({
        status: sampled.status,
        checks: sampled.checks,
        detail: sampled.detail
      });
    }
    return { status: sampled.status, checks: sampled.checks, git_version: sampled.git_version };
  });

  app.get('/api/v1/setup/status', async () => {
    const db = await store.snapshot();
    return { setup_complete: db.setup_complete };
  });

  app.post('/api/v1/setup', async (request, reply) => {
    const body = requestBody(request);
    const setupInput = {
      username: readString(body, 'username'),
      password: readString(body, 'password')
    };
    const result = await auth.setupInitialAdmin(
      typeof body.display_name === 'string' ? { ...setupInput, displayName: body.display_name } : setupInput
    );
    requestLog.annotate(request, { user_id: result.user.user_id });
    setSessionCookie(reply, config, result.sessionId);
    return reply.status(201).send({
      user_id: result.user.user_id,
      csrf_token: result.csrfToken,
      recent_auth_expires_at: result.recentAuthExpiresAt
    });
  });

  app.post('/api/v1/auth/login', async (request, reply) => {
    const body = requestBody(request);
    const result = await auth.login({
      username: readString(body, 'username'),
      password: readString(body, 'password'),
      sourceIp: request.ip
    });
    requestLog.annotate(request, { user_id: result.user.user_id });
    setSessionCookie(reply, config, result.sessionId);
    return {
      user_id: result.user.user_id,
      csrf_token: result.csrfToken,
      recent_auth_expires_at: result.recentAuthExpiresAt
    };
  });

  app.post('/api/v1/auth/reauthenticate', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    const body = requestBody(request);
    const result = await auth.reauthenticateSession({
      sessionId: request.cookies[config.sessionCookieName],
      username: readString(body, 'username'),
      password: readString(body, 'password'),
      sourceIp: request.ip
    });
    return {
      user_id: result.user.user_id,
      csrf_token: result.csrfToken,
      recent_auth_expires_at: result.recentAuthExpiresAt
    };
  });

  app.get('/api/v1/auth/session', async (request) => {
    const session = await authenticateSession(request);
    return {
      user_id: session.user.user_id,
      csrf_token: session.session.csrf_token,
      recent_auth_expires_at: new Date(Date.parse(session.session.recent_auth_at) + 15 * 60 * 1000).toISOString()
    };
  });

  app.post('/api/v1/auth/logout', async (request, reply) => {
    await auth.logout(request.cookies[config.sessionCookieName]);
    reply.clearCookie(config.sessionCookieName, cookieOptions(config));
    return { status: 'ok' };
  });

  app.post('/api/v1/auth/password-reset', async (request) => {
    const body = requestBody(request);
    await auth.resetPassword({
      resetToken: readString(body, 'reset_token'),
      newPassword: readString(body, 'new_password')
    });
    return { status: 'ok' };
  });

  app.post('/api/v1/admin/users', async (request, reply) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    auth.requireRecentAuth(session.session);
    const body = requestBody(request);
    const baseInput = {
      actorUserId: session.user.user_id,
      username: readString(body, 'username'),
      password: readString(body, 'password'),
      isAdmin: body.is_admin === true
    };
    const user = await auth.createUser(
      typeof body.display_name === 'string' ? { ...baseInput, displayName: body.display_name } : baseInput
    );
    return reply.status(201).send({
      user_id: user.user_id,
      username: user.username,
      display_name: user.display_name,
      is_admin: user.is_admin,
      disabled: user.disabled,
      created_at: user.created_at,
      last_login_at: user.last_login_at,
      owned_vault_count: 0
    });
  });

  app.get('/api/v1/admin/users', async (request) => {
    const session = await authenticateSession(request);
    return {
      users: await auth.listUsers(session.user.user_id)
    };
  });

  app.post('/api/v1/admin/users/:userId/disable', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    auth.requireRecentAuth(session.session);
    const { userId } = userPathParams(request);
    return await auth.setUserDisabled({
      actorUserId: session.user.user_id,
      targetUserId: userId,
      disabled: true
    });
  });

  app.post('/api/v1/admin/users/:userId/enable', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    auth.requireRecentAuth(session.session);
    const { userId } = userPathParams(request);
    return await auth.setUserDisabled({
      actorUserId: session.user.user_id,
      targetUserId: userId,
      disabled: false
    });
  });

  app.post('/api/v1/admin/users/:userId/grant-admin', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    auth.requireRecentAuth(session.session);
    const { userId } = userPathParams(request);
    return await auth.setUserAdmin({
      actorUserId: session.user.user_id,
      targetUserId: userId,
      isAdmin: true
    });
  });

  app.post('/api/v1/admin/users/:userId/revoke-admin', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    auth.requireRecentAuth(session.session);
    const { userId } = userPathParams(request);
    return await auth.setUserAdmin({
      actorUserId: session.user.user_id,
      targetUserId: userId,
      isAdmin: false
    });
  });

  app.post('/api/v1/admin/users/:userId/password-reset-tokens', async (request, reply) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    auth.requireRecentAuth(session.session);
    const { userId } = userPathParams(request);
    const result = await auth.createPasswordResetToken({
      actorUserId: session.user.user_id,
      targetUserId: userId
    });
    return reply.status(201).send({
      reset_token: result.token,
      expires_at: result.expiresAt
    });
  });

  app.get('/api/v1/vaults', async (request) => {
    const session = await authenticateSession(request);
    const db = await store.snapshot();
    return {
      vaults: db.vaults
        .filter((vault) => vault.owner_user_id === session.user.user_id)
        .map((vault) => ({
          vault_id: vault.vault_id,
          display_name: vault.display_name,
          owner_user_id: vault.owner_user_id,
          current_main: vault.current_main,
          status: vault.status,
          created_at: vault.created_at,
          updated_at: vault.updated_at
        }))
    };
  });

  app.get('/api/v1/diagnostic-events', async (request) => {
    const session = await authenticateSession(request);
    const query = request.query as Record<string, unknown>;
    const cursor = typeof query.cursor === 'string' && query.cursor.length > 0 ? query.cursor : null;
    const requestedLimit = typeof query.limit === 'string' ? Number(query.limit) : 50;
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) {
      throw new ValidationError('invalid_request', 'limit must be an integer from 1 to 100.');
    }
    return await diagnostics.list(session.user.user_id, cursor, requestedLimit);
  });

  app.delete('/api/v1/diagnostic-events', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    auth.requireRecentAuth(session.session);
    return { status: 'ok', deleted_count: await diagnostics.deleteOwnerEvents(session.user.user_id) };
  });

  app.get('/api/v1/vault-deletions', async (request) => {
    const session = await authenticateSession(request);
    return await lifecycle.listDeletions(session.user.user_id);
  });

  app.get('/api/v1/vault-deletions/:vaultId', async (request) => {
    const session = await authenticateSession(request);
    const { vaultId } = pathParams(request);
    const result = await lifecycle.getDeletion(session.user.user_id, vaultId);
    requestLog.annotate(request, { vault_id: vaultId });
    return result;
  });

  app.delete('/api/v1/vaults/:vaultId', async (request, reply) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    const { vaultId } = pathParams(request);
    const body = requestBody(request);
    const confirmation = typeof body.confirmation === 'string' ? body.confirmation : undefined;
    const result = await lifecycle.beginDeletion({
      ownerUserId: session.user.user_id,
      vaultId,
      ...(confirmation === undefined ? {} : { confirmation })
    });
    requestLog.annotate(request, { vault_id: vaultId });
    return reply.status(result.status === 'deleting' ? 202 : 200).send(result);
  });

  app.post('/api/v1/vaults', async (request, reply) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    const body = requestBody(request);
    const displayName = readDisplayName(body, 'display_name');
    const vaultId = newId('vlt');
    const creation = git.reserveVaultCreation(vaultId);
    try {
      const rootCommit = await git.initializeVault(vaultId);
      const vault = await store.mutate((db) => {
        const timestamp = nowIso();
        const row = {
          vault_id: vaultId,
          owner_user_id: session.user.user_id,
          display_name: displayName,
          status: 'active' as const,
          root_commit: rootCommit,
          current_main: rootCommit,
          created_at: timestamp,
          updated_at: timestamp
        };
        db.vaults.push(row);
        db.audit_log.push({
          audit_id: newId('aud'),
          actor_user_id: session.user.user_id,
          actor_device_id: null,
          vault_id: vaultId,
          action: 'vault_created',
          resource_class: 'vault',
          resource_id: vaultId,
          created_at: timestamp
        });
        store.appendEvent(db, {
          event_type: 'main_advanced',
          vault_id: vaultId,
          resource_ids: { vault_id: vaultId },
          commit_cursors: { main: rootCommit, previous_main: null },
          payload: { reason: 'empty_root' }
        });
        return row;
      });
      requestLog.annotate(request, { vault_id: vault.vault_id });
      return reply.status(201).send(vault);
    } finally {
      creation.release();
    }
  });

  app.patch('/api/v1/vaults/:vaultId', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    const { vaultId } = pathParams(request);
    const vault = await auth.renameVault({
      actorUserId: session.user.user_id,
      vaultId,
      displayName: readDisplayName(requestBody(request), 'display_name')
    });
    return vault;
  });

  app.get('/api/v1/vaults/:vaultId/sync-settings', async (request) => {
    const session = await authenticateSession(request);
    const { vaultId } = pathParams(request);
    return await sync.getVaultSyncSettings(vaultId, session.user.user_id);
  });

  app.post('/api/v1/vaults/:vaultId/sync-settings/preview', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    const { vaultId } = pathParams(request);
    const body = requestBody(request);
    return await sync.previewVaultSyncSettings({
      vaultId, actorUserId: session.user.user_id, expectedMain: readCommitId(body, 'expected_main'),
      expectedRootIgnoreOid: readRequiredNullableCommitId(body, 'expected_root_ignore_oid'),
      rootIgnore: readNullableText(body, 'root_ignore'), metadataConflictRules: readMetadataConflictRules(body)
    });
  });

  app.put('/api/v1/vaults/:vaultId/sync-settings', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    const { vaultId } = pathParams(request);
    const body = requestBody(request);
    return await sync.saveVaultSyncSettings({
      vaultId, actorUserId: session.user.user_id, expectedMain: readCommitId(body, 'expected_main'),
      expectedRootIgnoreOid: readRequiredNullableCommitId(body, 'expected_root_ignore_oid'),
      expectedPreviewTree: readCommitId(body, 'preview_tree'), expectedReviewFingerprint: readBoundedString(body, 'review_fingerprint', 64), rootIgnore: readNullableText(body, 'root_ignore'),
      metadataConflictRules: readMetadataConflictRules(body), expectedMetadataConflictRules: readMetadataConflictRules(body, 'expected_metadata_conflict_rules')
    });
  });

  app.post('/api/v1/vaults/:vaultId/name-repair/preview', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    const { vaultId } = pathParams(request);
    return await sync.previewNameRepair(vaultId, session.user.user_id);
  });

  app.post('/api/v1/vaults/:vaultId/name-repair', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    const { vaultId } = pathParams(request);
    const body = requestBody(request);
    return await sync.applyNameRepair({
      vaultId, actorUserId: session.user.user_id, expectedMain: readCommitId(body, 'expected_main'),
      expectedPreviewTree: readCommitId(body, 'preview_tree'),
      expectedReviewFingerprint: readBoundedString(body, 'review_fingerprint', 64)
    });
  });

  app.get('/api/v1/vaults/:vaultId/main', async (request) => {
    const session = await authenticateSession(request);
    const { vaultId } = pathParams(request);
    const db = await store.snapshot();
    const vault = ownedVaultOrThrow(db, session.user.user_id, vaultId);
    return {
      vault_id: vault.vault_id,
      current_main: vault.current_main,
      status: vault.status
    };
  });

  // One-way invalidation stream. Authentication never touches session liveness, the stream holds no
  // vault admission, and every publication re-reads current authorization (see DashboardEventHub).
  app.get('/api/v1/dashboard/events', async (request, reply) => {
    const session = await auth.authenticateSession(request.cookies[config.sessionCookieName], { touch: false });
    requestLog.annotate(request, { user_id: session.user.user_id });
    dashboardEvents.admit(
      request,
      reply,
      { userId: session.user.user_id, sessionId: session.session.session_id },
      () => requestLog.completed(request, reply)
    );
    return reply;
  });

  app.get('/api/v1/vaults/:vaultId/dashboard', async (request) => {
    const session = await authenticateSession(request);
    const { vaultId } = pathParams(request);
    // Only this owner's vault is projected out of the metadata; the whole database is never cloned.
    const scoped = await store.read((db) => {
      const found = db.vaults.find((candidate) => candidate.vault_id === vaultId && candidate.owner_user_id === session.user.user_id);
      if (!found) return null;
      const directory = db.directory_state_by_vault[found.vault_id];
      return {
        vault: found,
        devices: db.devices.filter((device) => device.vault_id === found.vault_id),
        device_removal_jobs: db.device_removal_jobs.filter((job) => job.vault_id === found.vault_id),
        conflicts: db.conflicts.filter((conflict) => conflict.vault_id === found.vault_id),
        directory_state_by_vault: directory ? { [found.vault_id]: directory } : {},
        events: db.events
          .filter((event) => event.vault_id === found.vault_id)
          .sort((left, right) => right.event_seq - left.event_seq)
          .slice(0, 12)
      };
    });
    if (scoped === null) throw new AuthError(404, 'not_found', 'Resource not found.');
    const { vault } = scoped;
    const devices = await Promise.all(
      scoped.devices
        .filter((device) => device.user_id === session.user.user_id)
        .map(async (device) => {
          const aheadOfMain =
            device.device_ref_head !== null &&
            (await git.ancestryVerdict(vault.vault_id, device.device_ref_head, vault.current_main)) !== 'ancestor';
          const dashboardStatus = isDeviceRevoked(device) ? 'revoked' : device.status;
          const behindMain = dashboardStatus === 'synced' && device.last_applied_main !== vault.current_main;
          const offline = device.last_seen_at !== null && Date.now() - Date.parse(device.last_seen_at) > 24 * 60 * 60 * 1000;
          const localStatusFresh = isFreshDeviceStatus(device.last_status_report_at, device.local_status_label);
          const staleDeviceBlockReport = localStatusFresh && device.local_error_code === 'device_blocked';
          const localErrorCode = localStatusFresh && !staleDeviceBlockReport ? safeReportedErrorCode(device.local_error_code) : null;
          const localStatusLabel = localStatusFresh && !staleDeviceBlockReport
            ? safeReportedStatusLabel(device.local_status_label, localErrorCode)
            : null;
          const localQueueStatus = localStatusFresh ? safeReportedQueueStatus(device.local_queue_status) : null;
          const pendingLocal = localStatusFresh &&
            device.local_head !== null &&
            device.local_head !== device.local_main;
          const convergenceProven = localStatusFresh &&
            localStatusLabel === 'Synced' &&
            (localQueueStatus === 'idle' || localQueueStatus === 'merged') &&
            device.local_main === vault.current_main &&
            device.local_head === vault.current_main &&
            device.last_applied_main === vault.current_main;
          return {
            device_id: device.device_id,
            device_name: device.device_name,
            status: dashboardStatus,
            status_label: dashboardDeviceStatusLabel(dashboardStatus, {
              behindMain,
              offline,
              localStatusFresh,
              localStatusLabel,
              localErrorCode,
              pendingLocal,
              convergenceProven
            }),
            // Legacy status-only revoked rows have no timestamp; the contract allows null.
            revoked_at: device.revoked_at ?? null,
            removal: removalSummary(scoped.device_removal_jobs.find((job) => job.device_id === device.device_id)),
            last_seen_at: device.last_seen_at,
            device_ref_head: device.device_ref_head,
            last_applied_main: device.last_applied_main,
            last_successful_sync_at: device.last_successful_sync_at,
            local_status_label: localStatusLabel,
            local_error_code: localErrorCode,
            local_queue_status: localQueueStatus,
            local_main: localStatusFresh ? device.local_main : null,
            local_head: localStatusFresh ? device.local_head : null,
            plugin_version: device.plugin_version === null ? null : safeReportedPluginVersion(device.plugin_version),
            path_capabilities: localStatusFresh ? safePathCapabilities(device.path_capabilities) : null,
            last_status_report_at: device.last_status_report_at,
            status_report_fresh: localStatusFresh,
            status_report_age_seconds: device.last_status_report_at === null
              ? null
              : Math.max(0, Math.floor((Date.now() - Date.parse(device.last_status_report_at)) / 1000)),
            ahead_of_main: aheadOfMain,
            behind_main: behindMain,
            blocked: device.status === 'review_needed' || device.status === 'blocked_recovery' || isBlockingLocalReport(localStatusLabel, localErrorCode),
            offline
          };
        })
    );
    const allConflicts = scoped.conflicts;
    const conflicts = allConflicts.filter((conflict) => conflict.status === 'open');
    const health = await dashboardHealth(vault);
    const restrictedDevices = scoped.devices
      .filter((device) => device.user_id === session.user.user_id && !isDeviceRevoked(device) &&
        isRestrictedNamePlatform(device.path_capabilities?.platform))
      .map((device) => ({
        device_id: device.device_id,
        device_name: device.device_name,
        platform: String(device.path_capabilities?.platform),
        blocked: isFreshDeviceStatus(device.last_status_report_at) && device.local_error_code === 'unportable_target_paths'
      }));
    const nameDirectories = scoped.directory_state_by_vault[vault.vault_id]?.explicit_dirs ?? [];
    let unportablePathCount: number | null = null;
    try {
      unportablePathCount = await sync.unportablePathCount(vault.vault_id, vault.current_main, nameDirectories);
    } catch {
      // An unreadable main is already reported through health; the dashboard stays readable.
    }
    return {
      vault: {
        vault_id: vault.vault_id,
        display_name: vault.display_name,
        current_main: vault.current_main,
        status: vault.status
      },
      devices,
      recommended_plugin_version: RECOMMENDED_PLUGIN_VERSION,
      unresolved_conflict_count: conflicts.length,
      conflicts: buildDashboardConflicts(scoped, vault.vault_id, await sync.staleConflictReviewIds(scoped, vault, allConflicts), allConflicts),
      recent_activity: buildRecentActivity(scoped, vault.vault_id),
      maintenance: buildMaintenanceRows(health),
      health,
      ...(unportablePathCount === null ? {} : {
        name_portability: {
          rule_version: NAME_RESTRICTION_RULE_VERSION,
          restricted_platforms: [...RESTRICTED_NAME_PLATFORMS],
          unportable_path_count: unportablePathCount,
          restricted_devices: restrictedDevices
        }
      })
    };
  });

  app.post('/api/v1/connections', async (request, reply) => {
    const body = requestBody(request);
    const localSummary = body.local_summary;
    assertRecord(localSummary, 'local_summary');
    const result = await connections.create(
      {
        plugin_version: readString(body, 'plugin_version'),
        device_name: readDisplayName(body, 'device_name'),
        local_vault_name: readString(body, 'local_vault_name'),
        local_summary: {
          has_content: readRequiredBoolean(localSummary, 'has_content'),
          syncable_file_count: readNonNegativeInteger(localSummary, 'syncable_file_count'),
          syncable_bytes: readNonNegativeInteger(localSummary, 'syncable_bytes'),
          has_detached_baseline: readRequiredBoolean(localSummary, 'has_detached_baseline')
        }
      },
      request.ip
    );
    requestLog.annotate(request, { connection_id: result.connection_id });
    return reply.status(201).send(result);
  });

  app.get('/api/v1/connections/:connectionId', async (request) => {
    const { connectionId } = connectionPathParams(request);
    const result = await connections.status(connectionId, readBearerToken(request.headers.authorization), request.ip);
    requestLog.annotate(request, { connection_id: connectionId });
    return result;
  });

  app.get('/api/v1/connections/:connectionId/review', async (request) => {
    const session = await authenticateSession(request);
    const { connectionId } = connectionPathParams(request);
    const renderReview = (connection: Awaited<ReturnType<typeof connections.review>>, db: DeepReadonly<MetadataDb>) => {
      requestLog.annotate(request, { connection_id: connection.connection_id });
      return ({
      connection_id: connection.connection_id,
      verification_code: connection.verification_code,
      status: connection.status,
      plugin_version: connection.plugin_version,
      device_name: connection.proposed_device_name,
      local_vault_name: connection.local_vault_name,
      local_summary: connection.local_summary,
      vaults: db.vaults
        .filter((vault) => vault.owner_user_id === session.user.user_id)
        .map((vault) => ({
          vault_id: vault.vault_id,
          display_name: vault.display_name,
          current_main: vault.current_main,
          status: vault.status
        }))
      });
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const initial = await store.snapshot();
      const initialConnection = initial.connections.find((candidate) => candidate.connection_id === connectionId);
      if (!initialConnection) return renderReview(await connections.review(connectionId), initial);
      const targetVaultId = connectionReviewTargetVaultId(initial, initialConnection);
      if (!targetVaultId) {
        const reviewed = await connections.review(connectionId);
        const after = await store.snapshot();
        const afterConnection = after.connections.find((candidate) => candidate.connection_id === connectionId);
        if (!afterConnection || connectionReviewTargetVaultId(after, afterConnection) !== null) {
          throw new AuthError(409, 'connection_changed', 'Connection state changed while it was being reviewed.');
        }
        return renderReview(reviewed, after);
      }
      return await lifecycle.withAdmission(targetVaultId, async () => {
        const before = await store.snapshot();
        const beforeConnection = before.connections.find((candidate) => candidate.connection_id === connectionId);
        const beforeTarget = beforeConnection ? connectionReviewTargetVaultId(before, beforeConnection) : null;
        const beforeVault = before.vaults.find((candidate) => candidate.vault_id === targetVaultId);
        if (!beforeConnection || beforeTarget !== targetVaultId || !beforeVault || hasDurableDeletionRecord(before, targetVaultId)) {
          throw new AuthError(409, 'vault_deleting', 'Vault deletion is in progress.');
        }
        const reviewed = await connections.review(connectionId);
        const after = await store.snapshot();
        const afterConnection = after.connections.find((candidate) => candidate.connection_id === connectionId);
        const afterVault = after.vaults.find((candidate) => candidate.vault_id === targetVaultId);
        if (
          !afterConnection || connectionReviewTargetVaultId(after, afterConnection) !== targetVaultId ||
          !afterVault || hasDurableDeletionRecord(after, targetVaultId)
        ) {
          throw new AuthError(409, 'vault_deleting', 'Vault deletion is in progress.');
        }
        return renderReview(reviewed, after);
      });
    }
    throw new AuthError(409, 'connection_changed', 'Connection state changed while it was being reviewed.');
  });

  app.post('/api/v1/connections/:connectionId/approve', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    auth.requireRecentAuth(session.session);
    const { connectionId } = connectionPathParams(request);
    const body = requestBody(request);
    const selection = readString(body, 'selection');
    if (selection !== 'new_vault' && selection !== 'existing_vault') {
      throw new ValidationError('invalid_request', 'selection must be new_vault or existing_vault.');
    }
    await connections.approve({
      connectionId,
      user: session.user,
      selection,
      ...(selection === 'existing_vault' ? { vaultId: readString(body, 'vault_id') } : { displayName: readDisplayName(body, 'display_name') })
    });
    requestLog.annotate(request, { connection_id: connectionId });
    return { status: 'approved' };
  });

  app.post('/api/v1/connections/:connectionId/deny', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    const { connectionId } = connectionPathParams(request);
    await connections.deny(connectionId, session.user);
    requestLog.annotate(request, { connection_id: connectionId });
    return { status: 'denied' };
  });

  app.post('/api/v1/connections/:connectionId/bootstrap', async (request, reply) => {
    const { connectionId } = connectionPathParams(request);
    const result = await connections.bootstrap(connectionId, readBearerToken(request.headers.authorization));
    requestLog.annotate(request, { connection_id: connectionId, vault_id: result.vaultId });
    const capability = request.body && typeof request.body === 'object'
      ? readRootIgnoreCapability(requestBody(request)) : undefined;
    const rootIgnoreOid = await requireRootIgnoreCapability(git, result.vaultId, result.targetMain, capability);
    if (result.connection.selection === 'existing_vault') {
      const currentMain = await git.getRef(result.vaultId, 'refs/heads/main');
      if (currentMain) await requireRootIgnoreCapability(git, result.vaultId, currentMain, capability);
    }
    const sendBootstrap = async () => await sendMultipart(reply, {
      manifest: {
        api_version: API_VERSION,
        connection_id: connectionId,
        vault_id: result.vaultId,
        vault_name: result.vaultName,
        root_commit: result.rootCommit,
        target_main: result.targetMain,
        root_ignore_oid: rootIgnoreOid,
        changed_paths: result.changedPaths.filter((path) => isSyncableVaultPath(path)),
        target_file_sizes: await syncableTargetFileSizes(git, result.vaultId, result.targetMain),
        explicit_directories: result.explicitDirectories
      },
      packfile: result.packfile
    });
    if (!result.connection.approved_user_id) {
      throw new AuthError(409, 'connection_inconsistent', 'Connection state is incomplete.');
    }
    return await lifecycle.withOwnerVault(result.connection.approved_user_id, result.vaultId, sendBootstrap);
  });

  app.post('/api/v1/connections/:connectionId/bootstrap-chunk', async (request, reply) => {
    const { connectionId } = connectionPathParams(request);
    const chunkRequest = parseChunkBootstrapRequest(requestBody(request));
    requireCompatiblePlugin(chunkRequest.plugin_version, null);
    if (chunkRequest.plugin_version !== undefined) requestLog.annotate(request, { plugin_version: safeReportedPluginVersion(chunkRequest.plugin_version) });
    const metadata = await connections.bootstrapMetadata(connectionId, readBearerToken(request.headers.authorization));
    requestLog.annotate(request, { connection_id: connectionId, vault_id: metadata.vaultId });
    const buildChunk = async () => {
      const requestedTarget = chunkRequest.requested_target === 'latest' ? metadata.targetMain : chunkRequest.requested_target;
      if (!(await git.commitExists(metadata.vaultId, requestedTarget)) || !(await git.isAncestor(metadata.vaultId, requestedTarget, metadata.targetMain))) {
        throw new AuthError(404, 'not_found', 'Resource not found.');
      }
      const rootIgnoreOid = await requireRootIgnoreCapability(git, metadata.vaultId, requestedTarget, chunkRequest.root_ignore_capability);
      const currentMain = await git.getRef(metadata.vaultId, 'refs/heads/main');
      if (currentMain) await requireRootIgnoreCapability(git, metadata.vaultId, currentMain, chunkRequest.root_ignore_capability);
      const chunk = await createPullObjectChunk(git, metadata.vaultId, requestedTarget, null, chunkRequest.cursor, config);
      const eventSnapshot = eventSnapshotForTarget(await store.snapshot(), metadata.vaultId, '', requestedTarget, 0);
      const manifest: ChunkBootstrapManifest = {
        api_version: API_VERSION,
        connection_id: connectionId,
        vault_id: metadata.vaultId,
        vault_name: metadata.vaultName,
        root_commit: metadata.rootCommit,
        target_main: requestedTarget,
        root_ignore_oid: rootIgnoreOid,
        changed_paths: (requestedTarget === metadata.targetMain
          ? metadata.changedPaths
          : await git.listTreePaths(metadata.vaultId, requestedTarget)).filter((path) => isSyncableVaultPath(path)),
        ...(chunk.complete
          ? { target_file_sizes: await syncableTargetFileSizes(git, metadata.vaultId, requestedTarget) }
          : {}),
        explicit_directories: eventSnapshot.explicitDirectories,
        capability: CHUNK_TRANSFER_CAPABILITY,
        cursor: chunkRequest.cursor,
        next_cursor: chunk.nextCursor,
        complete: chunk.complete,
        chunk_sha256: sha256Hex(chunk.packfile),
        chunk_bytes: chunk.packfile.byteLength
      };
      requestLog.annotate(request, { chunk_index: chunkRequest.cursor, complete: chunk.complete, target: chunkRequest.requested_target === 'latest' ? 'latest' : 'explicit' });
      return await sendMultipart(reply, { manifest, packfile: chunk.packfile });
    };
    return metadata.connection.approved_user_id
      ? await lifecycle.withOwnerVault(metadata.connection.approved_user_id, metadata.vaultId, buildChunk)
      : await buildChunk();
  });

  app.post('/api/v1/connections/:connectionId/diagnostic-events', { bodyLimit: DIAGNOSTIC_MAX_BODY_BYTES }, async (request, reply) => {
    const { connectionId } = connectionPathParams(request);
    const connectionAuth = await connections.authenticateDiagnostics(
      connectionId,
      readBearerToken(request.headers.authorization)
    );
    requestLog.annotate(request, { connection_id: connectionId });
    const ingest = async () => await diagnostics.ingestConnection(connectionAuth, request.body, request.ip);
    const result = connectionAuth.connection.selected_vault_id && connectionAuth.connection.approved_user_id
      ? await lifecycle.withOwnerVault(connectionAuth.connection.approved_user_id, connectionAuth.connection.selected_vault_id, ingest)
      : await ingest();
    return reply.status(result.status === 'accepted' ? 202 : 200).send(result);
  });

  app.post('/api/v1/connections/:connectionId/complete', async (request, reply) => {
    const { connectionId } = connectionPathParams(request);
    const body = requestBody(request);
    const mode = readString(body, 'mode');
    if (mode !== 'initialize' && mode !== 'use_server' && mode !== 'merge') {
      throw new ValidationError('invalid_request', 'mode is invalid.');
    }
    const proposalKind = readOptionalString(body, 'proposal_kind');
    if (
      proposalKind !== undefined &&
      proposalKind !== 'new_vault_import' &&
      proposalKind !== 'independent_vault_merge' &&
      proposalKind !== 'shared_baseline_merge'
    ) {
      throw new ValidationError('invalid_request', 'proposal_kind is invalid.');
    }
    const result = await connections.complete(connectionId, readBearerToken(request.headers.authorization), {
      mode,
      expected_main: readOptionalNullableString(body, 'expected_main'),
      ...(proposalKind ? { proposal_kind: proposalKind } : {}),
      proposal_base: readOptionalNullableString(body, 'proposal_base'),
      ...(readRootIgnoreCapability(body) === undefined ? {} : { root_ignore_capability: 'root-ignore-v1' })
    });
    requestLog.annotate(request, { connection_id: connectionId, vault_id: result.vault_id, device_id: result.device_id, user_id: result.user_id });
    return reply.status(201).send(result);
  });

  app.patch('/api/v1/vaults/:vaultId/devices/:deviceId', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    const { vaultId, deviceId } = vaultDevicePathParams(request);
    const device = await auth.renameDevice({
      actorUserId: session.user.user_id,
      vaultId,
      deviceId,
      deviceName: readDisplayName(requestBody(request), 'device_name')
    });
    return { device_id: device.device_id, device_name: device.device_name };
  });

  app.delete('/api/v1/vaults/:vaultId/devices/:deviceId', async (request, reply) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    const { vaultId, deviceId } = vaultDevicePathParams(request);
    const body = requestBody(request);
    if (body.discard_unmerged !== undefined && typeof body.discard_unmerged !== 'boolean') {
      throw new ValidationError('invalid_request', 'discard_unmerged must be a boolean.');
    }
    try {
      await deviceRemovals.remove({
        ownerUserId: session.user.user_id,
        vaultId,
        deviceId,
        confirmation: typeof body.confirmation === 'string' ? body.confirmation : undefined,
        discardUnmerged: body.discard_unmerged === true
      });
    } catch (error) {
      if (error instanceof AuthError && error.statusCode === 503) reply.header('retry-after', '2');
      throw error;
    }
    requestLog.annotate(request, { vault_id: vaultId, device_id: deviceId });
    return { status: 'removed', device_id: deviceId };
  });

  app.post('/api/v1/vaults/:vaultId/devices/:deviceId/revoke', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    auth.requireRecentAuth(session.session);
    const { vaultId, deviceId } = vaultDevicePathParams(request);
    await auth.revokeDevice({
      actorUserId: session.user.user_id,
      vaultId,
      deviceId
    });
    return { status: 'ok' };
  });

  app.get('/api/v1/device/self', async (request) => {
    const deviceAuth = await authenticateDevice(request);
    return await lifecycle.withDeviceAdmission(
      deviceAuth.vault.vault_id,
      deviceAuth.user.user_id,
      deviceAuth.device.device_id,
      async () => await store.read((db) => {
        const vault = db.vaults.find((candidate) => candidate.vault_id === deviceAuth.vault.vault_id);
        const device = db.devices.find((candidate) => candidate.device_id === deviceAuth.device.device_id);
        const user = db.users.find((candidate) => candidate.user_id === deviceAuth.user.user_id);
        if (!vault || !device || !user) throw new AuthError(404, 'not_found', 'Resource not found.');
        return {
          user_id: user.user_id,
          vault_id: vault.vault_id,
          device_id: device.device_id,
          device_name: device.device_name,
          device_ref: device.device_ref,
          server_device_ref: device.device_ref_head,
          current_main: vault.current_main,
          vault_status: vault.status,
          status: device.status,
          last_applied_main: device.last_applied_main,
          last_applied_event_seq: device.last_applied_event_seq,
          event_seq: db.event_seq_by_vault[vault.vault_id] ?? 0,
          restricted_name_platforms: restrictedNamePlatforms(db.devices.filter((candidate) => candidate.vault_id === vault.vault_id))
        };
      }),
      deviceAuth.token.token_id
    );
  });

  app.patch('/api/v1/device/self', async (request) => {
    const deviceAuth = await authenticateDevice(request);
    const device = await lifecycle.withDeviceAdmission(
      deviceAuth.vault.vault_id,
      deviceAuth.user.user_id,
      deviceAuth.device.device_id,
      async () => await auth.renameDevice({
        actorUserId: deviceAuth.user.user_id,
        actorDeviceId: deviceAuth.device.device_id,
        vaultId: deviceAuth.vault.vault_id,
        deviceId: deviceAuth.device.device_id,
        deviceName: readDisplayName(requestBody(request), 'device_name')
      }),
      deviceAuth.token.token_id
    );
    return { device_id: device.device_id, device_name: device.device_name };
  });

  app.post('/api/v1/device/diagnostic-events', { bodyLimit: DIAGNOSTIC_MAX_BODY_BYTES }, async (request, reply) => {
    const deviceAuth = await authenticateDevice(request);
    const result = await lifecycle.withDeviceAdmission(
      deviceAuth.vault.vault_id,
      deviceAuth.user.user_id,
      deviceAuth.device.device_id,
      async () => await diagnostics.ingestDevice(deviceAuth, request.body, request.ip),
      deviceAuth.token.token_id
    );
    return reply.status(result.status === 'accepted' ? 202 : 200).send(result);
  });

  app.post('/api/v1/vaults/:vaultId/sync/push-transfers', async (request, reply) => {
    const { vaultId } = pathParams(request);
    const deviceAuth = await authenticateDevice(request, vaultId);
    const body = parseChunkPushCreateRequest(requestBody(request));
    requireCompatiblePlugin(body.plugin_version, deviceAuth.device.plugin_version);
    if (body.plugin_version !== undefined) requestLog.annotate(request, { plugin_version: safeReportedPluginVersion(body.plugin_version) });
    const result = await chunkTransfers.createPush(deviceAuth, body);
    requestLog.annotate(request, { transfer_id: result.descriptor.transfer_id, chunk_count: body.chunk_count });
    return reply.status(result.created ? 201 : 200).send(result.descriptor);
  });

  app.get('/api/v1/vaults/:vaultId/sync/push-transfers/:transferId', async (request) => {
    const { vaultId } = pathParams(request);
    const transferId = (request.params as { transferId?: string }).transferId ?? '';
    const deviceAuth = await authenticateDevice(request, vaultId);
    const result = await chunkTransfers.getPush(deviceAuth, transferId);
    requestLog.annotate(request, { transfer_id: result.transfer_id, chunk_count: result.chunk_count });
    return result;
  });

  app.put('/api/v1/vaults/:vaultId/sync/push-transfers/:transferId/chunks/:chunkIndex', {
    bodyLimit: config.transferChunkBytes
  }, async (request) => {
    const { vaultId } = pathParams(request);
    const params = request.params as { transferId?: string; chunkIndex?: string };
    const deviceAuth = await authenticateDevice(request, vaultId);
    const digest = typeof request.headers['x-obts-chunk-sha256'] === 'string' ? request.headers['x-obts-chunk-sha256'] : '';
    if (!/^[0-9a-f]{64}$/u.test(digest)) throw new ValidationError('invalid_request', 'Invalid chunk digest.');
    const index = Number(params.chunkIndex);
    if (!Number.isSafeInteger(index)) throw new ValidationError('invalid_request', 'Invalid chunk index.');
    if (!Buffer.isBuffer(request.body)) throw new ValidationError('invalid_request', 'Expected Git pack chunk bytes.');
    const result = await chunkTransfers.putChunk(deviceAuth, params.transferId ?? '', index, request.body, digest);
    requestLog.annotate(request, { transfer_id: result.transfer_id, chunk_index: index });
    return result;
  });

  app.post('/api/v1/vaults/:vaultId/sync/push-transfers/:transferId/finalize', async (request, reply) => {
    const { vaultId } = pathParams(request);
    const transferId = (request.params as { transferId?: string }).transferId ?? '';
    const deviceAuth = await authenticateDevice(request, vaultId);
    const prefer = Array.isArray(request.headers.prefer) ? request.headers.prefer.join(',') : request.headers.prefer ?? '';
    if (prefer.split(',').some((value) => value.trim() === 'respond-async')) {
      const descriptor = await chunkTransfers.beginFinalizePush(deviceAuth, transferId, (fields) => requestLog.annotate(request, fields));
      requestLog.annotate(request, { transfer_id: descriptor.transfer_id, chunk_count: descriptor.chunk_count,
        ...(descriptor.status === 'processing' ? { push_status: 'processing' } : {}),
        ...(descriptor.result ? pushLogFields(descriptor.result) : {}) });
      return reply.status(descriptor.status === 'processing' ? 202 : 200).send(descriptor);
    }
    const result = await chunkTransfers.finalizePush(deviceAuth, transferId, (fields) => requestLog.annotate(request, fields));
    requestLog.annotate(request, { transfer_id: transferId, ...pushLogFields(result) });
    if (result.status === 'rejected') {
      const status = result.code === 'not_found' ? 404 : result.code === 'malformed_packfile' ? 400 : 409;
      return reply.status(status).send({ error: { code: result.code, message: result.message, request_id: request.id, details: {} } });
    }
    return reply.send(result);
  });

  app.delete('/api/v1/vaults/:vaultId/sync/push-transfers/:transferId', async (request, reply) => {
    const { vaultId } = pathParams(request);
    const transferId = (request.params as { transferId?: string }).transferId ?? '';
    const deviceAuth = await authenticateDevice(request, vaultId);
    await chunkTransfers.deletePush(deviceAuth, transferId);
    return reply.status(204).send();
  });

  app.post('/api/v1/vaults/:vaultId/sync/push', async (request, reply) => {
    const { vaultId } = pathParams(request);
    const deviceAuth = await authenticateDevice(request, vaultId);
    const { manifest, packfile } = await readPushMultipart(request);
    requireCompatiblePlugin(manifest.plugin_version, deviceAuth.device.plugin_version);
    if (manifest.plugin_version !== undefined) requestLog.annotate(request, { plugin_version: safeReportedPluginVersion(manifest.plugin_version) });
    const result = await sync.pushDeviceCommit(deviceAuth, manifest, packfile);
    requestLog.annotate(request, pushLogFields(result));
    if (result.status === 'rejected') {
      const status = result.code === 'not_found' ? 404 : result.code === 'malformed_packfile' ? 400 : 409;
      return reply.status(status).send({
        error: {
          code: result.code,
          message: result.message,
          request_id: request.id,
          details: {}
        }
      });
    }
    return reply.send(result);
  });

  app.post('/api/v1/vaults/:vaultId/sync/pull-chunk', async (request, reply) => {
    const { vaultId } = pathParams(request);
    const deviceAuth = await authenticateDevice(request, vaultId);
    if (deviceAuth.vault.status === 'blocked_integrity') throw new AuthError(409, 'blocked_integrity', 'Vault persistent state failed integrity checks.');
    if (deviceAuth.device.status === 'review_needed' || deviceAuth.device.status === 'blocked_recovery') {
      throw new AuthError(409, 'device_blocked', 'Device requires review or recovery before pulling server state.');
    }
    const pullRequest = parseChunkPullRequest(requestBody(request));
    requireCompatiblePlugin(pullRequest.plugin_version, deviceAuth.device.plugin_version);
    if (pullRequest.plugin_version !== undefined) requestLog.annotate(request, { plugin_version: safeReportedPluginVersion(pullRequest.plugin_version) });
    if (pullRequest.vault_id !== vaultId || pullRequest.device_id !== deviceAuth.device.device_id) {
      throw new AuthError(404, 'not_found', 'Resource not found.');
    }
    const targetMain = pullRequest.requested_target === 'latest' ? deviceAuth.vault.current_main : pullRequest.requested_target;
    if (!(await git.commitExists(vaultId, targetMain)) || !(await git.isAncestor(vaultId, targetMain, deviceAuth.vault.current_main))) {
      throw new AuthError(404, 'not_found', 'Resource not found.');
    }
    await requireRootIgnoreCapability(git, vaultId, deviceAuth.vault.current_main, pullRequest.root_ignore_capability);
    const rootIgnoreOid = await requireRootIgnoreCapability(git, vaultId, targetMain, pullRequest.root_ignore_capability);
    const currentLocalMainExists = pullRequest.current_local_main !== null && await git.commitExists(vaultId, pullRequest.current_local_main);
    const have = currentLocalMainExists ? pullRequest.current_local_main : null;
    const currentLocalMainIsAncestor = have ? await git.isAncestor(vaultId, have, targetMain) : null;
    const allChangedPaths = have === null
      ? await git.listTreePaths(vaultId, targetMain)
      : (await git.changedPaths(vaultId, have, targetMain)).flatMap((entry) => entry.oldPath ? [entry.oldPath, entry.path] : [entry.path]);
    const db = await store.snapshot();
    const currentEventSeq = Number.isSafeInteger(pullRequest.current_event_seq) ? pullRequest.current_event_seq ?? 0 : 0;
    const usesAcknowledgedDirectorySnapshot = currentEventSeq === deviceAuth.device.last_applied_event_seq;
    if (
      usesAcknowledgedDirectorySnapshot && deviceAuth.device.last_applied_explicit_dirs === null &&
      isPluginVersionAtLeast(pullRequest.plugin_version, '0.4.21')
    ) {
      throw new AuthError(409, 'directory_snapshot_unavailable', 'The acknowledged directory snapshot is unavailable for safe replay.');
    }
    const eventSnapshot = eventSnapshotForTarget(
      db,
      vaultId,
      deviceAuth.device.device_id,
      targetMain,
      currentEventSeq,
      usesAcknowledgedDirectorySnapshot && Array.isArray(deviceAuth.device.last_applied_explicit_dirs)
        ? deviceAuth.device.last_applied_explicit_dirs
        : undefined
    );
    const chunk = await createPullObjectChunk(git, vaultId, targetMain, have, pullRequest.cursor, config);
    const manifest: ChunkPullManifest = {
      api_version: API_VERSION,
      vault_id: vaultId,
      device_id: deviceAuth.device.device_id,
      target_main: targetMain,
      root_ignore_oid: rootIgnoreOid,
      changed_paths: [...new Set(allChangedPaths.filter((path) => isSyncableVaultPath(path)))].sort(),
      ...(chunk.complete ? { target_file_sizes: await syncableTargetFileSizes(git, vaultId, targetMain) } : {}),
      current_local_main_is_ancestor: currentLocalMainIsAncestor,
      event_seq: eventSnapshot.eventSeq,
      directory_intents: eventSnapshot.directoryIntents,
      explicit_directories: eventSnapshot.explicitDirectories,
      directory_acknowledgements: eventSnapshot.directoryAcknowledgements,
      capability: CHUNK_TRANSFER_CAPABILITY,
      cursor: pullRequest.cursor,
      next_cursor: chunk.nextCursor,
      complete: chunk.complete,
      chunk_sha256: sha256Hex(chunk.packfile),
      chunk_bytes: chunk.packfile.byteLength
    };
    if (isPluginVersionAtLeast(pullRequest.plugin_version, '0.4.21') && chunk.complete) {
      await store.mutate((mutableDb) => {
        const device = mutableDb.devices.find((candidate) => candidate.device_id === deviceAuth.device.device_id);
        if (device) {
          device.pending_applied_main = targetMain;
          device.pending_applied_event_seq = eventSnapshot.eventSeq;
          device.pending_applied_explicit_dirs = eventSnapshot.explicitDirectories;
        }
      });
    }
    if (
      !isPluginVersionAtLeast(pullRequest.plugin_version, '0.4.21') &&
      pullRequest.current_local_main === targetMain && targetMain === deviceAuth.vault.current_main && chunk.complete
    ) {
      await store.mutate((mutableDb) => {
        const vault = mutableDb.vaults.find((candidate) => candidate.vault_id === vaultId);
        const device = mutableDb.devices.find((candidate) => candidate.device_id === deviceAuth.device.device_id);
        if (vault?.current_main === targetMain && device && device.status !== 'revoked' && device.status !== 'review_needed' && device.status !== 'blocked_recovery') {
          device.status = 'synced';
          device.last_applied_main = targetMain;
          device.last_applied_event_seq = eventSnapshot.eventSeq;
          device.last_applied_explicit_dirs = eventSnapshot.explicitDirectories;
          device.last_successful_sync_at = nowIso();
        }
      });
    }
    requestLog.annotate(request, { event_seq: eventSnapshot.eventSeq, chunk_index: pullRequest.cursor, complete: chunk.complete, target: pullRequest.requested_target === 'latest' ? 'latest' : 'explicit' });
    return sendMultipart(reply, { manifest, packfile: chunk.packfile });
  });

  app.post('/api/v1/vaults/:vaultId/sync/pull', async (request, reply) => {
    const { vaultId } = pathParams(request);
    const deviceAuth = await authenticateDevice(request, vaultId);
    if (deviceAuth.vault.status === 'blocked_integrity') {
      throw new AuthError(409, 'blocked_integrity', 'Vault persistent state failed integrity checks.');
    }
    if (deviceAuth.device.status === 'review_needed' || deviceAuth.device.status === 'blocked_recovery') {
      throw new AuthError(409, 'device_blocked', 'Device requires review or recovery before pulling server state.');
    }
    const pullRequest = await readPullMultipart(request);
    requireCompatiblePlugin(pullRequest.plugin_version, deviceAuth.device.plugin_version);
    if (pullRequest.plugin_version !== undefined) requestLog.annotate(request, { plugin_version: safeReportedPluginVersion(pullRequest.plugin_version) });
    if (pullRequest.vault_id !== vaultId || pullRequest.device_id !== deviceAuth.device.device_id) {
      throw new AuthError(404, 'not_found', 'Resource not found.');
    }
    const targetMain =
      pullRequest.requested_target === 'latest' ? deviceAuth.vault.current_main : pullRequest.requested_target;
    if (targetMain !== deviceAuth.vault.current_main) {
      throw new AuthError(404, 'not_found', 'Resource not found.');
    }
    const rootIgnoreOid = await requireRootIgnoreCapability(git, vaultId, targetMain, pullRequest.root_ignore_capability);
    const currentLocalMainExists =
      pullRequest.current_local_main !== null && (await git.commitExists(vaultId, pullRequest.current_local_main));
    const currentLocalMainIsAncestor =
      pullRequest.current_local_main !== null && currentLocalMainExists
        ? await git.isAncestor(vaultId, pullRequest.current_local_main, targetMain)
        : null;
    const have = currentLocalMainExists ? pullRequest.current_local_main : null;
    const allChangedPaths =
      have === null
        ? await git.listTreePaths(vaultId, targetMain)
        : (await git.changedPaths(vaultId, have, targetMain)).flatMap((entry) => entry.oldPath ? [entry.oldPath, entry.path] : [entry.path]);
    const changedPaths = allChangedPaths.filter((path) => isSyncableVaultPath(path));
    const db = await store.snapshot();
    const currentEventSeq = Number.isSafeInteger(pullRequest.current_event_seq) ? pullRequest.current_event_seq ?? 0 : 0;
    const usesAcknowledgedDirectorySnapshot = currentEventSeq === deviceAuth.device.last_applied_event_seq;
    if (
      usesAcknowledgedDirectorySnapshot && deviceAuth.device.last_applied_explicit_dirs === null &&
      isPluginVersionAtLeast(pullRequest.plugin_version, '0.4.21')
    ) {
      throw new AuthError(409, 'directory_snapshot_unavailable', 'The acknowledged directory snapshot is unavailable for safe replay.');
    }
    const eventSnapshot = eventSnapshotForTarget(
      db,
      vaultId,
      deviceAuth.device.device_id,
      targetMain,
      currentEventSeq,
      usesAcknowledgedDirectorySnapshot && Array.isArray(deviceAuth.device.last_applied_explicit_dirs)
        ? deviceAuth.device.last_applied_explicit_dirs
        : undefined
    );
    const manifest: DevicePullManifest = {
      api_version: API_VERSION,
      vault_id: vaultId,
      device_id: deviceAuth.device.device_id,
      target_main: targetMain,
      root_ignore_oid: rootIgnoreOid,
      changed_paths: [...new Set(changedPaths)].sort(),
      target_file_sizes: await syncableTargetFileSizes(git, vaultId, targetMain),
      current_local_main_is_ancestor: currentLocalMainIsAncestor,
      event_seq: eventSnapshot.eventSeq,
      directory_intents: eventSnapshot.directoryIntents,
      explicit_directories: eventSnapshot.explicitDirectories,
      directory_acknowledgements: eventSnapshot.directoryAcknowledgements
    };
    const packfile = await git.exportPack(vaultId, targetMain, have);
    if (isPluginVersionAtLeast(pullRequest.plugin_version, '0.4.21')) {
      await store.mutate((mutableDb) => {
        const device = mutableDb.devices.find((candidate) => candidate.device_id === deviceAuth.device.device_id);
        if (device) {
          device.pending_applied_main = targetMain;
          device.pending_applied_event_seq = eventSnapshot.eventSeq;
          device.pending_applied_explicit_dirs = eventSnapshot.explicitDirectories;
        }
      });
    }
    if (
      !isPluginVersionAtLeast(pullRequest.plugin_version, '0.4.21') &&
      pullRequest.current_local_main === targetMain && targetMain === deviceAuth.vault.current_main
    ) {
      await store.mutate((mutableDb) => {
        const vault = mutableDb.vaults.find((candidate) => candidate.vault_id === vaultId);
        const device = mutableDb.devices.find((candidate) => candidate.device_id === deviceAuth.device.device_id);
        if (vault?.current_main === targetMain && device && device.status !== 'revoked' && device.status !== 'review_needed' && device.status !== 'blocked_recovery') {
          device.status = 'synced';
          device.last_applied_main = targetMain;
          device.last_applied_event_seq = eventSnapshot.eventSeq;
          device.last_applied_explicit_dirs = eventSnapshot.explicitDirectories;
          device.last_successful_sync_at = nowIso();
        }
      });
    }
    requestLog.annotate(request, { event_seq: eventSnapshot.eventSeq, complete: true, target: pullRequest.requested_target === 'latest' ? 'latest' : 'explicit' });
    return sendMultipart(reply, {
      manifest,
      packfile
    });
  });

  app.get('/api/v1/vaults/:vaultId/sync/events', async (request, reply) => {
    const { vaultId } = pathParams(request);
    const deviceAuth = await authenticateDevice(request, vaultId);
    return sendEventPage(reply, request.id, await store.snapshot(), deviceAuth.vault.vault_id, readEventCursor(request));
  });

  app.post('/api/v1/vaults/:vaultId/sync/device-status', async (request) => {
    const { vaultId } = pathParams(request);
    const deviceAuth = await authenticateDevice(request, vaultId);
    const report = readDeviceStatusReport(requestBody(request));
    const restrictedPlatforms = await store.mutate((db) => {
      const device = db.devices.find((candidate) => candidate.device_id === deviceAuth.device.device_id);
      if (!device || device.status === 'revoked') {
        throw new AuthError(404, 'not_found', 'Resource not found.');
      }
      device.local_status_label = safeReportedStatusLabel(report.localStatusLabel, report.localErrorCode);
      device.local_error_code = report.localErrorCode;
      device.local_queue_status = report.localQueueStatus;
      device.local_main = report.localMain;
      device.local_head = report.localHead;
      device.plugin_version = report.pluginVersion;
      device.path_capabilities = report.pathCapabilities;
      device.last_status_report_at = nowIso();
      return restrictedNamePlatforms(db.devices.filter((candidate) => candidate.vault_id === vaultId));
    });
    requestLog.annotate(request, { plugin_version: report.pluginVersion, event_seq: deviceAuth.device.last_applied_event_seq, reported_status: safeReportedQueueStatus(report.localQueueStatus) });
    return {
      status: 'ok',
      device_name: deviceAuth.device.device_name,
      vault_status: deviceAuth.vault.status,
      plugin: describePluginCompatibility(report.pluginVersion),
      restricted_name_platforms: restrictedPlatforms
    };
  });

  app.post('/api/v1/vaults/:vaultId/sync/applied', async (request) => {
    const { vaultId } = pathParams(request);
    return await sync.runWithVaultLock(vaultId, async () => {
      const deviceAuth = await authenticateDevice(request, vaultId);
      const appliedBody = requestBody(request);
      const appliedMain = readCommitId(appliedBody, 'applied_main');
      await requireRootIgnoreCapability(git, vaultId, deviceAuth.vault.current_main, readRootIgnoreCapability(appliedBody));
      if (deviceAuth.vault.status === 'blocked_integrity') {
        throw new AuthError(409, 'blocked_integrity', 'Vault persistent state failed integrity checks.');
      }
      if (!(await git.commitExists(vaultId, appliedMain)) || !(await git.isAncestor(vaultId, appliedMain, deviceAuth.vault.current_main))) {
        throw new AuthError(409, 'invalid_applied_main', 'Applied main is not trusted vault history.');
      }
      const expectedAppliedMain = deviceAuth.device.last_applied_main;
      if (expectedAppliedMain && !(await git.isAncestor(vaultId, expectedAppliedMain, appliedMain))) {
        throw new AuthError(409, 'stale_applied_main', 'Applied main acknowledgement would regress the device cursor.');
      }
      const acknowledged = await store.mutate((db) => {
        const vault = db.vaults.find((candidate) => candidate.vault_id === vaultId);
        const device = db.devices.find((candidate) => candidate.device_id === deviceAuth.device.device_id);
        if (!vault || vault.status === 'blocked_integrity') {
          throw new AuthError(409, 'blocked_integrity', 'Vault persistent state failed integrity checks.');
        }
        if (!device || device.last_applied_main !== expectedAppliedMain) {
          throw new AuthError(409, 'stale_applied_main', 'Device applied main changed while acknowledging it.');
        }
        if (device.status === 'revoked' || device.status === 'review_needed' || device.status === 'blocked_recovery') {
          throw new AuthError(409, 'device_blocked', 'Device requires review or recovery before acknowledging server state.');
        }
        const matchingPendingSnapshot = device.pending_applied_main === appliedMain;
        const hasFreshPendingSnapshot = matchingPendingSnapshot &&
          device.pending_applied_event_seq >= device.last_applied_event_seq;
        const snapshot = hasFreshPendingSnapshot
          ? Array.isArray(device.pending_applied_explicit_dirs)
            ? {
                eventSeq: device.pending_applied_event_seq,
                directoryIntents: [],
                explicitDirectories: device.pending_applied_explicit_dirs
              }
            : null
          : device.last_applied_main === appliedMain && Array.isArray(device.last_applied_explicit_dirs)
            ? {
                eventSeq: device.last_applied_event_seq,
                directoryIntents: [],
                explicitDirectories: device.last_applied_explicit_dirs
              }
            : matchingPendingSnapshot
              ? null
              : appliedMain === vault.current_main
                ? eventSnapshotForTarget(db, vaultId, device.device_id, appliedMain, device.last_applied_event_seq)
                : historicalAcknowledgementSnapshot(db, vaultId, device, appliedMain);
        if (!snapshot) {
          throw new AuthError(409, 'applied_snapshot_unavailable', 'The delivered directory snapshot for this applied main is unavailable.');
        }
        device.last_applied_main = appliedMain;
        device.last_applied_event_seq = snapshot.eventSeq;
        device.last_applied_explicit_dirs = snapshot.explicitDirectories;
        if (device.pending_applied_main === appliedMain) {
          device.pending_applied_main = null;
          device.pending_applied_event_seq = 0;
          device.pending_applied_explicit_dirs = null;
        }
        device.status = appliedMain === vault.current_main ? 'synced' : 'paired';
        device.last_successful_sync_at = nowIso();
        store.pruneDirectoryProposalResults(db, vaultId);
        return snapshot;
      });
      requestLog.annotate(request, { event_seq: acknowledged.eventSeq });
      return {
        status: 'ok',
        applied_main: appliedMain,
        applied_event_seq: acknowledged.eventSeq
      };
    });
  });

  app.post('/api/v1/vaults/:vaultId/onboarding/complete', async (request) => {
    const { vaultId } = pathParams(request);
    return await sync.runWithVaultLock(vaultId, async () => {
      const deviceAuth = await authenticateDevice(request, vaultId);
      const body = requestBody(request);
      const appliedMain = readCommitId(body, 'applied_main');
      await requireRootIgnoreCapability(git, vaultId, deviceAuth.vault.current_main, readRootIgnoreCapability(body));
      await store.mutate((db) => {
        const vault = db.vaults.find((candidate) => candidate.vault_id === vaultId);
        const device = db.devices.find((candidate) => candidate.device_id === deviceAuth.device.device_id);
        if (!device || !vault || device.revoked_at !== null || device.status === 'revoked') {
          throw new AuthError(404, 'not_found', 'Resource not found.');
        }
        if (appliedMain !== vault.current_main || device.last_applied_main !== appliedMain) {
          throw new AuthError(409, 'onboarding_target_stale', 'Apply and acknowledge the current server main before completing onboarding.');
        }
        if (device.onboarding_status !== 'pending' && device.onboarding_status !== 'complete') {
          throw new AuthError(409, 'onboarding_inconsistent', 'Device onboarding state is invalid.');
        }
        device.status = 'synced';
        device.onboarding_status = 'complete';
        device.onboarding_completed_at ??= nowIso();
        device.initial_proposal_kind = null;
        device.initial_proposal_base = null;
        store.pruneDirectoryProposalResults(db, vaultId);
      });
      return { status: 'ok' };
    });
  });

  app.post('/api/v1/vaults/:vaultId/sync/unpair', async (request) => {
    const { vaultId } = pathParams(request);
    const deviceAuth = await authenticateDevice(request, vaultId);
    await auth.revokeDevice({
      actorUserId: deviceAuth.user.user_id,
      vaultId: deviceAuth.vault.vault_id,
      deviceId: deviceAuth.device.device_id
    });
    return { status: 'ok' };
  });

  app.get('/api/v1/vaults/:vaultId/conflicts', async (request) => {
    const session = await authenticateSession(request);
    const { vaultId } = pathParams(request);
    const query = request.query as { status?: string };
    const db = await store.snapshot();
    const vault = ownedVaultOrThrow(db, session.user.user_id, vaultId);
    const conflicts = db.conflicts.filter(
      (conflict) =>
        conflict.vault_id === vault.vault_id &&
        (query.status === undefined || query.status === 'all' || query.status === conflict.status)
    );
    return {
      conflicts: buildDashboardConflicts(db, vault.vault_id, await sync.staleConflictReviewIds(db, vault, conflicts), conflicts)
    };
  });

  app.get('/api/v1/vaults/:vaultId/conflicts/:conflictId', async (request) => {
    const session = await authenticateSession(request);
    const { vaultId, conflictId } = vaultConflictPathParams(request);
    const db = await store.snapshot();
    ownedVaultOrThrow(db, session.user.user_id, vaultId);
    return await sync.getConflictReviewPackage(vaultId, conflictId);
  });

  app.post('/api/v1/vaults/:vaultId/conflicts/:conflictId/refresh', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    const { vaultId, conflictId } = vaultConflictPathParams(request);
    const db = await store.snapshot();
    ownedVaultOrThrow(db, session.user.user_id, vaultId);
    return await sync.refreshConflictReviewPackage({
      actorUserId: session.user.user_id,
      vaultId,
      conflictId
    });
  });

  app.post('/api/v1/vaults/:vaultId/conflicts/:conflictId/preview', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    const { vaultId, conflictId } = vaultConflictPathParams(request);
    const db = await store.snapshot();
    ownedVaultOrThrow(db, session.user.user_id, vaultId);
    const body = requestBody(request);
    const resolutionKind = readConflictResolutionKind(body);
    const manualFiles = readManualResolutionFiles(body);
    const manualFilePlan = readManualFilePlan(body);
    const perFile = readPerFileResolution(body);
    return await sync.previewConflictResolution({
      vaultId,
      conflictId,
      expectedMain: readCommitId(body, 'expected_main'),
      resolutionKind,
      ...(manualFiles === undefined ? {} : { manualFiles }),
      ...(manualFilePlan === undefined ? {} : { manualFilePlan }),
      ...(perFile === undefined ? {} : { perFile })
    });
  });

  app.post('/api/v1/vaults/:vaultId/conflicts/:conflictId/resolve', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    const { vaultId, conflictId } = vaultConflictPathParams(request);
    const db = await store.snapshot();
    ownedVaultOrThrow(db, session.user.user_id, vaultId);
    const body = requestBody(request);
    const resolutionKind = readConflictResolutionKind(body);
    const manualFiles = readManualResolutionFiles(body);
    const manualFilePlan = readManualFilePlan(body);
    const perFile = readPerFileResolution(body);
    const expectedTree = readOptionalCommitId(body, 'expected_tree');
    requestLog.annotate(request, { resolution: resolutionKind });
    const result = await sync.resolveConflict({
      actorUserId: session.user.user_id,
      vaultId,
      conflictId,
      expectedMain: readCommitId(body, 'expected_main'),
      resolutionKind,
      ...(expectedTree === undefined ? {} : { expectedTree }),
      ...(manualFiles === undefined ? {} : { manualFiles }),
      ...(manualFilePlan === undefined ? {} : { manualFilePlan }),
      ...(perFile === undefined ? {} : { perFile })
    });
    requestLog.annotate(request, { vault_id: vaultId, conflict_id: result.conflict_id });
    return result;
  });

  app.post('/api/v1/vaults/:vaultId/history/query', async (request) => {
    const session = await authenticateSession(request);
    const { vaultId } = pathParams(request);
    const db = await store.snapshot();
    const vault = ownedVaultOrThrow(db, session.user.user_id, vaultId);
    requireHistoryAvailable(vault.status);
    const body = requestBody(request);
    const path = readVaultContentPath(body, 'path');
    const limit = readHistoryLimit(body);
    const cached = db.derived_history_by_vault[vault.vault_id]?.find(
      (candidate) => candidate.path === path && candidate.current_main === vault.current_main
    );
    if (cached && cached.versions.length >= limit) {
      return {
        path,
        current_main: vault.current_main,
        versions: cached.versions.slice(0, limit)
      };
    }
    const versions = await buildNoteHistoryVersions(git, db, vault.vault_id, vault.current_main, path, limit);
    await store.mutate((mutableDb) => {
      const entries = mutableDb.derived_history_by_vault[vault.vault_id] ?? [];
      mutableDb.derived_history_by_vault[vault.vault_id] = [
        ...entries.filter((entry) => entry.path !== path),
        { path, current_main: vault.current_main, versions, indexed_at: nowIso() }
      ];
    });
    return {
      path,
      current_main: vault.current_main,
      versions
    };
  });

  app.post('/api/v1/vaults/:vaultId/history/version', async (request) => {
    const session = await authenticateSession(request);
    const { vaultId } = pathParams(request);
    const db = await store.snapshot();
    const vault = ownedVaultOrThrow(db, session.user.user_id, vaultId);
    requireHistoryAvailable(vault.status);
    const body = requestBody(request);
    const path = readVaultContentPath(body, 'path');
    const commit = readCommitId(body, 'commit');
    const includeContent = body.include_content === true;
    const pluginFile = isCommunityPluginFile(path);
    if (pluginFile && includeContent) {
      auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
      auth.requireRecentAuth(session.session);
    }
    if (!(await git.commitExists(vault.vault_id, commit)) || !(await git.isAncestor(vault.vault_id, commit, vault.current_main))) {
      throw new AuthError(404, 'not_found', 'Resource not found.');
    }
    const canonicalVersion = (
      await buildNoteHistoryVersions(git, db, vault.vault_id, vault.current_main, path, Number.MAX_SAFE_INTEGER)
    ).some((version) => version.commit === commit && version.path === path);
    if (!canonicalVersion) {
      throw new AuthError(404, 'not_found', 'Resource not found.');
    }
    const rawContent = (await git.readBlobAtPathIfPresent(vault.vault_id, commit, path))?.toString('utf8') ?? null;
    const parent = await git.firstParentOf(vault.vault_id, commit);
    const rawSourceDiff = parent === null ? '' : await git.sourceDiffForPath(vault.vault_id, parent, commit, path);
    const contentRedacted = pluginFile && !includeContent;
    if (pluginFile && includeContent) {
      await store.mutate((mutableDb) => {
        mutableDb.audit_log.push({
          audit_id: newId('aud'),
          actor_user_id: session.user.user_id,
          actor_device_id: null,
          vault_id: vault.vault_id,
          action: 'plugin_history_content_exported',
          resource_class: 'note_history',
          resource_id: null,
          created_at: nowIso()
        });
      });
    }
    return {
      path,
      commit,
      content: contentRedacted ? null : rawContent,
      source_diff: contentRedacted ? '' : rawSourceDiff,
      rendered_markdown_diff: contentRedacted || !path.endsWith('.md') ? null : renderMarkdownDiff(rawSourceDiff, rawContent),
      metadata_only: pluginFile,
      content_redacted: contentRedacted
    };
  });

  app.get('/api/v1/vaults/:vaultId/history/commits', async (request) => {
    const session = await authenticateSession(request);
    const { vaultId } = pathParams(request);
    const query = request.query as { cursor?: string; limit?: string; batch?: string };
    const db = await store.snapshot();
    const vault = ownedVaultOrThrow(db, session.user.user_id, vaultId);
    requireHistoryAvailable(vault.status);
    return await sync.listCommits({
      vaultId: vault.vault_id,
      before: readCommitListCursor(query.cursor),
      limit: readCommitListLimit(query.limit),
      batch: readBatchTrailerId(query.batch)
    });
  });

  app.get('/api/v1/vaults/:vaultId/history/commits/:sha', async (request) => {
    const session = await authenticateSession(request);
    const { vaultId, sha } = vaultCommitPathParams(request);
    const db = await store.snapshot();
    const vault = ownedVaultOrThrow(db, session.user.user_id, vaultId);
    requireHistoryAvailable(vault.status);
    return await sync.getCommitDetail(vault.vault_id, sha);
  });

  app.get('/api/v1/vaults/:vaultId/history/commits/:sha/revert', async (request) => {
    const session = await authenticateSession(request);
    const { vaultId, sha } = vaultCommitPathParams(request);
    const db = await store.snapshot();
    const vault = ownedVaultOrThrow(db, session.user.user_id, vaultId);
    requireHistoryAvailable(vault.status);
    return await sync.getRevertReviewPackage(vault.vault_id, sha, { revealSensitive: false });
  });

  app.post('/api/v1/vaults/:vaultId/history/commits/:sha/revert/reveal', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    auth.requireRecentAuth(session.session);
    const { vaultId, sha } = vaultCommitPathParams(request);
    const db = await store.snapshot();
    const vault = ownedVaultOrThrow(db, session.user.user_id, vaultId);
    requireHistoryAvailable(vault.status);
    const review = await sync.getRevertReviewPackage(vault.vault_id, sha, { revealSensitive: true });
    await store.mutate((mutableDb) => {
      mutableDb.audit_log.push({
        audit_id: newId('aud'),
        actor_user_id: session.user.user_id,
        actor_device_id: null,
        vault_id: vault.vault_id,
        action: 'revert_plugin_content_revealed',
        resource_class: 'vault',
        resource_id: sha,
        created_at: nowIso()
      });
    });
    return review;
  });

  app.post('/api/v1/vaults/:vaultId/history/commits/:sha/revert/preview', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    const { vaultId, sha } = vaultCommitPathParams(request);
    const db = await store.snapshot();
    const vault = ownedVaultOrThrow(db, session.user.user_id, vaultId);
    requireHistoryAvailable(vault.status);
    const body = requestBody(request);
    const resolutionKind = readConflictResolutionKind(body);
    const manualFiles = readManualResolutionFiles(body);
    const manualFilePlan = readManualFilePlan(body);
    const perFile = readPerFileResolution(body);
    requestLog.annotate(request, { resolution: resolutionKind });
    return await sync.previewRevert({
      vaultId: vault.vault_id,
      sha,
      expectedMain: readCommitId(body, 'expected_main'),
      resolutionKind,
      revealSensitive: readRevealSensitive(body),
      ...(manualFiles === undefined ? {} : { manualFiles }),
      ...(manualFilePlan === undefined ? {} : { manualFilePlan }),
      ...(perFile === undefined ? {} : { perFile })
    });
  });

  app.post('/api/v1/vaults/:vaultId/history/commits/:sha/revert/apply', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    const { vaultId, sha } = vaultCommitPathParams(request);
    const db = await store.snapshot();
    const vault = ownedVaultOrThrow(db, session.user.user_id, vaultId);
    requireHistoryAvailable(vault.status);
    const body = requestBody(request);
    const resolutionKind = readConflictResolutionKind(body);
    const manualFiles = readManualResolutionFiles(body);
    const manualFilePlan = readManualFilePlan(body);
    const perFile = readPerFileResolution(body);
    requestLog.annotate(request, { resolution: resolutionKind });
    const result = await sync.applyRevert({
      actorUserId: session.user.user_id,
      vaultId: vault.vault_id,
      sha,
      expectedMain: readCommitId(body, 'expected_main'),
      expectedTree: readCommitId(body, 'expected_tree'),
      reviewFingerprint: readRevertFingerprint(body),
      resolutionKind,
      revealSensitive: readRevealSensitive(body),
      ...(manualFiles === undefined ? {} : { manualFiles }),
      ...(manualFilePlan === undefined ? {} : { manualFilePlan }),
      ...(perFile === undefined ? {} : { perFile })
    });
    requestLog.annotate(request, { vault_id: vault.vault_id, resolution: resolutionKind });
    return result;
  });

  app.get('/api/v1/vaults/:vaultId/diagnostics/export', async (request) => {
    const session = await authenticateSession(request);
    const { vaultId } = pathParams(request);
    const db = await store.snapshot();
    const vault = ownedVaultOrThrow(db, session.user.user_id, vaultId);
    const health = applyReadinessOverride(await readiness.sample(), currentReadinessOverride());
    return buildRedactedDiagnostics(db, vault.vault_id, health, {
      git_integrity: git.integrityMetricsSnapshot(),
      transfer_phases: chunkTransfers.transferMetricsSnapshot().phases
    }, await store.operationHistoryCounts(vault.vault_id));
  });

  app.post('/api/v1/vaults/:vaultId/history/restore', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    auth.requireRecentAuth(session.session);
    const { vaultId } = pathParams(request);
    const body = requestBody(request);
    const path = readVaultContentPath(body, 'path');
    const explicitSourcePath = Object.prototype.hasOwnProperty.call(body, 'source_path')
      ? readVaultContentPath(body, 'source_path')
      : null;
    const sourceCommit = readCommitId(body, 'source_commit');
    const expectedMain = readCommitId(body, 'expected_main');
    return await sync.runWithVaultLock(vaultId, async () => {
      const db = await store.snapshot();
      const vault = ownedVaultOrThrow(db, session.user.user_id, vaultId);
      requireHistoryAvailable(vault.status);
      if (expectedMain !== vault.current_main) {
        throw new AuthError(409, 'stale_history_review', 'Current main changed; refresh history before restoring.');
      }
      if (!(await git.commitExists(vault.vault_id, sourceCommit)) || !(await git.isAncestor(vault.vault_id, sourceCommit, vault.current_main))) {
        throw new AuthError(404, 'not_found', 'Resource not found.');
      }
      const inferredSourcePath = await inferHistorySourcePath(
        git,
        db,
        vault.vault_id,
        vault.current_main,
        path,
        sourceCommit
      );
      if (inferredSourcePath === null || (explicitSourcePath !== null && explicitSourcePath !== inferredSourcePath)) {
        throw new AuthError(404, 'not_found', 'Resource not found.');
      }
      const sourcePath = explicitSourcePath ?? inferredSourcePath;
      const sourceContent = await git.readBlobAtPathIfPresent(vault.vault_id, sourceCommit, sourcePath);
      const tree = await git.createTreeFromCommitWithChanges({
        vaultId: vault.vault_id,
        sourceCommit: vault.current_main,
        writes: sourceContent === null ? new Map() : new Map([[path, sourceContent]]),
        deletes: sourceContent === null ? [path] : []
      });
      await git.validateTreeRootIgnorePolicy(vault.vault_id, tree, config.maxUploadBytes);
      const operation = await store.mutate((mutableDb) => {
        const currentVault = ownedVaultOrThrow(mutableDb, session.user.user_id, vaultId);
        if (currentVault.current_main !== expectedMain) {
          throw new AuthError(409, 'stale_history_review', 'Current main changed; refresh history before restoring.');
        }
        const op = store.startOperation(mutableDb, {
          vault_id: vault.vault_id,
          device_id: null,
          operation_type: 'note_restore',
          expected_refs: { 'refs/heads/main': currentVault.current_main },
          target_refs: { 'refs/heads/main': null },
          target_commit: null
        });
        op.status = 'prepared';
        op.prepared_manifest = {
          operation_type: 'note_restore',
          path,
          source_path: sourcePath,
          source_commit: sourceCommit,
          actor_user_id: session.user.user_id,
          current_main: currentVault.current_main,
          accepted_tree: tree
        };
        op.updated_at = nowIso();
        return { operation_id: op.operation_id, current_main: currentVault.current_main };
      });
      let restoreCommit: string;
      try {
        restoreCommit = await git.createHistoryRestoreMergeCommitObject({
          vaultId: vault.vault_id,
          tree,
          expectedMain: operation.current_main,
          sourceCommit,
          path,
          sourcePath,
          userId: session.user.user_id
        });
        await prepareRouteRefUpdate(store, operation.operation_id, 'refs/heads/main', restoreCommit);
        await git.updateRef(vault.vault_id, 'refs/heads/main', restoreCommit, operation.current_main);
      } catch (error) {
        await abortOperationForRoute(store, operation.operation_id, 'history_restore_git_error');
        throw error;
      }
      const eventSeq = await store.mutate((mutableDb) => {
        const mutableVault = ownedVaultOrThrow(mutableDb, session.user.user_id, vaultId);
        const op = mutableDb.sync_operations.find((candidate) => candidate.operation_id === operation.operation_id);
        if (op) {
          op.status = 'committed';
          op.target_refs = { 'refs/heads/main': restoreCommit };
          op.target_commit = restoreCommit;
          op.result = {
            restore_commit: restoreCommit,
            source_commit: sourceCommit,
            path,
            source_path: sourcePath,
            decision: 'note_restored'
          };
          op.updated_at = nowIso();
        }
        mutableVault.current_main = restoreCommit;
        mutableVault.updated_at = nowIso();
        const mainEvent = store.appendEvent(mutableDb, {
          event_type: 'main_advanced',
          vault_id: vault.vault_id,
          resource_ids: { vault_id: vault.vault_id },
          commit_cursors: { previous_main: operation.current_main, main: restoreCommit, source_commit: sourceCommit },
          payload: { decision: 'note_restored', path_id: redactedPathId(path) }
        });
        store.appendEvent(mutableDb, {
          event_type: 'note_restored',
          vault_id: vault.vault_id,
          resource_ids: { vault_id: vault.vault_id },
          commit_cursors: { previous_main: operation.current_main, main: restoreCommit, source_commit: sourceCommit },
          payload: { path_id: redactedPathId(path), source_commit: sourceCommit }
        });
        mutableDb.audit_log.push({
          audit_id: newId('aud'),
          actor_user_id: session.user.user_id,
          actor_device_id: null,
          vault_id: vault.vault_id,
          action: 'note_restored',
          resource_class: 'note',
          resource_id: null,
          created_at: nowIso()
        });
        return mainEvent.event_seq;
      });
      return {
        status: 'restored',
        path,
        source_path: sourcePath,
        source_commit: sourceCommit,
        main: restoreCommit,
        restore_commit: restoreCommit,
        event_seq: eventSeq
      };
    });
  });

  app.post('/api/v1/vaults/:vaultId/maintenance/git-gc/start', async (request) => {
    const session = await authenticateSession(request);
    auth.requireCsrf(session.session, request.headers['x-obts-csrf']);
    auth.requireRecentAuth(session.session);
    const { vaultId } = pathParams(request);
    return await sync.runWithVaultLock(vaultId, async () => {
      const db = await store.snapshot();
      const vault = ownedVaultOrThrow(db, session.user.user_id, vaultId);
      if (vault.status === 'blocked_integrity') {
        throw new AuthError(409, 'blocked_integrity', 'Vault persistent state failed integrity checks.');
      }
      await ensureProtectedConflictRefs(store, git, vault.vault_id, log);
      const protectedState = await store.snapshot();
      const protectedVault = ownedVaultOrThrow(protectedState, session.user.user_id, vaultId);
      if (protectedVault.status === 'blocked_integrity') {
        throw new AuthError(409, 'blocked_integrity', 'Vault persistent state failed integrity checks.');
      }
      const started = await store.mutate((mutableDb) => {
      const op = store.startOperation(mutableDb, {
        vault_id: vault.vault_id,
        device_id: null,
        operation_type: 'git_maintenance',
        expected_refs: { 'refs/heads/main': vault.current_main },
        target_refs: {},
        target_commit: null
      });
      op.status = 'prepared';
      op.prepared_manifest = {
        operation_type: 'git_maintenance',
        current_main: vault.current_main,
        actor_user_id: session.user.user_id
      };
      op.updated_at = nowIso();
      const event = store.appendEvent(mutableDb, {
        event_type: 'vault_maintenance_started',
        vault_id: vault.vault_id,
        resource_ids: { vault_id: vault.vault_id },
        commit_cursors: { main: vault.current_main },
        payload: { task: 'git_gc' }
      });
      mutableDb.audit_log.push({
        audit_id: newId('aud'),
        actor_user_id: session.user.user_id,
        actor_device_id: null,
        vault_id: vault.vault_id,
        action: 'git_maintenance_started',
        resource_class: 'vault',
        resource_id: vault.vault_id,
        created_at: nowIso()
      });
      return { eventSeq: event.event_seq, operationId: op.operation_id };
      });
      let detail: string;
      try {
        detail = await git.runMaintenance(vault.vault_id);
      } catch (error) {
        await abortOperationForRoute(store, started.operationId, 'git_maintenance_failed');
        await store.mutate((mutableDb) => {
          store.appendEvent(mutableDb, {
            event_type: 'vault_maintenance_finished',
            vault_id: vault.vault_id,
            resource_ids: { vault_id: vault.vault_id },
            commit_cursors: { main: vault.current_main },
            payload: { task: 'git_gc', status: 'failed' }
          });
          mutableDb.audit_log.push({
            audit_id: newId('aud'),
            actor_user_id: session.user.user_id,
            actor_device_id: null,
            vault_id: vault.vault_id,
            action: 'git_maintenance_failed',
            resource_class: 'vault',
            resource_id: vault.vault_id,
            created_at: nowIso()
          });
        });
        throw error;
      }
      const postMaintenanceDb = await store.snapshot();
      const indexedPaths = [
        ...new Set((postMaintenanceDb.derived_history_by_vault[vault.vault_id] ?? []).map((entry) => entry.path))
      ];
      const refreshedHistory: MetadataDb['derived_history_by_vault'][string] = [];
      for (const indexedPath of indexedPaths) {
        refreshedHistory.push({
          path: indexedPath,
          current_main: vault.current_main,
          versions: await buildNoteHistoryVersions(
            git,
            postMaintenanceDb,
            vault.vault_id,
            vault.current_main,
            indexedPath,
            200
          ),
          indexed_at: nowIso()
        });
      }
      const eventSeq = await store.mutate((mutableDb) => {
        const operation = mutableDb.sync_operations.find((candidate) => candidate.operation_id === started.operationId);
        if (operation) {
          operation.status = 'committed';
          operation.result = { detail };
          operation.updated_at = nowIso();
        }
        const event = store.appendEvent(mutableDb, {
          event_type: 'vault_maintenance_finished',
          vault_id: vault.vault_id,
          resource_ids: { vault_id: vault.vault_id },
          commit_cursors: { main: vault.current_main },
          payload: { task: 'git_gc', status: 'completed' }
        });
        mutableDb.derived_history_by_vault[vault.vault_id] = refreshedHistory;
        mutableDb.audit_log.push({
          audit_id: newId('aud'),
          actor_user_id: session.user.user_id,
          actor_device_id: null,
          vault_id: vault.vault_id,
          action: 'git_maintenance_finished',
          resource_class: 'vault',
          resource_id: vault.vault_id,
          created_at: nowIso()
        });
        return event.event_seq;
      });
      return { status: 'completed', started_event_seq: started.eventSeq, event_seq: eventSeq, detail };
    });
  });

  app.get('/api/v1/vaults/:vaultId/events', async (request, reply) => {
    const session = await authenticateSession(request);
    const { vaultId } = pathParams(request);
    const db = await store.snapshot();
    const vault = ownedVaultOrThrow(db, session.user.user_id, vaultId);
    return sendEventPage(reply, request.id, db, vault.vault_id, readEventCursor(request));
  });

  app.get('/', async (request, reply) => sendDashboardStatic(request, reply));
  app.get('/dashboard', async (request, reply) => sendDashboardStatic(request, reply));
  app.get('/dashboard/*', async (request, reply) => sendDashboardStatic(request, reply));
  app.get('/connect/:connectionId', async (request, reply) => sendDashboardStatic(request, reply));
  app.get('/assets/*', async (request, reply) => sendDashboardStatic(request, reply));
  app.get('/install', async (request, reply) => sendPluginDistribution(config, request, reply, 'install.html'));
  app.get('/install.sh', async (request, reply) => sendPluginDistribution(config, request, reply, 'install.sh'));
  app.get('/plugin/*', async (request, reply) => {
    const name = (request.params as { '*': string })['*'];
    return sendPluginDistribution(config, request, reply, PLUGIN_FILES.includes(name) || name === 'SHA256SUMS' ? name : null);
  });

  const diagnosticPruneTimer = setInterval(() => {
    void diagnostics.prune().catch((error) => log.backgroundFailure('diagnostic_prune', error));
  }, 24 * 60 * 60 * 1000);
  diagnosticPruneTimer.unref();
  app.addHook('onClose', async () => clearInterval(diagnosticPruneTimer));

  return { app, config, store, git, auth, connections, diagnostics, sync, gitMaintenance, chunkTransfers, lifecycle, readiness, dashboardEvents };
}

function removalSummary(job: Pick<DeviceRemovalJob, 'state' | 'retryable' | 'error_code'> | undefined): { state: 'pending' | 'failed'; retryable: boolean; error_code: string | null } | null {
  return job === undefined ? null : { state: job.state, retryable: job.retryable, error_code: job.error_code };
}

function buildDashboardConflicts(
  db: Pick<DeepReadonly<MetadataDb>, 'devices'>,
  vaultId: string,
  staleConflictIds: ReadonlySet<string>,
  conflicts: ReadonlyArray<DeepReadonly<ConflictRecord>>
): Array<DeepReadonly<ConflictRecord> & { device_name: string; conflict_type: string; stale: boolean; status_label: string }> {
  return conflicts
    .filter((conflict) => conflict.vault_id === vaultId)
    .map((conflict) => {
      const device = db.devices.find((candidate) => candidate.device_id === conflict.device_id);
      const stale = conflict.status === 'open' && staleConflictIds.has(conflict.conflict_id);
      return {
        ...conflict,
        device_name: device?.device_name ?? 'Unknown device',
        conflict_type: conflictType(conflict),
        stale,
        status_label: stale ? 'Stale review' : conflict.status === 'open' ? 'Review needed' : 'Synced'
      };
    })
    .sort((left, right) => {
      if (left.status !== right.status) {
        return left.status === 'open' ? -1 : 1;
      }
      return right.created_at.localeCompare(left.created_at);
    });
}

function conflictType(conflict: DeepReadonly<ConflictRecord>): string {
  if (conflict.conflict_kind === 'directory') return 'Directory overlap';
  if (conflict.conflict_kind === 'mixed') return 'File and directory overlap';
  const reason = conflict.validator_results.reason ?? conflict.validator_summary.reason;
  if (typeof reason === 'string') {
    return reason.replaceAll('_', ' ');
  }
  if (conflict.affected_paths.some((path) => path.endsWith('.md'))) {
    return 'Markdown overlap';
  }
  if (conflict.affected_paths.some((path) => path.endsWith('.canvas'))) {
    return 'Canvas overlap';
  }
  if (conflict.affected_paths.some((path) => path.endsWith('.base'))) {
    return 'Bases overlap';
  }
  return 'Path overlap';
}

function buildRecentActivity(db: Pick<DeepReadonly<MetadataDb>, 'events'>, vaultId: string): Array<{
  event_id: string;
  event_seq: number;
  event_type: string;
  label: string;
  created_at: string;
  device_id?: string;
  conflict_id?: string;
  main?: string | null;
}> {
  return db.events
    .filter((event) => event.vault_id === vaultId)
    .sort((left, right) => right.event_seq - left.event_seq)
    .slice(0, 12)
    .map((event) => ({
      event_id: event.event_id,
      event_seq: event.event_seq,
      event_type: event.event_type,
      label: activityLabel(event.event_type),
      created_at: event.created_at,
      ...(event.resource_ids.device_id ? { device_id: event.resource_ids.device_id } : {}),
      ...(event.resource_ids.conflict_id ? { conflict_id: event.resource_ids.conflict_id } : {}),
      main: event.commit_cursors.main ?? null
    }));
}

function activityLabel(eventType: string): string {
  switch (eventType) {
    case 'main_advanced':
      return 'Server main advanced';
    case 'device_ref_updated':
      return 'Device changes uploaded';
    case 'conflict_created':
      return 'Conflict created';
    case 'conflict_review_refreshed':
      return 'Conflict review refreshed';
    case 'conflict_resolved':
      return 'Conflict resolved';
    case 'note_restored':
      return 'Note restored';
    case 'commit_reverted':
      return 'Commit reverted';
    case 'vault_maintenance_started':
      return 'Maintenance started';
    case 'vault_maintenance_finished':
      return 'Maintenance completed';
    case 'device_sync_rejected':
      return 'Device sync rejected';
    case 'device_recovery_required':
      return 'Device recovery required';
    default:
      return 'Device state changed';
  }
}

function buildMaintenanceRows(health: DashboardHealth): Array<{
  key: string;
  label: string;
  status_label: string;
  last_checked_at: string | null;
  detail: string;
  action?: string;
}> {
  // Only a completed, current sample (or a current authoritative failure) says anything per check;
  // otherwise the rows admit that nothing is verified instead of claiming health.
  const observed = health.state === 'verified' || health.state === 'not_ready';
  const rows = [
    ['metadata_store', 'Postgres', 'Metadata store is writable.'],
    ['git_store', 'Server Git store', 'Server Git store is writable.'],
    ['temp_workspace', 'Temp workspace', 'Temporary workspace is writable.'],
    ['migrations', 'Migrations', 'Metadata schema is current.'],
    ['git', 'Native git', health.git_version],
    ['filesystem_permissions', 'Filesystem permissions', 'Persistent and temporary directories are writable.'],
    ['event_delivery', 'Event delivery', 'Event log cursors are internally consistent.'],
    ['persistent_state', 'Persistent-state backup contract', 'Protect and back up metadata plus the Git store together.']
  ] as const;
  return rows.map(([key, label, okDetail]) => ({
    key,
    label,
    status_label: !observed ? (health.checking ? 'Checking' : 'Status unknown') : health.checks[key] ? 'Synced' : 'Integrity failure',
    last_checked_at: health.checked_at,
    detail: !observed ? health.detail ?? 'Readiness is not verified.' : health.checks[key] ? okDetail : health.detail ?? 'Check failed.',
    ...(label === 'Server Git store' ? { action: 'start_git_maintenance' } : {}),
    ...(label === 'Persistent-state backup contract' ? { action: 'view_backup_contract' } : {})
  }));
}

function readVaultContentPath(record: Record<string, unknown>, field: string): string {
  const path = readString(record, field);
  if (!isSyncableVaultPath(path)) {
    throw new ValidationError('invalid_path', 'Path is not syncable vault content.', { field });
  }
  return path;
}

function readHistoryLimit(record: Record<string, unknown>): number {
  if (record.limit === undefined) {
    return 50;
  }
  if (typeof record.limit !== 'number' || !Number.isInteger(record.limit) || record.limit < 1 || record.limit > 200) {
    throw new ValidationError('invalid_request', 'History limit must be an integer from 1 to 200.', { field: 'limit' });
  }
  return record.limit;
}

function requireHistoryAvailable(status: 'active' | 'blocked_integrity' | 'deleting'): void {
  if (status === 'blocked_integrity') {
    throw new AuthError(409, 'blocked_integrity', 'Vault persistent state failed integrity checks.');
  }
  if (status === 'deleting') {
    throw new AuthError(409, 'vault_deleting', 'Vault deletion is in progress.');
  }
}

function isCommunityPluginFile(path: string): boolean {
  return isSensitiveHistoryPath(path);
}

function redactedPathId(path: string): string {
  return `path_${sha256Hex(Buffer.from(path, 'utf8')).slice(0, 16)}`;
}

function buildRedactedDiagnostics(
  db: DeepReadonly<MetadataDb>,
  vaultId: string,
  health: ReadinessSummary,
  observability: {
    git_integrity: ReturnType<GitService['integrityMetricsSnapshot']>;
    transfer_phases: ReturnType<ChunkTransferService['transferMetricsSnapshot']>['phases'];
  },
  operationHistoryCounts: Record<string, number>
): {
  generated_at: string;
  vault: { vault_id: string; status: 'active' | 'blocked_integrity' | 'deleting'; current_main: string };
  devices: Array<Record<string, unknown>>;
  connection_counts: Record<string, number>;
  conflicts: Array<Record<string, unknown>>;
  event_cursor: number;
  operation_counts: Record<string, number>;
  health: { status: 'ready' | 'not_ready'; checks: Record<string, boolean>; detail: string | null };
  observability: {
    git_integrity: ReturnType<GitService['integrityMetricsSnapshot']>;
    transfer_phases: ReturnType<ChunkTransferService['transferMetricsSnapshot']>['phases'];
  };
  redactions: string[];
} {
  const vault = db.vaults.find((candidate) => candidate.vault_id === vaultId);
  if (!vault) {
    throw new AuthError(404, 'not_found', 'Resource not found.');
  }
  const operationCounts = operationHistoryCounts;
  return {
    generated_at: nowIso(),
    vault: { vault_id: vault.vault_id, status: vault.status, current_main: vault.current_main },
    devices: db.devices
      .filter((device) => device.vault_id === vaultId)
      .map((device) => ({
        device_id: device.device_id,
        status: device.status,
        last_seen_at: device.last_seen_at,
        last_successful_sync_at: device.last_successful_sync_at,
        local_status_label: device.local_status_label === null ? null : 'reported',
        local_error_code: device.local_error_code === null ? null : 'reported_error'
      })),
    connection_counts: db.connections
      .filter((connection) => connection.selected_vault_id === vaultId)
      .reduce<Record<string, number>>((counts, connection) => {
        counts[connection.status] = (counts[connection.status] ?? 0) + 1;
        return counts;
      }, {}),
    conflicts: db.conflicts
      .filter((conflict) => conflict.vault_id === vaultId)
      .map((conflict) => ({
        conflict_id: conflict.conflict_id,
        device_id: conflict.device_id,
        status: conflict.status,
        affected_path_count: conflict.affected_path_count,
        created_at: conflict.created_at,
        ...(conflict.resolved_at ? { resolved_at: conflict.resolved_at } : {})
      })),
    event_cursor: db.event_seq_by_vault[vaultId] ?? 0,
    operation_counts: operationCounts,
    health: { status: health.status, checks: health.checks, detail: health.detail },
    observability,
    redactions: [
      'note bodies',
      'raw vault paths',
      'plugin settings and file bodies',
      'tokens and credentials',
      'Git packfiles and raw blobs',
      'recovery bundle content',
      'request bodies and operation manifests'
    ]
  };
}

async function buildNoteHistoryVersions(
  git: GitService,
  db: DeepReadonly<MetadataDb>,
  vaultId: string,
  currentMain: string,
  path: string,
  limit: number
): Promise<NoteHistoryVersion[]> {
  const historyCommits = await git.firstParentHistory(vaultId, currentMain);
  const versions: NoteHistoryVersion[] = [];
  let pathAtCommit = path;
  for (const commit of historyCommits) {
    const classification = await classifyHistoryOperation(
      git,
      db,
      vaultId,
      commit.commit,
      commit.parentCommit,
      pathAtCommit,
      commit.subject,
      commit.body
    );
    if (classification === null) {
      continue;
    }
    const provenance = historyProvenance(commit.body);
    const provenanceDevice = provenance.device_id
      ? db.devices.find((candidate) => candidate.device_id === provenance.device_id)
      : undefined;
    const provenanceUserId = provenance.user_id ?? provenanceDevice?.user_id;
    versions.push({
      commit: commit.commit,
      parent_commit: commit.parentCommit,
      tree: commit.tree,
      path: classification.path,
      operation_type: classification.operationType,
      timestamp: commit.authorDate,
      author_name: commit.authorName,
      author_email: commit.authorEmail,
      subject: commit.subject,
      ...(classification.previousPath ? { previous_path: classification.previousPath } : {}),
      ...provenance,
      ...(provenanceUserId ? { user_id: provenanceUserId } : {})
    });
    if (classification.previousPath) {
      pathAtCommit = classification.previousPath;
    }
    if (versions.length >= limit) {
      break;
    }
  }
  return versions;
}

async function classifyHistoryOperation(
  git: GitService,
  db: DeepReadonly<MetadataDb>,
  vaultId: string,
  commit: string,
  parentCommit: string | null,
  path: string,
  subject: string,
  body: string
): Promise<{
  operationType: 'create' | 'update' | 'delete' | 'rename' | 'restore' | 'merge' | 'conflict_resolution' | 'revert';
  path: string;
  previousPath: string | null;
} | null> {
  const resolvedConflict = db.conflicts.find(
    (candidate) =>
      candidate.vault_id === vaultId &&
      candidate.resolution_commit === commit &&
      candidate.affected_paths.includes(path)
  );
  if (resolvedConflict) {
    return { operationType: 'conflict_resolution', path, previousPath: null };
  }
  const restorePath = /^path=(.+)$/mu.exec(body)?.[1];
  if ((body.includes('source_commit=') || subject.startsWith('obts: restore ')) && restorePath === path) {
    return { operationType: 'restore', path, previousPath: null };
  }
  const current = await git.readBlobAtPathIfPresent(vaultId, commit, path);
  if (parentCommit === null) {
    return current === null ? null : { operationType: 'create', path, previousPath: null };
  }
  const changes = await git.changedPaths(vaultId, parentCommit, commit);
  const pathChange = changes.find((entry) => entry.path === path);
  // A revert that restores a rename is a revert first: the trailer outranks the rename shape it undoes.
  if (pathChange && /^revert_of=[0-9a-f]{40}$/mu.test(body)) {
    return { operationType: 'revert', path, previousPath: null };
  }
  const rename = changes.find((entry) => entry.status.startsWith('R') && entry.path === path);
  if (rename?.oldPath) {
    return { operationType: 'rename', path: rename.path, previousPath: rename.oldPath };
  }
  if (!pathChange) {
    return null;
  }
  if (body.includes('conflict_id=') || subject.includes('resolve conflict')) {
    return { operationType: 'conflict_resolution', path, previousPath: null };
  }
  const previous = await git.readBlobAtPathIfPresent(vaultId, parentCommit, path);
  if (previous === null && current !== null) {
    return { operationType: 'create', path, previousPath: null };
  }
  if (previous !== null && current === null) {
    return { operationType: 'delete', path, previousPath: null };
  }
  const mergeBase = /^base=([0-9a-f]{40})$/mu.exec(body)?.[1];
  if (subject.includes('merge device changes') && mergeBase !== parentCommit) {
    return { operationType: 'merge', path, previousPath: null };
  }
  return { operationType: 'update', path, previousPath: null };
}

async function inferHistorySourcePath(
  git: GitService,
  db: DeepReadonly<MetadataDb>,
  vaultId: string,
  currentMain: string,
  targetPath: string,
  sourceCommit: string
): Promise<string | null> {
  const history = await buildNoteHistoryVersions(git, db, vaultId, currentMain, targetPath, Number.MAX_SAFE_INTEGER);
  return history.find((version) => version.commit === sourceCommit)?.path ?? null;
}

function historyProvenance(body: string): {
  device_id?: string;
  user_id?: string;
  conflict_id?: string;
  merge_sequence?: number;
  revert_of?: string;
} {
  const deviceId = /^device_id=(.+)$/mu.exec(body)?.[1];
  const userId = /^user_id=(.+)$/mu.exec(body)?.[1];
  const conflictId = /^conflict_id=(.+)$/mu.exec(body)?.[1];
  const mergeSequence = /^merge_sequence=(\d+)$/mu.exec(body)?.[1];
  const revertOf = /^revert_of=([0-9a-f]{40})$/mu.exec(body)?.[1];
  return {
    ...(deviceId ? { device_id: deviceId } : {}),
    ...(userId ? { user_id: userId } : {}),
    ...(conflictId ? { conflict_id: conflictId } : {}),
    ...(mergeSequence ? { merge_sequence: Number.parseInt(mergeSequence, 10) } : {}),
    ...(revertOf ? { revert_of: revertOf } : {})
  };
}

function renderMarkdownDiff(sourceDiff: string, content: string | null): string | null {
  if (content === null) {
    return null;
  }
  const meaningfulDiff = sourceDiff
    .split(/\r?\n/u)
    .filter((line) => (line.startsWith('+') && !line.startsWith('+++')) || (line.startsWith('-') && !line.startsWith('---')))
    .map((line) => {
      const escaped = escapeHtml(line.slice(1));
      return line.startsWith('+') ? `<ins>${escaped}</ins>` : `<del>${escaped}</del>`;
    });
  return meaningfulDiff.length > 0 ? meaningfulDiff.join('<br>') : escapeHtml(content).replaceAll('\n', '<br>');
}

function escapeHtml(value: string): string {
  return value.replace(/[<&>]/gu, (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[char] ?? char);
}

async function abortOperationForRoute(store: MetadataStore, operationId: string, reason: string): Promise<void> {
  await store.mutate((db) => {
    const operation = db.sync_operations.find((candidate) => candidate.operation_id === operationId);
    if (operation && operation.status !== 'committed') {
      operation.status = 'aborted';
      operation.result = { reason };
      operation.updated_at = nowIso();
    }
  });
}

async function prepareRouteRefUpdate(
  store: MetadataStore,
  operationId: string,
  ref: string,
  targetCommit: string
): Promise<void> {
  await store.mutate((db) => {
    const operation = db.sync_operations.find((candidate) => candidate.operation_id === operationId);
    if (!operation || operation.status === 'committed') {
      return;
    }
    operation.target_refs = {
      ...operation.target_refs,
      [ref]: targetCommit
    };
    operation.target_commit = targetCommit;
    operation.updated_at = nowIso();
  });
}

function readEventCursor(request: FastifyRequest): number {
  const query = request.query as { after?: string };
  if (query.after !== undefined && !/^\d+$/u.test(query.after)) {
    throw new ValidationError('invalid_request', 'Invalid event cursor.');
  }
  const after = query.after ? Number.parseInt(query.after, 10) : 0;
  if (!Number.isSafeInteger(after) || after < 0) {
    throw new ValidationError('invalid_request', 'Invalid event cursor.');
  }
  return after;
}

function eventSnapshotForTarget(
  db: DeepReadonly<MetadataDb>,
  vaultId: string,
  deviceId: string,
  targetMain: string,
  afterEventSeq: number,
  baseExplicitDirectories?: string[]
): {
  eventSeq: number;
  directoryIntents: DirectoryIntent[];
  explicitDirectories: string[];
  directoryAcknowledgements: DirectoryIntentAcknowledgement[];
} {
  const vault = db.vaults.find((candidate) => candidate.vault_id === vaultId);
  const currentDirectoryState = db.directory_state_by_vault[vaultId];
  if (vault?.current_main === targetMain) {
    const explicitDirectories = [...(currentDirectoryState?.explicit_dirs ?? [])].sort();
    const eventSeq = db.event_seq_by_vault[vaultId] ?? currentDirectoryState?.last_event_seq ?? 0;
    const relevantEvents = db.events.filter((event) =>
      event.vault_id === vaultId && event.event_seq > afterEventSeq && event.event_seq <= eventSeq
    );
    const eventDirectoryIntents = directoryIntentsFromEvents(relevantEvents);
    const directoryIntents = baseExplicitDirectories === undefined
      ? eventDirectoryIntents
      : compactDirectoryIntents([
          ...directoryIntentsBetweenSnapshots(baseExplicitDirectories, explicitDirectories),
          ...eventDirectoryIntents
        ]);
    return {
      eventSeq,
      directoryIntents,
      explicitDirectories,
      directoryAcknowledgements: directoryAcknowledgementsForDevice(db, relevantEvents, vaultId, deviceId, afterEventSeq, eventSeq)
    };
  }

  const vaultEvents = db.events
    .filter((event) => event.vault_id === vaultId)
    .sort((left, right) => left.event_seq - right.event_seq);
  const mainEvent = [...vaultEvents].reverse().find((event) =>
    event.event_type === 'main_advanced' && event.commit_cursors.main === targetMain
  );
  if (!mainEvent && targetMain !== vault?.root_commit) {
    throw new AuthError(409, 'directory_snapshot_unavailable', 'Historical directory evidence for the requested main is unavailable.');
  }
  const eventSeq = mainEvent?.event_seq ?? 0;
  const throughTarget = vaultEvents.filter((event) => event.event_seq <= eventSeq);
  const eventsAfterBaseline = throughTarget.filter((event) => event.event_seq > afterEventSeq);
  const intervalRetained = eventSeq <= afterEventSeq ||
    (eventsAfterBaseline.length === eventSeq - afterEventSeq &&
      eventsAfterBaseline.every((event, index) => event.event_seq === afterEventSeq + 1 + index));
  const initialBaselineRetained = eventSeq === 0 || throughTarget[0]?.event_seq === 1;
  if (!intervalRetained || (baseExplicitDirectories === undefined && !initialBaselineRetained)) {
    return checkpointedEventSnapshot(db, vaultId, deviceId, eventSeq, afterEventSeq, eventsAfterBaseline, intervalRetained, baseExplicitDirectories);
  }
  const directoryIntents = directoryIntentsFromEvents(eventsAfterBaseline);
  const explicit = new Set<string>(baseExplicitDirectories ?? []);
  for (const intent of directoryIntentsFromEvents(
    baseExplicitDirectories === undefined ? throughTarget : eventsAfterBaseline
  )) {
    if (intent.op === 'delete') {
      for (const candidate of [...explicit]) {
        if (candidate === intent.path || candidate.startsWith(`${intent.path}/`)) explicit.delete(candidate);
      }
    } else {
      explicit.add(intent.path);
    }
  }
  return {
    eventSeq,
    directoryIntents,
    explicitDirectories: [...explicit].sort(),
    directoryAcknowledgements: directoryAcknowledgementsForDevice(
      db,
      throughTarget.filter((event) => event.event_seq > afterEventSeq),
      vaultId,
      deviceId,
      afterEventSeq,
      eventSeq
    )
  };
}

/**
 * Retention pruned part of the history behind an older target. The directory checkpoint still proves the
 * exact target snapshot; a device baseline older than the retained interval receives the net difference to
 * that snapshot, as it does for the current main.
 */
function checkpointedEventSnapshot(
  db: DeepReadonly<MetadataDb>,
  vaultId: string,
  deviceId: string,
  eventSeq: number,
  afterEventSeq: number,
  eventsAfterBaseline: ReadonlyArray<DeepReadonly<EventEnvelope>>,
  intervalRetained: boolean,
  baseExplicitDirectories: string[] | undefined
): {
  eventSeq: number;
  directoryIntents: DirectoryIntent[];
  explicitDirectories: string[];
  directoryAcknowledgements: DirectoryIntentAcknowledgement[];
} {
  const explicitDirectories = directorySnapshotAtEvent(db, vaultId, eventSeq);
  const deviceBaseline = baseExplicitDirectories ?? (afterEventSeq === 0 ? [] : undefined);
  if (explicitDirectories === null || (!intervalRetained && deviceBaseline === undefined)) {
    throw new AuthError(409, 'directory_snapshot_unavailable', 'Historical directory evidence is not contiguous through the requested main.');
  }
  const eventDirectoryIntents = directoryIntentsFromEvents(eventsAfterBaseline);
  return {
    eventSeq,
    directoryIntents: intervalRetained || deviceBaseline === undefined
      ? eventDirectoryIntents
      : compactDirectoryIntents([
          ...directoryIntentsBetweenSnapshots(deviceBaseline, explicitDirectories),
          ...eventDirectoryIntents
        ]),
    explicitDirectories,
    directoryAcknowledgements: directoryAcknowledgementsForDevice(db, eventsAfterBaseline, vaultId, deviceId, afterEventSeq, eventSeq)
  };
}

function historicalAcknowledgementSnapshot(
  db: DeepReadonly<MetadataDb>,
  vaultId: string,
  device: DeepReadonly<DeviceRow>,
  appliedMain: string
): { eventSeq: number; directoryIntents: never[]; explicitDirectories: string[] } | null {
  try {
    const snapshot = eventSnapshotForTarget(
      db,
      vaultId,
      device.device_id,
      appliedMain,
      device.last_applied_event_seq,
      Array.isArray(device.last_applied_explicit_dirs) ? device.last_applied_explicit_dirs : undefined
    );
    return { eventSeq: snapshot.eventSeq, directoryIntents: [], explicitDirectories: snapshot.explicitDirectories };
  } catch {
    return null;
  }
}

function directoryAcknowledgementsForDevice(
  db: Pick<DeepReadonly<MetadataDb>, 'directory_proposal_results'>,
  events: ReadonlyArray<{ readonly payload: DeepReadonly<Record<string, unknown>> }>,
  vaultId: string,
  deviceId: string,
  afterEventSeq: number,
  throughEventSeq: number
): DirectoryIntentAcknowledgement[] {
  const acknowledgements = new Map<string, DirectoryIntentAcknowledgement>();
  for (const event of events) {
    const raw = event.payload.directory_acknowledgements;
    if (!Array.isArray(raw)) continue;
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const value = entry as { device_id?: unknown; intent_id?: unknown; generation?: unknown };
      if (
        value.device_id !== deviceId ||
        typeof value.intent_id !== 'string' ||
        !Number.isSafeInteger(value.generation) ||
        (value.generation as number) < 0
      ) continue;
      acknowledgements.set(`${value.intent_id}\0${value.generation}`, {
        intent_id: value.intent_id,
        generation: value.generation as number
      });
    }
  }
  for (const result of db.directory_proposal_results) {
    if (
      result.vault_id !== vaultId ||
      result.device_id !== deviceId ||
      result.event_seq <= afterEventSeq ||
      result.event_seq > throughEventSeq ||
      (result.status !== 'accepted' && result.status !== 'resolved')
    ) continue;
    for (const acknowledgement of result.acknowledged_intents) {
      acknowledgements.set(`${acknowledgement.intent_id}\0${acknowledgement.generation}`, acknowledgement);
    }
  }
  return [...acknowledgements.values()];
}

function directoryIntentsBetweenSnapshots(previous: readonly string[], current: readonly string[]): DirectoryIntent[] {
  const previousSet = new Set(previous);
  const currentSet = new Set(current);
  const deleted = previous
    .filter((path) => !currentSet.has(path))
    .filter((path) => !previous.some((candidate) => candidate !== path && path.startsWith(`${candidate}/`) && !currentSet.has(candidate)))
    .map((path) => ({ op: 'delete' as const, path }));
  const created = current
    .filter((path) => !previousSet.has(path))
    .map((path) => ({ op: 'create' as const, path }));
  return compactDirectoryIntents([...deleted, ...created]);
}

function directoryIntentsFromEvents(events: ReadonlyArray<{ readonly payload: DeepReadonly<Record<string, unknown>> }>): DirectoryIntent[] {
  const intents: DirectoryIntent[] = [];
  for (const event of events) {
    const rawIntents = event.payload.directory_intents;
    if (!Array.isArray(rawIntents)) {
      continue;
    }
    for (const rawIntent of rawIntents) {
      if (typeof rawIntent !== 'object' || rawIntent === null || Array.isArray(rawIntent)) {
        continue;
      }
      const op = (rawIntent as { op?: unknown }).op;
      const path = (rawIntent as { path?: unknown }).path;
      if ((op === 'create' || op === 'delete') && typeof path === 'string') {
        intents.push({ op, path });
      }
    }
  }
  return compactDirectoryIntents(intents);
}

function compactDirectoryIntents(intents: DirectoryIntent[]): DirectoryIntent[] {
  const byPath = new Map<string, DirectoryIntent>();
  for (const intent of intents) {
    if (intent.op === 'delete') {
      for (const path of [...byPath.keys()]) {
        if (path === intent.path || path.startsWith(`${intent.path}/`)) {
          byPath.delete(path);
        }
      }
    }
    byPath.set(intent.path, intent);
  }
  return [...byPath.values()].sort((left, right) => left.path.localeCompare(right.path) || left.op.localeCompare(right.op));
}

function sendEventPage(
  reply: FastifyReply,
  requestId: string,
  db: DeepReadonly<MetadataDb>,
  vaultId: string,
  after: number
): FastifyReply | { events: ReadonlyArray<DeepReadonly<EventEnvelope>>; current_event_seq: number } {
  const vaultEvents = db.events
    .filter((event) => event.vault_id === vaultId)
    .sort((left, right) => left.event_seq - right.event_seq);
  const oldestAvailableEventSeq = vaultEvents[0]?.event_seq;
  const currentEventSeq = db.event_seq_by_vault[vaultId] ?? 0;
  if (oldestAvailableEventSeq === undefined && currentEventSeq > 0 && after < currentEventSeq) {
    return reply.status(410).send({
      error: {
        code: 'event_cursor_expired',
        message: 'Event cursor is no longer available; refresh vault state before polling again.',
        request_id: requestId,
        details: {
          current_event_seq: currentEventSeq,
          oldest_available_event_seq: currentEventSeq + 1
        }
      }
    });
  }
  if (oldestAvailableEventSeq !== undefined && after < oldestAvailableEventSeq - 1) {
    return reply.status(410).send({
      error: {
        code: 'event_cursor_expired',
        message: 'Event cursor is no longer available; refresh vault state before polling again.',
        request_id: requestId,
        details: {
          current_event_seq: currentEventSeq,
          oldest_available_event_seq: oldestAvailableEventSeq
        }
      }
    });
  }
  return {
    events: vaultEvents.filter((event) => event.event_seq > after),
    current_event_seq: currentEventSeq
  };
}

function setSessionCookie(reply: FastifyReply, config: ServerConfig, sessionId: string): void {
  reply.setCookie(config.sessionCookieName, sessionId, {
    httpOnly: true,
    secure: config.sessionCookieSecure,
    sameSite: 'strict',
    path: '/'
  });
}

function setApiCorsHeaders(request: FastifyRequest, reply: FastifyReply): void {
  if (!request.url.startsWith('/api/v1/')) {
    return;
  }
  reply.header('access-control-allow-origin', '*');
  reply.header('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
  reply.header('access-control-allow-headers', 'authorization, content-type, x-obts-csrf, x-obts-chunk-sha256');
  reply.header('access-control-max-age', '600');
}

function cookieOptions(config: ServerConfig): { path: string; secure: boolean; sameSite: 'strict' } {
  return {
    path: '/',
    secure: config.sessionCookieSecure,
    sameSite: 'strict'
  };
}

function requestBody(request: FastifyRequest): Record<string, unknown> {
  const body: unknown = request.body;
  assertRecord(body);
  return body;
}

function readRootIgnoreCapability(body: Record<string, unknown>): 'root-ignore-v1' | undefined {
  if (body.root_ignore_capability === undefined) return undefined;
  if (body.root_ignore_capability !== 'root-ignore-v1') {
    throw new ValidationError('invalid_request', 'Unsupported root ignore capability.');
  }
  return 'root-ignore-v1';
}

async function requireRootIgnoreCapability(
  git: GitService,
  vaultId: string,
  targetMain: string,
  capability: 'root-ignore-v1' | undefined
): Promise<string | null> {
  const { oid } = await git.readRootIgnoreBlob(vaultId, targetMain);
  if (oid !== null && capability !== 'root-ignore-v1') {
    throw new AuthError(409, 'root_ignore_capability_required', 'Update to a capable device before syncing this vault.');
  }
  return oid;
}

function readDeviceStatusReport(record: Record<string, unknown>): {
  pluginVersion: string;
  localStatusLabel: string;
  localErrorCode: string | null;
  localQueueStatus: string | null;
  localMain: string | null;
  localHead: string | null;
  pathCapabilities: Record<string, unknown> | null;
} {
  return {
    pluginVersion: safeReportedPluginVersion(readBoundedString(record, 'plugin_version', 80)),
    localStatusLabel: readBoundedString(record, 'local_status_label', 80),
    localErrorCode: safeReportedErrorCode(readNullableBoundedString(record, 'local_error_code', 120)),
    localQueueStatus: safeReportedQueueStatus(readNullableBoundedString(record, 'local_queue_status', 80)),
    localMain: readNullableCommitId(record, 'local_main'),
    localHead: readNullableCommitId(record, 'local_head'),
    pathCapabilities: safePathCapabilities(readNullableSmallRecord(record, 'path_capabilities'))
  };
}

const reportedErrorCodes = new Set([
  'applied_main_acknowledgement_failed', 'apply_journal_recovery_required', 'apply_lock_active', 'apply_recovery_required',
  'blocked_integrity', 'chunk_digest_mismatch', 'chunk_too_large', 'catchup_local_changes', 'conflict_review_required',
  'connection_not_approved', 'device_blocked', 'device_identity_mismatch', 'device_revoked', 'directory_acknowledgement_missing',
  'directory_baseline_recovery_journal_invalid', 'directory_baseline_recovery_unsafe',
  'directory_delete_failed', 'directory_identity_unavailable',
  'directory_inspection_failed', 'directory_materialization_failed', 'directory_recovery_changed',
  'directory_recovery_choice_invalid', 'directory_recovery_decision_required',
  'directory_recovery_journal_invalid', 'directory_recovery_journal_mismatch', 'directory_recovery_not_pending',
  'displaced_recovery_archive_exists', 'exclusive_write_unavailable', 'file_too_large', 'git_error',
  'initial_import_confirmation_required', 'invalid_onboarding_base', 'invalid_path', 'invalid_transfer_checkpoint',
  'invalid_transfer_cursor', 'invalid_transfer_plan', 'local_queue_changed', 'local_ref_changed',
  'local_ref_lease_lost', 'local_ref_lock_active', 'local_ref_recovery_required', 'local_snapshot_changed',
  'local_state_already_paired', 'local_state_incomplete', 'network_error', 'not_paired',
  'object_too_large_for_chunk', 'onboarding_catchup_busy', 'onboarding_identity_mismatch',
  'onboarding_incomplete', 'onboarding_local_changes_after_submit', 'onboarding_snapshot_changed',
  'operation_interrupted_by_reload', 'pack_preparation_failed', 'partial_local_state',
  'recovery_bundle_durability_unavailable', 'recovery_bundle_failed', 'recovery_bundle_verification_failed',
  'replace_local_with_server_not_required', 'replace_local_with_server_required',
  'same_device_non_fast_forward', 'server_git_error',
  'server_processing_error', 'server_recovery_required', 'server_update_required', 'stale_device_ref',
  'stale_directory_proposal_base', 'sync_error', 'sync_lease_blocked', 'target_blob_size_mismatch',
  'target_blob_size_unavailable', 'transfer_closed',
  'transfer_incomplete', 'transfer_too_large', 'unportable_target_paths', 'unsafe_local_state', 'upload_interrupted'
]);

function restrictedNamePlatforms(devices: ReadonlyArray<DeepReadonly<DeviceRow>>): string[] {
  const platforms = new Set<string>();
  for (const device of devices) {
    const platform = device.path_capabilities?.platform;
    if (!isDeviceRevoked(device) && isRestrictedNamePlatform(platform)) platforms.add(String(platform));
  }
  return [...platforms].sort();
}

function safeReportedErrorCode(code: string | null): string | null {
  if (code === null) return null;
  return reportedErrorCodes.has(code) ? code : 'sync_error';
}

function safeReportedQueueStatus(status: string | null): 'idle' | 'queued_local' | 'uploading' | 'merged' | 'conflicted' | 'blocked_recovery' | 'unknown' | null {
  if (status === null) return null;
  return (['idle', 'queued_local', 'uploading', 'merged', 'conflicted', 'blocked_recovery'] as const).find((value) => value === status) ?? 'unknown';
}

function safePathCapabilities(value: Record<string, unknown> | null): Record<string, unknown> | null {
  if (value === null) return null;
  return {
    adapter: value.adapter === 'obsidian-data-adapter' ? value.adapter : 'unknown',
    platform: typeof value.platform === 'string' && ['ios', 'android', 'linux', 'darwin', 'win32'].includes(value.platform) ? value.platform : 'unknown',
    ...(value.root_ignore === true ? { root_ignore: true } : {})
  };
}

const ACTIVE_STATUS_BASES = 'Checking|Checking changes|Verifying contents|Preparing upload|Uploading|Applying|Merging|Server retrying|Repairing baseline|Finishing update|Waiting for operation';
const ACTIVE_STATUS_QUALIFIERS = 'planning objects|revalidating|verifying vault|verifying|checking local edits|listing vault files|finishing|requesting changes|local files|checking directories|preserving local changes|acknowledging';
const REPORTED_ACTIVE_STATUS = new RegExp(String.raw`^((?:${ACTIVE_STATUS_BASES})(?: \((?:${ACTIVE_STATUS_QUALIFIERS})\))?)(?: ([0-9]+)\/([0-9]+)| \(~(0|10|20|30|40|50|60|70|80|90|100)%\))?( \(taking longer than expected\))?$`, 'u');
const NORMALIZED_ACTIVE_STATUS = new RegExp(String.raw`^(?:${ACTIVE_STATUS_BASES})(?: \((?:${ACTIVE_STATUS_QUALIFIERS})\))?(?: \(~(?:0|10|20|30|40|50|60|70|80|90|100)%\))?(?: \(taking longer than expected\))?$`, 'u');

function safeReportedStatusLabel(label: string | null, errorCode: string | null): string {
  if (errorCode) return normalizedLocalDashboardLabel(label, errorCode);
  if (label === 'Unsafe local state' || label === 'Review needed' || label === 'Needs recovery') return 'Out of sync';
  if (label && ['Synced', 'Ahead', 'Behind', 'Offline', 'Out of sync', 'Blocked', 'Server repair required', 'Paused', 'Out of sync — file exceeds upload limit', 'Out of sync — upload limit exceeded', 'Out of sync — local recovery required', 'Out of sync — file names need repair'].includes(label)) return label;
  const inventory = label?.match(/^(Applying \(listing vault files\)) [0-9]+ files · [0-9]+ directories( \(taking longer than expected\))?$/u);
  if (inventory) label = `${inventory[1]}${inventory[2] ?? ''}`;
  const active = label?.match(REPORTED_ACTIVE_STATUS);
  if (active) {
    const completed = Number(active[2]);
    const total = Number(active[3]);
    const bucket = active[4] ?? (active[2] !== undefined && Number.isSafeInteger(completed) && Number.isSafeInteger(total) && total > 0 && completed <= total
      ? String(Math.floor(completed / total * 10) * 10)
      : null);
    return `${active[1]}${bucket === null ? '' : ` (~${bucket}%)`}${active[5] ?? ''}`;
  }
  return label === null ? 'Checking' : 'Out of sync';
}

function readBoundedString(record: Record<string, unknown>, key: string, maxLength: number): string {
  const value = readString(record, key);
  if (value.length > maxLength) {
    throw new ValidationError('invalid_request', `${key} is too long.`);
  }
  return value;
}

function readNullableBoundedString(record: Record<string, unknown>, key: string, maxLength: number): string | null {
  const value = record[key];
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new ValidationError('invalid_request', `${key} must be a string or null.`);
  }
  if (value.length > maxLength) {
    throw new ValidationError('invalid_request', `${key} is too long.`);
  }
  return value;
}

function readMetadataConflictRules(record: Record<string, unknown>, key = 'metadata_conflict_rules') {
  try {
    return validateMetadataConflictRules(record[key]);
  } catch (error) {
    throw new ValidationError('invalid_request', error instanceof Error ? error.message : `${key} is invalid.`);
  }
}

function readRequiredNullableCommitId(record: Record<string, unknown>, key: string): string | null {
  if (!Object.prototype.hasOwnProperty.call(record, key)) {
    throw new ValidationError('invalid_request', `${key} is required.`);
  }
  return readNullableCommitId(record, key);
}

function readNullableText(record: Record<string, unknown>, key: string): string | null {
  if (!Object.prototype.hasOwnProperty.call(record, key)) {
    throw new ValidationError('invalid_request', `${key} is required.`);
  }
  const value = record[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > MAX_ROOT_IGNORE_BYTES) {
    throw new ValidationError('invalid_request', `${key} must be UTF-8 text within the byte limit or null.`);
  }
  return value;
}

function readNullableCommitId(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new ValidationError('invalid_request', `${key} must be a commit ID or null.`);
  }
  return readCommitId(record, key);
}

function readNullableSmallRecord(record: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const value = record[key];
  if (value === null || value === undefined) {
    return null;
  }
  assertRecord(value);
  if (JSON.stringify(value).length > 4096) {
    throw new ValidationError('invalid_request', `${key} is too large.`);
  }
  return value;
}

function connectionPathParams(request: FastifyRequest): { connectionId: string } {
  const params = request.params as Record<string, string>;
  const connectionId = params.connectionId;
  if (!connectionId) {
    throw new ValidationError('invalid_request', 'Connection ID is required.');
  }
  return { connectionId };
}

function readBearerToken(header: string | undefined): string {
  if (!header?.startsWith('Bearer ') || header.length <= 'Bearer '.length) {
    throw new AuthError(401, 'invalid_connection', 'Connection authorization is invalid or expired.');
  }
  return header.slice('Bearer '.length);
}

function readOptionalNullableString(record: Record<string, unknown>, field: string): string | null {
  const value = record[field];
  if (value === undefined || value === null || value === '') {
    return null;
  }
  if (typeof value !== 'string') {
    throw new ValidationError('invalid_request', `Invalid field: ${field}.`, { field });
  }
  return value;
}

function readRequiredBoolean(record: Record<string, unknown>, field: string): boolean {
  const value = readOptionalBoolean(record, field);
  if (value === undefined) {
    throw new ValidationError('invalid_request', `Missing or invalid field: ${field}.`, { field });
  }
  return value;
}

function connectionReviewTargetVaultId(
  db: Pick<DeepReadonly<MetadataDb>, 'devices'>,
  connection: DeepReadonly<ConnectionRequestRow>
): string | null {
  if (connection.selected_vault_id) return connection.selected_vault_id;
  if (!connection.created_device_id) return null;
  return db.devices.find((device) => device.device_id === connection.created_device_id)?.vault_id ?? null;
}

function isSyncLifecycleLockingRoute(method: string, path: string): boolean {
  if (method === 'POST' && (
    /^\/api\/v1\/vaults\/[^/]+\/sync\/push$/u.test(path) ||
    /^\/api\/v1\/vaults\/[^/]+\/sync\/applied$/u.test(path) ||
    /^\/api\/v1\/vaults\/[^/]+\/history\/restore$/u.test(path) ||
    /^\/api\/v1\/vaults\/[^/]+\/maintenance\/git-gc\/start$/u.test(path) ||
    /^\/api\/v1\/vaults\/[^/]+\/conflicts\/[^/]+\/(?:refresh|preview|resolve)$/u.test(path) ||
    /^\/api\/v1\/vaults\/[^/]+\/history\/commits\/[0-9a-f]{40}\/revert\/(?:preview|apply)$/u.test(path) ||
    /^\/api\/v1\/vaults\/[^/]+\/sync\/push-transfers\/[^/]+\/finalize$/u.test(path)
  )) return true;
  return method === 'GET' && /^\/api\/v1\/vaults\/[^/]+\/sync\/push-transfers\/[^/]+$/u.test(path);
}

function pathParams(request: FastifyRequest): { vaultId: string } {
  const params = request.params as { vaultId?: string };
  if (!params.vaultId) {
    throw new ValidationError('invalid_request', 'Missing vault ID.');
  }
  return { vaultId: params.vaultId };
}

function userPathParams(request: FastifyRequest): { userId: string } {
  const params = request.params as { userId?: string };
  if (!params.userId) {
    throw new ValidationError('invalid_request', 'Missing user ID.');
  }
  return { userId: params.userId };
}

function vaultDevicePathParams(request: FastifyRequest): { vaultId: string; deviceId: string } {
  const params = request.params as { vaultId?: string; deviceId?: string };
  if (!params.vaultId || !params.deviceId) {
    throw new ValidationError('invalid_request', 'Missing vault or device ID.');
  }
  return { vaultId: params.vaultId, deviceId: params.deviceId };
}

function vaultConflictPathParams(request: FastifyRequest): { vaultId: string; conflictId: string } {
  const params = request.params as { vaultId?: string; conflictId?: string };
  if (!params.vaultId || !params.conflictId) {
    throw new ValidationError('invalid_request', 'Missing vault or conflict ID.');
  }
  return { vaultId: params.vaultId, conflictId: params.conflictId };
}

function vaultCommitPathParams(request: FastifyRequest): { vaultId: string; sha: string } {
  const params = request.params as { vaultId?: string; sha?: string };
  if (!params.vaultId || !params.sha) {
    throw new ValidationError('invalid_request', 'Missing vault or commit ID.');
  }
  if (!/^[0-9a-f]{40}$/u.test(params.sha)) {
    throw new ValidationError('invalid_request', 'Invalid commit ID: sha.', { field: 'sha' });
  }
  return { vaultId: params.vaultId, sha: params.sha };
}

/** Continuation of the commit list: the last commit of the previous page, strictly below it. */
function readCommitListCursor(value: string | undefined): string | null {
  if (value === undefined || value === '') return null;
  if (!/^[0-9a-f]{40}$/u.test(value)) {
    throw new ValidationError('invalid_request', 'Commit list cursor must be a full commit ID.', { field: 'cursor' });
  }
  return value;
}

function readCommitListLimit(value: string | undefined): number {
  if (value === undefined || value === '') return 25;
  if (!/^\d{1,3}$/u.test(value)) {
    throw new ValidationError('invalid_request', 'Commit list limit must be an integer from 1 to 50.', { field: 'limit' });
  }
  const limit = Number.parseInt(value, 10);
  if (limit < 1 || limit > 50) {
    throw new ValidationError('invalid_request', 'Commit list limit must be an integer from 1 to 50.', { field: 'limit' });
  }
  return limit;
}

/** `Obts-Batch` trailer id from the `?batch=` deep link; an opaque bounded token. */
function readBatchTrailerId(value: string | undefined): string | null {
  if (value === undefined || value === '') return null;
  if (!/^[A-Za-z0-9_.:-]{1,80}$/u.test(value)) {
    throw new ValidationError('invalid_request', 'Batch reference must be a bounded identifier.', { field: 'batch' });
  }
  return value;
}

function readRevealSensitive(body: Record<string, unknown>): boolean {
  return readOptionalBoolean(body, 'reveal_sensitive') === true;
}

function readRevertFingerprint(body: Record<string, unknown>): string {
  const value = readBoundedString(body, 'review_fingerprint', 64);
  if (!/^[0-9a-f]{64}$/u.test(value)) {
    throw new ValidationError('invalid_request', 'Invalid review fingerprint.', { field: 'review_fingerprint' });
  }
  return value;
}

function readOptionalCommitId(record: Record<string, unknown>, field: string): string | undefined {
  if (record[field] === undefined) return undefined;
  return readCommitId(record, field);
}

function isPerFileResolutionChoice(value: unknown): value is PerFileResolutionChoice {
  return (
    value === 'keep_server' ||
    value === 'use_device' ||
    value === 'keep_both_files' ||
    value === 'insert_both_blocks' ||
    value === 'manual'
  );
}

function isConflictResolutionKind(value: unknown): value is ConflictResolutionKind {
  return isPerFileResolutionChoice(value) || value === 'per_file';
}

function readConflictResolutionKind(record: Record<string, unknown>): ConflictResolutionKind {
  const value = readString(record, 'resolution_kind');
  if (!isConflictResolutionKind(value)) {
    throw new ValidationError('invalid_request', 'Invalid conflict resolution kind.', { field: 'resolution_kind' });
  }
  return value;
}

function readPerFileResolution(record: Record<string, unknown>): PerFileResolutionEntry[] | undefined {
  const value = record.per_file;
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new ValidationError('invalid_request', 'Per-file resolution must be an array.', { field: 'per_file' });
  }
  return value.map((entry, index) => {
    assertRecord(entry);
    const paths = entry.paths;
    if (!Array.isArray(paths) || paths.length === 0) {
      throw new ValidationError('invalid_request', 'Per-file resolution entries require affected paths.', {
        field: `per_file.${index}.paths`
      });
    }
    const choice = entry.choice;
    if (!isPerFileResolutionChoice(choice)) {
      throw new ValidationError('invalid_request', 'Invalid per-file resolution choice.', { field: `per_file.${index}.choice` });
    }
    const manualFilePlan = readManualFilePlan(entry);
    return {
      paths: paths.map((path: unknown, pathIndex) => {
        if (typeof path !== 'string' || !isSyncableVaultPath(path)) {
          throw new ValidationError('invalid_path', 'Path is not syncable vault content.', {
            field: `per_file.${index}.paths.${pathIndex}`
          });
        }
        return path;
      }),
      choice,
      ...(manualFilePlan === undefined ? {} : { manual_file_plan: manualFilePlan })
    };
  });
}

function readManualResolutionFiles(record: Record<string, unknown>): Record<string, string | null> | undefined {
  const value = record.manual_files;
  if (value === undefined) {
    return undefined;
  }
  assertRecord(value);
  const files: Record<string, string | null> = {};
  for (const [path, content] of Object.entries(value)) {
    if (typeof content !== 'string' && content !== null) {
      throw new ValidationError('invalid_request', 'Manual resolution file values must be strings or null.', {
        field: 'manual_files'
      });
    }
    files[path] = content;
  }
  return files;
}

function readManualFilePlan(record: Record<string, unknown>): ManualFilePlanEntry[] | undefined {
  const value = record.manual_file_plan;
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new ValidationError('invalid_request', 'Manual file plan must be an array.', { field: 'manual_file_plan' });
  }
  return value.map((entry, index) => {
    assertRecord(entry);
    const path = readVaultContentPath(entry, 'path');
    const content = entry.content;
    if (typeof content !== 'string' && content !== null) {
      throw new ValidationError('invalid_request', 'Manual file plan content values must be strings or null.', {
        field: `manual_file_plan.${index}.content`
      });
    }
    return { path, content };
  });
}

async function readPushMultipart(request: FastifyRequest): Promise<{
  manifest: ReturnType<typeof parseDevicePushManifest>;
  packfile: Buffer;
}> {
  if (!request.isMultipart()) {
    throw new ValidationError('invalid_content_type', 'Expected multipart/form-data.');
  }
  let manifestValue: unknown = null;
  let packfile: Buffer | null = null;
  for await (const part of request.parts()) {
    if (part.type === 'field' && part.fieldname === 'manifest') {
      manifestValue = part.value;
    }
    if (part.type === 'file' && part.fieldname === 'packfile') {
      packfile = await part.toBuffer();
    }
  }
  if (manifestValue === null || packfile === null) {
    throw new ValidationError('invalid_request', 'Push requires manifest and packfile parts.');
  }
  return {
    manifest: parseDevicePushManifest(readMultipartJsonObject(manifestValue)),
    packfile
  };
}

async function readPullMultipart(request: FastifyRequest): Promise<DevicePullRequest> {
  if (!request.isMultipart()) {
    throw new ValidationError('invalid_content_type', 'Expected multipart/form-data.');
  }
  let manifestValue: unknown = null;
  let sawPackfilePart = false;
  for await (const part of request.parts()) {
    if (part.type === 'field' && part.fieldname === 'manifest') {
      manifestValue = part.value;
    }
    if (part.type === 'file' && part.fieldname === 'packfile') {
      await part.toBuffer();
      sawPackfilePart = true;
    }
  }
  if (manifestValue === null || !sawPackfilePart) {
    throw new ValidationError('invalid_request', 'Pull requires manifest and packfile parts.');
  }
  return parseDevicePullRequest(readMultipartJsonObject(manifestValue));
}

function readMultipartJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    return parseJsonObject(value);
  }
  assertRecord(value);
  return value;
}

async function createPullObjectChunk(
  git: GitService,
  vaultId: string,
  target: string,
  have: string | null,
  cursor: number,
  config: ServerConfig
): Promise<{ packfile: Buffer; nextCursor: number; complete: boolean }> {
  const objects = await git.reachableObjectSizes(vaultId, target, have);
  const totalObjectBytes = objects.reduce((total, entry) => total + entry.size, 0);
  if (totalObjectBytes > config.maxTransferBytes) {
    throw new AuthError(413, 'transfer_too_large', 'Pull exceeds the configured aggregate transfer limit.');
  }
  const targetBytes = Math.max(1_048_576, Math.floor(config.transferChunkBytes * 0.75));
  const packHeadroom = Math.min(1_048_576, Math.max(64 * 1024, Math.floor(config.transferChunkBytes * 0.1)));
  const groups: string[][] = [];
  let group: string[] = [];
  let groupBytes = 0;
  for (const object of objects) {
    if (object.size > config.transferChunkBytes - packHeadroom) {
      throw new AuthError(413, 'object_too_large_for_chunk', 'A Git object exceeds the negotiated chunk limit.');
    }
    if (group.length > 0 && groupBytes + object.size > targetBytes) {
      groups.push(group);
      group = [];
      groupBytes = 0;
    }
    group.push(object.oid);
    groupBytes += object.size;
  }
  if (group.length > 0) groups.push(group);
  if (groups.length > config.maxTransferChunks) {
    throw new AuthError(413, 'too_many_chunks', 'Pull exceeds the configured chunk-count limit.');
  }
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > groups.length) {
    throw new ValidationError('invalid_request', 'Invalid transfer cursor.', { field: 'cursor' });
  }
  if (cursor === groups.length) return { packfile: Buffer.alloc(0), nextCursor: cursor, complete: true };
  const packfile = await git.exportObjectPack(vaultId, groups[cursor]!, config.transferChunkBytes);
  if (packfile.byteLength > config.transferChunkBytes) {
    throw new AuthError(413, 'chunk_too_large', 'Generated Git pack exceeds the negotiated chunk limit.');
  }
  const nextCursor = cursor + 1;
  return { packfile, nextCursor, complete: nextCursor === groups.length };
}

function sendMultipart(reply: FastifyReply, input: { manifest: object; packfile: Buffer }): FastifyReply {
  const boundary = `obts-${sha256Hex(Buffer.from(`${JSON.stringify(input.manifest)}:${input.packfile.byteLength}`)).slice(0, 24)}`;
  const manifest = Buffer.from(JSON.stringify(input.manifest), 'utf8');
  const chunks = [
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="manifest"\r\nContent-Type: application/json\r\n\r\n`),
    manifest,
    Buffer.from(
      `\r\n--${boundary}\r\nContent-Disposition: form-data; name="packfile"; filename="pack.pack"\r\nContent-Type: application/x-git-packed-objects\r\n\r\n`
    ),
    input.packfile,
    Buffer.from(`\r\n--${boundary}--\r\n`)
  ];
  return reply.header('content-type', `multipart/form-data; boundary=${boundary}`).send(Buffer.concat(chunks));
}

async function sendDashboardStatic(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
  const dashboardRoot = await dashboardStaticRoot();
  const url = new URL(request.url, 'http://obts.local');
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return sendStaticNotFound(reply, request.id);
  }
  const relativePath =
    pathname === '/' || pathname === '/dashboard' || pathname.startsWith('/dashboard/') || pathname.startsWith('/connect/')
      ? 'index.html'
      : pathname.replace(/^\/+/u, '');
  const absolutePath = resolve(dashboardRoot, relativePath);
  if (!absolutePath.startsWith(`${dashboardRoot}/`) && absolutePath !== dashboardRoot) {
    return sendStaticNotFound(reply, request.id);
  }
  try {
    const fileStat = await stat(absolutePath);
    if (!fileStat.isFile()) {
      throw new Error('not a file');
    }
    return reply.header('content-type', contentTypeForPath(absolutePath)).send(await readFile(absolutePath));
  } catch {
    if (relativePath === 'index.html') {
      return reply
        .header('content-type', 'text/html; charset=utf-8')
        .status(503)
        .send('<!doctype html><title>obts dashboard unavailable</title><p>Dashboard assets have not been built.</p>');
    }
    return sendStaticNotFound(reply, request.id);
  }
}

// Public plugin code, served without authentication (OBTS-SEC-PLUGIN-001). `no-store` keeps a CDN
// from pairing a cached `main.js` with newer checksums.
async function sendPluginDistribution(
  config: ServerConfig,
  request: FastifyRequest,
  reply: FastifyReply,
  name: string | null
): Promise<FastifyReply> {
  reply.header('cache-control', 'no-store');
  if (name === null) return sendStaticNotFound(reply, request.id);
  const read = async (file: string) => await readFile(join(pluginDistributionRoot, file));
  try {
    if (name === 'SHA256SUMS') {
      const lines = await Promise.all(PLUGIN_FILES.map(async (file) => `${sha256Hex(await read(file))}  ${file}\n`));
      return reply.header('content-type', 'text/plain; charset=utf-8').send(lines.join(''));
    }
    const body = name === 'install.sh'
      ? (await read(name)).toString('utf8').replaceAll('__OBTS_SERVER_URL__', () => new URL(config.publicBaseUrl).origin)
      : await read(name);
    return reply.header('content-type', contentTypeForPath(name)).send(body);
  } catch {
    return sendStaticNotFound(reply, request.id);
  }
}

async function dashboardStaticRoot(): Promise<string> {
  dashboardRootPromise ??= findDashboardStaticRoot();
  return await dashboardRootPromise;
}

async function findDashboardStaticRoot(): Promise<string> {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const moduleRoot = resolve(moduleDir, '..', '..', 'frontend', 'dashboard');
  const cwdBuildRoot = resolve(process.cwd(), 'dist', 'frontend', 'dashboard');
  const roots = [...new Set([moduleRoot, cwdBuildRoot])];
  const builtRoot = await firstRootMatching(roots, async (root) => (await isFile(join(root, 'index.html'))) && (await isDirectory(join(root, 'assets'))));
  if (builtRoot) {
    return builtRoot;
  }
  const runningFromSource = moduleDir.endsWith('/src/server') || moduleDir.endsWith('\\src\\server');
  return runningFromSource ? cwdBuildRoot : moduleRoot;
}

function sendStaticNotFound(reply: FastifyReply, requestId: string): FastifyReply {
  return reply.status(404).send({
    error: {
      code: 'not_found',
      message: 'Resource not found.',
      request_id: requestId,
      details: {}
    }
  });
}

async function firstRootMatching(roots: string[], predicate: (root: string) => Promise<boolean>): Promise<string | null> {
  for (const root of roots) {
    if (await predicate(root)) {
      return root;
    }
  }
  return null;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function contentTypeForPath(path: string): string {
  switch (extname(path)) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
      return 'text/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.sh':
      return 'text/x-shellscript; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    default:
      return 'application/octet-stream';
  }
}

function requireCompatiblePlugin(reportedVersion: string | undefined, storedVersion: string | null): PluginCompatibility {
  const compatibility = describePluginCompatibility(reportedVersion ?? storedVersion ?? LEGACY_PLUGIN_VERSION);
  if (compatibility.update_required) {
    throw new AuthError(
      409,
      'plugin_update_required',
      `Obsidian True Sync ${compatibility.minimum_version} or newer is required.`
    );
  }
  return compatibility;
}

function isVaultDeletionMutation(request: FastifyRequest): boolean {
  const path = request.url.split('?')[0] ?? request.url;
  return request.method === 'DELETE' && /^\/api\/v1\/vaults\/[^/]+$/u.test(path);
}

function isTransferDurabilityRoute(request: FastifyRequest): boolean {
  const path = request.url.split('?')[0] ?? request.url;
  return request.method === 'POST' && /^\/api\/v1\/vaults\/[^/]+\/sync\/(?:push|pull|pull-chunk)$/u.test(path);
}

async function sendError(error: Error, request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (reply.sent) {
    return;
  }
  if (isMultipartInvalidJsonError(error)) {
    await reply.status(400).send({
      error: {
        code: 'invalid_json',
        message: 'Expected valid JSON.',
        request_id: request.id,
        details: {}
      }
    });
    return;
  }
  if (isMultipartLimitError(error)) {
    await reply.status(413).send({
      error: {
        code: 'upload_too_large',
        message: 'Uploaded multipart content exceeds the configured byte limit.',
        request_id: request.id,
        details: {}
      }
    });
    return;
  }
  const framework = frameworkClientError(error);
  if (framework) {
    await reply.status(framework.status).send({
      error: { code: framework.code, message: framework.message, request_id: request.id, details: {} }
    });
    return;
  }
  if (error instanceof AuthError) {
    await reply.status(error.statusCode).send({
      error: {
        code: error.code,
        message: error.message,
        request_id: request.id,
        details: error.details
      }
    });
    return;
  }
  if (error instanceof ValidationError) {
    await reply.status(400).send({
      error: {
        code: error.code,
        message: error.message,
        request_id: request.id,
        details: error.details
      }
    });
    return;
  }
  if (error instanceof PathPolicyViolation || error instanceof RootIgnorePolicyError) {
    await reply.status(409).send({
      error: {
        code: error.code,
        message: 'The resulting vault tree violates the root ignore or path policy.',
        request_id: request.id,
        details: {}
      }
    });
    return;
  }
  if (error instanceof GitCommandError) {
    await reply.status(500).send({
      error: {
        code: 'git_error',
        message: 'Git operation failed.',
        request_id: request.id,
        details: {}
      }
    });
    return;
  }
  await reply.status(500).send({
    error: {
      code: 'internal_error',
      message: 'Internal server error.',
      request_id: request.id,
      details: {}
    }
  });
}

async function checkWritableDirectory(path: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const probe = join(path, `.obts-ready-${process.pid}-${Date.now()}`);
  try {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const directory = await stat(path);
    if (!directory.isDirectory() || (directory.mode & 0o700) !== 0o700) {
      return { ok: false, error: 'persistent directory permissions do not allow owner read, write, and search access' };
    }
    if ((directory.mode & 0o077) !== 0) {
      return { ok: false, error: 'persistent directory permissions allow group or other access' };
    }
    await writeFile(probe, 'ok', { mode: 0o600 });
    await rm(probe, { force: true });
    return { ok: true };
  } catch {
    return { ok: false, error: 'persistent directory is not writable' };
  }
}

async function checkRestrictedFile(path: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const file = await stat(path);
    if (!file.isFile() || (file.mode & 0o600) !== 0o600) {
      return { ok: false, error: 'persistent metadata permissions do not allow owner read and write access' };
    }
    if ((file.mode & 0o077) !== 0) {
      return { ok: false, error: 'persistent metadata permissions allow group or other access' };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'persistent metadata file is missing or inaccessible' };
  }
}

async function buildReadinessSummary(
  config: ServerConfig,
  store: MetadataStore,
  git: GitService,
  lifecycle?: VaultLifecycleCoordinator,
  transfer?: ChunkTransferService,
  log: OperationalLog = silentOperationalLog,
  source: ReadinessSource = 'request'
): Promise<ReadinessSummary> {
  if (!store.isReady() || lifecycle && !lifecycle.isReady()) {
    return {
      status: 'not_ready',
      checks: {
        metadata: true,
        metadata_store: false,
        git: false,
        setup_complete: false,
        migrations: false,
        git_store: false,
        temp_workspace: false,
        filesystem_permissions: false,
        event_delivery: false,
        persistent_state: false
      },
      detail: 'metadata lifecycle durability is unavailable',
      git_version: 'unknown'
    };
  }
  const gitReady = await git.checkReady();
  const { db } = await store.snapshotVersioned();
  const dataDirectoryReady = await checkWritableDirectory(config.dataDir);
  const metadataDirectoryReady = await checkWritableDirectory(join(config.dataDir, 'metadata'));
  const metadataFileReady = await checkRestrictedFile(join(config.dataDir, 'metadata', 'phase1.json'));
  const metadataStoreReady = metadataDirectoryReady.ok && metadataFileReady.ok && store.isReady() && (lifecycle?.isReady() ?? true);
  const gitStoreReady = await checkWritableDirectory(config.gitStoreDir);
  const tempWorkspaceReady = await checkWritableDirectory(config.tempDir);
  const transferCheck = transfer === undefined
    ? { ok: true as const }
    : await transfer.checkReady();
  let persistentState = transferCheck.ok
    ? await checkPersistentState(db, store, git)
    : { ok: false as const, error: transferCheck.error };
  if (!persistentState.ok && persistentState.vaultId) {
    persistentState = await confirmPersistentStateFailure(store, git, log, source);
  }
  const eventDelivery = checkEventDelivery(db);
  const filesystemPermissions = dataDirectoryReady.ok && metadataStoreReady && gitStoreReady.ok && tempWorkspaceReady.ok;
  const checks = {
    metadata: true,
    metadata_store: metadataStoreReady,
    git: gitReady.ok,
    setup_complete: db.setup_complete,
    migrations: db.schema_version === 8,
    git_store: gitStoreReady.ok,
    temp_workspace: tempWorkspaceReady.ok,
    filesystem_permissions: filesystemPermissions,
    event_delivery: eventDelivery.ok,
    persistent_state: persistentState.ok
  };
  const ready =
    checks.metadata_store &&
    checks.git &&
    checks.migrations &&
    checks.git_store &&
    checks.temp_workspace &&
    checks.filesystem_permissions &&
    checks.event_delivery &&
    checks.persistent_state;
  return {
    status: ready ? 'ready' : 'not_ready',
    checks,
    detail: ready
      ? null
      : firstDetail([
          gitReady.ok ? null : gitReady.error,
          readinessError(dataDirectoryReady),
          readinessError(metadataDirectoryReady),
          readinessError(metadataFileReady),
          readinessError(gitStoreReady),
          readinessError(tempWorkspaceReady),
          readinessError(eventDelivery),
          readinessError(persistentState)
        ]),
    git_version: gitReady.ok ? gitReady.version : 'unknown'
  };
}

function checkEventDelivery(db: DeepReadonly<MetadataDb>): { ok: true } | { ok: false; error: string } {
  for (const [vaultId, currentSeq] of Object.entries(db.event_seq_by_vault)) {
    const vaultEvents = db.events
      .filter((event) => event.vault_id === vaultId)
      .sort((left, right) => left.event_seq - right.event_seq);
    if (vaultEvents.some((event) => event.event_seq > currentSeq)) {
      return { ok: false, error: 'event log contains a cursor beyond the recorded vault cursor' };
    }
    for (let index = 1; index < vaultEvents.length; index += 1) {
      const previous = vaultEvents[index - 1];
      const current = vaultEvents[index];
      if (previous && current && current.event_seq <= previous.event_seq) {
        return { ok: false, error: 'event log cursors are not strictly increasing' };
      }
    }
  }
  return { ok: true };
}

type PersistentStateCheck = { ok: true } | { ok: false; error: string; vaultId?: string };

function metadataVaultIds(db: DeepReadonly<MetadataDb>): string[] {
  return [
    ...db.vaults.map((vault) => vault.vault_id),
    ...db.deletion_jobs.map((job) => job.vault_id),
    ...db.deletion_receipts.map((receipt) => receipt.vault_id)
  ];
}

async function checkPersistentState(db: DeepReadonly<MetadataDb>, store: MetadataStore, git: GitService): Promise<PersistentStateCheck> {
  if (db.schema_version !== 8) {
    return { ok: false, error: 'metadata schema version is unsupported' };
  }
  let repositoryIds: string[];
  try {
    repositoryIds = await git.listVaultRepositoryIds();
  } catch {
    return { ok: false, error: 'server Git store cannot be enumerated' };
  }
  const snapshotVaultIds = new Set(metadataVaultIds(db));
  const unknownRepositoryIds = repositoryIds.filter((vaultId) => !snapshotVaultIds.has(vaultId));
  if (unknownRepositoryIds.length > 0) {
    // OBTS-PER-READY-001: a creation releases its reservation only after its metadata commit, so a
    // repository created while this check ran is visible to metadata read after the enumeration.
    let currentVaultIds: Set<string>;
    try {
      currentVaultIds = new Set(await store.read(metadataVaultIds));
    } catch {
      return { ok: false, error: 'metadata is unavailable to reconcile the server Git store' };
    }
    if (unknownRepositoryIds.some((vaultId) => !currentVaultIds.has(vaultId))) {
      return { ok: false, error: 'server Git store contains a vault repository missing from metadata' };
    }
  }
  for (const vault of db.vaults) {
    if (hasDurableDeletionRecord(db, vault.vault_id)) continue;
    const result = await checkVaultPersistentState(db, vault.vault_id, git, true);
    if (!result.ok) {
      return result;
    }
  }
  return { ok: true };
}

const PERSISTENT_STATE_CONFIRM_ATTEMPTS = 10;

/**
 * Authoritative recheck of a vault failure before it is durably blocked. The recheck reads a versioned
 * snapshot and runs Git outside the metadata queue (it can be slow), then only enters the queue for a
 * cheap compare-and-block: if any metadata commit landed since the snapshot (for example a newly
 * prepared ref transition), the block is not applied and the check is repeated against fresh state.
 *
 * The repetition is bounded. When unrelated commits keep racing every attempt, the failure is not
 * silently dropped: the vault is blocked under the queue anyway (fail closed), after a synchronous,
 * Git-free revalidation against the facts the last failing check was computed from (the vault still
 * exists, is not being deleted, and its main/root commits are unchanged). Nothing in the queue awaits
 * Git or a vault lock, so the established lock order is kept.
 */
async function confirmPersistentStateFailure(
  store: MetadataStore,
  git: GitService,
  log: OperationalLog,
  source: ReadinessSource
): Promise<PersistentStateCheck> {
  const block = (mutableDb: MetadataDb, vaultId: string): 'blocked' => {
    const vault = mutableDb.vaults.find((candidate) => candidate.vault_id === vaultId);
    if (vault) {
      vault.status = 'blocked_integrity';
      vault.updated_at = nowIso();
    }
    return 'blocked' as const;
  };
  let result: PersistentStateCheck = { ok: false, error: 'persistent state could not be confirmed' };
  let facts: { currentMain: string; rootCommit: string | null | undefined } | null = null;
  for (let attempt = 0; attempt < PERSISTENT_STATE_CONFIRM_ATTEMPTS; attempt += 1) {
    const { db, version } = await store.snapshotVersioned();
    result = await checkPersistentState(db, store, git);
    if (result.ok || !result.vaultId) return result;
    const vaultId = result.vaultId;
    const checked = db.vaults.find((vault) => vault.vault_id === vaultId);
    facts = checked ? { currentMain: checked.current_main, rootCommit: checked.root_commit } : null;
    const outcome = await store.readOrMutate(
      (current): 'changed' | 'noop' | 'block' | 'blocked' => {
        if (store.commitVersion() !== version) return 'changed';
        return current.vaults.some((vault) => vault.vault_id === vaultId && vault.status !== 'blocked_integrity') ? 'block' : 'noop';
      },
      (selected) => selected === 'block',
      (mutableDb) => block(mutableDb, vaultId)
    );
    if (outcome === 'blocked') log.emit('warn', 'vault_integrity_blocked', { vault_id: vaultId, source });
    if (outcome !== 'changed') return result;
  }
  if (result.ok || !result.vaultId || facts === null) return result;
  const vaultId = result.vaultId;
  const expected = facts;
  log.emit('warn', 'vault_integrity_block_contended', { vault_id: vaultId, source });
  const outcome = await store.readOrMutate(
    (current): 'noop' | 'block' | 'blocked' => {
      const vault = current.vaults.find((candidate) => candidate.vault_id === vaultId);
      if (!vault || vault.status === 'blocked_integrity' || hasDurableDeletionRecord(current, vaultId)) return 'noop';
      return vault.current_main === expected.currentMain && vault.root_commit === expected.rootCommit ? 'block' : 'noop';
    },
    (selected) => selected === 'block',
    (mutableDb) => block(mutableDb, vaultId)
  );
  if (outcome === 'blocked') log.emit('warn', 'vault_integrity_blocked', { vault_id: vaultId, source });
  return result;
}

/** Cheap main-ref consistency check for a single vault; never runs fsck. */
async function checkVaultMainRef(db: DeepReadonly<MetadataDb>, vaultId: string, git: GitService): Promise<PersistentStateCheck> {
  const vault = db.vaults.find((candidate) => candidate.vault_id === vaultId);
  if (!vault) return { ok: false, error: 'vault metadata is missing' };
  if (hasDurableDeletionRecord(db, vaultId)) return { ok: true };
  const mainRef = await git.getRef(vaultId, 'refs/heads/main');
  if (mainRef === vault.current_main) return { ok: true };
  const allowed = await preparedRefTransitionAllows(db, vaultId, 'refs/heads/main', vault.current_main, mainRef, git);
  return allowed ? { ok: true } : { ok: false, error: 'vault main ref is inconsistent with metadata', vaultId };
}

async function checkVaultPersistentState(
  db: DeepReadonly<MetadataDb>,
  vaultId: string,
  git: GitService,
  allowPreparedTransitions = false
): Promise<PersistentStateCheck> {
  const vault = db.vaults.find((candidate) => candidate.vault_id === vaultId);
  if (!vault) {
    return { ok: false, error: 'vault metadata is missing' };
  }
  if (hasDurableDeletionRecord(db, vaultId)) {
    return { ok: true };
  }
  if (vault.status === 'blocked_integrity') {
    return { ok: false, error: 'vault persistent state is blocked by an integrity failure' };
  }
  const permissions = await git.checkRepositoryPermissions(vaultId);
  if (!permissions.ok) {
    return { ...permissions, vaultId };
  }
  const mainRef = await git.getRef(vaultId, 'refs/heads/main');
  const mainTransition = allowPreparedTransitions && mainRef !== vault.current_main && await preparedRefTransitionAllows(
    db,
    vaultId,
    'refs/heads/main',
    vault.current_main,
    mainRef,
    git
  );
  if (mainRef !== vault.current_main && !mainTransition) {
    return { ok: false, error: 'vault main ref is inconsistent with metadata', vaultId };
  }
  const effectiveMain = mainTransition && mainRef ? mainRef : vault.current_main;
  if (!(await git.commitExists(vaultId, effectiveMain))) {
    return { ok: false, error: 'vault main commit is missing from the Git store', vaultId };
  }
  if (!vault.root_commit || !(await git.commitExists(vaultId, vault.root_commit))) {
    return { ok: false, error: 'vault root commit is missing from the Git store', vaultId };
  }
  if (!(await git.isAncestor(vaultId, vault.root_commit, effectiveMain))) {
    return { ok: false, error: 'vault root commit is not an ancestor of current main', vaultId };
  }
  const integrity = await git.checkIntegrity(vaultId);
  if (!integrity.ok) {
    return { ...integrity, vaultId };
  }
  for (const device of db.devices.filter((candidate) => candidate.vault_id === vaultId)) {
    // A durable removal journal is the only authority that makes a missing device ref legitimate.
    const removing = db.device_removal_jobs.some((job) => job.device_id === device.device_id);
    const deviceRef = removing ? (device.device_ref_head ?? null) : await git.getRef(vaultId, device.device_ref);
    if (
      (device.device_ref_head ?? null) !== deviceRef &&
      !(
        allowPreparedTransitions &&
        await preparedRefTransitionAllows(db, vaultId, device.device_ref, device.device_ref_head ?? null, deviceRef, git)
      )
    ) {
      return { ok: false, error: 'device ref is inconsistent with metadata', vaultId };
    }
    if (device.last_applied_main !== null && !(await git.commitExists(vaultId, device.last_applied_main))) {
      return { ok: false, error: 'device applied main cursor is missing from the Git store', vaultId };
    }
  }
  for (const conflict of db.conflicts.filter((candidate) => candidate.vault_id === vaultId)) {
    for (const commit of [conflict.current_main, conflict.device_commit, conflict.base_commit]) {
      if (commit && !(await git.commitExists(vaultId, commit))) {
        return { ok: false, error: 'conflict commit is missing from the Git store', vaultId };
      }
    }
    if (conflict.status === 'open') {
      for (const [kind, commit] of conflictProtectedRefs(conflict)) {
        const ref = conflictRef(conflict.conflict_id, kind);
        const actualRef = await git.getRef(vaultId, ref);
        const preparedTransition = allowPreparedTransitions && actualRef !== commit && await preparedConflictRefTransitionAllows(
          db,
          vaultId,
          conflict.conflict_id,
          kind,
          commit,
          actualRef,
          git
        );
        if (actualRef !== commit && !preparedTransition) {
          return { ok: false, error: 'unresolved conflict protection ref is inconsistent with metadata', vaultId };
        }
      }
    }
  }
  for (const index of db.derived_history_by_vault[vaultId] ?? []) {
    if (index.current_main !== vault.current_main) {
      continue;
    }
    for (const version of index.versions) {
      if (!(await git.commitExists(vaultId, version.commit))) {
        return { ok: false, error: 'derived note history points at a missing Git commit', vaultId };
      }
    }
  }
  return { ok: true };
}

async function preparedRefTransitionAllows(
  db: DeepReadonly<MetadataDb>,
  vaultId: string,
  ref: string,
  metadataValue: string | null,
  actualValue: string | null,
  git: GitService
): Promise<boolean> {
  if (actualValue === null) return false;
  for (const operation of db.sync_operations) {
    if (operation.vault_id !== vaultId || operation.status !== 'prepared') continue;
    const updatedAt = Date.parse(operation.updated_at);
    const transitionAge = Date.now() - updatedAt;
    if (!Number.isFinite(updatedAt) || transitionAge < 0 || transitionAge > LIVE_REF_TRANSITION_GRACE_MS) continue;
    const target = new Map(recoverableTargetRefs(operation)).get(ref);
    const expected = operation.expected_refs[ref] ?? null;
    if (metadataValue !== expected || actualValue !== target) continue;
    return await git.commitExists(vaultId, actualValue);
  }
  return false;
}

async function preparedConflictRefTransitionAllows(
  db: DeepReadonly<MetadataDb>,
  vaultId: string,
  conflictId: string,
  kind: string,
  metadataValue: string,
  actualValue: string | null,
  git: GitService
): Promise<boolean> {
  if (kind !== 'current' || actualValue === null) return false;
  const ref = conflictRef(conflictId, 'current');
  for (const operation of db.sync_operations) {
    if (
      operation.vault_id !== vaultId ||
      operation.operation_type !== 'conflict_refresh' ||
      operation.status !== 'prepared' ||
      stringValue(operation.prepared_manifest?.conflict_id) !== conflictId ||
      Object.keys(operation.expected_refs).length !== 1
    ) continue;
    const updatedAt = Date.parse(operation.updated_at);
    const transitionAge = Date.now() - updatedAt;
    if (!Number.isFinite(updatedAt) || transitionAge < 0 || transitionAge > LIVE_REF_TRANSITION_GRACE_MS) continue;
    const targets = recoverableTargetRefs(operation);
    if (
      targets.length !== 1 ||
      targets[0]?.[0] !== ref ||
      operation.expected_refs[ref] !== metadataValue ||
      targets[0]?.[1] !== actualValue
    ) continue;
    return await git.commitExists(vaultId, actualValue);
  }
  return false;
}

export async function repairVaultIntegrity(store: MetadataStore, git: GitService, vaultId: string): Promise<void> {
  await store.mutate(async (mutableDb) => {
    const mutableVault = mutableDb.vaults.find((candidate) => candidate.vault_id === vaultId);
    if (!mutableVault) {
      throw new Error('Vault metadata is missing.');
    }
    if (hasDurableDeletionRecord(mutableDb, vaultId)) {
      throw new Error('Vault deletion lifecycle is active.');
    }
    if (mutableVault.status !== 'blocked_integrity') {
      throw new Error('Vault is not blocked by an integrity failure.');
    }

    const candidateDb = structuredClone(mutableDb);
    const candidateVault = candidateDb.vaults.find((candidate) => candidate.vault_id === vaultId);
    if (!candidateVault) {
      throw new Error('Vault metadata is missing.');
    }
    candidateVault.status = 'active';
    const validation = await checkVaultPersistentState(candidateDb, vaultId, git);
    if (!validation.ok) {
      throw new Error(`Vault integrity remains inconsistent: ${validation.error}`);
    }

    mutableVault.status = 'active';
    mutableVault.updated_at = nowIso();
    mutableDb.audit_log.push({
      audit_id: newId('aud'),
      actor_user_id: null,
      actor_device_id: null,
      vault_id: vaultId,
      action: 'operator_integrity_repaired',
      resource_class: 'vault',
      resource_id: vaultId,
      created_at: nowIso()
    });
  });
}

async function markInconsistentVaults(store: MetadataStore, git: GitService, log: OperationalLog): Promise<void> {
  if (!(await git.checkReady()).ok) {
    return;
  }
  const db = await store.snapshot();
  for (const vault of db.vaults.filter((candidate) => candidate.status === 'active' && !hasDurableDeletionRecord(db, candidate.vault_id))) {
    const result = await checkVaultPersistentState(db, vault.vault_id, git);
    if (!result.ok) {
      await blockVaultForIntegrity(store, vault.vault_id, log, 'startup');
    }
  }
}

async function blockVaultForIntegrity(store: MetadataStore, vaultId: string, log: OperationalLog, source: 'startup' | 'request'): Promise<void> {
  const blocked = await store.mutate((db) => {
    const vault = db.vaults.find((candidate) => candidate.vault_id === vaultId);
    if (vault && vault.status !== 'blocked_integrity') {
      vault.status = 'blocked_integrity';
      vault.updated_at = nowIso();
      return true;
    }
    return false;
  });
  if (blocked) log.emit('warn', 'vault_integrity_blocked', { vault_id: vaultId, source });
}

function conflictRef(conflictId: string, kind: string): string {
  return `refs/obts/conflicts/${conflictId}/${kind}`;
}

function conflictProtectedRefs(conflict: DeepReadonly<ConflictRecord>): Array<[string, string]> {
  return [
    ['base', conflict.base_commit],
    ['current', conflict.current_main],
    ['device', conflict.device_commit]
  ];
}

async function ensureProtectedConflictRefs(store: MetadataStore, git: GitService, onlyVaultId?: string, log: OperationalLog = silentOperationalLog): Promise<void> {
  const db = await store.snapshot();
  for (const conflict of db.conflicts.filter(
    (candidate) => candidate.status === 'open' && (onlyVaultId === undefined || candidate.vault_id === onlyVaultId) &&
      !hasDurableDeletionRecord(db, candidate.vault_id)
  )) {
    try {
      for (const [kind, commit] of conflictProtectedRefs(conflict)) {
        if (!(await git.commitExists(conflict.vault_id, commit))) {
          throw new GitCommandError('Conflict protection target is missing.', '');
        }
        await git.ensureRef(conflict.vault_id, conflictRef(conflict.conflict_id, kind), commit);
      }
    } catch {
      const blocked = await store.mutate((mutableDb) => {
        const vault = mutableDb.vaults.find((candidate) => candidate.vault_id === conflict.vault_id);
        if (vault) {
          const changed = vault.status !== 'blocked_integrity';
          vault.status = 'blocked_integrity';
          vault.updated_at = nowIso();
          return changed;
        }
        return false;
      });
      if (blocked) log.emit('warn', 'vault_integrity_blocked', { vault_id: conflict.vault_id, source: onlyVaultId === undefined ? 'startup' : 'request' });
    }
  }
}

async function populateVaultRootCommits(store: MetadataStore, git: GitService): Promise<void> {
  const db = await store.snapshot();
  const roots = new Map<string, string>();
  for (const vault of db.vaults) {
    if (hasDurableDeletionRecord(db, vault.vault_id)) continue;
    if (vault.root_commit === null) {
      roots.set(vault.vault_id, await git.rootCommit(vault.vault_id, vault.current_main));
    }
  }
  if (roots.size === 0) {
    return;
  }
  await store.mutate((mutableDb) => {
    for (const vault of mutableDb.vaults) {
      const root = roots.get(vault.vault_id);
      if (root) {
        vault.root_commit = root;
      }
    }
  });
}

async function reconcileStartupOperations(store: MetadataStore, git: GitService, log: OperationalLog): Promise<void> {
  const db = await store.snapshot();
  for (const operation of db.sync_operations) {
    if (hasDurableDeletionRecord(db, operation.vault_id)) continue;
    if (operation.status === 'started') {
      await abortStartupOperation(store, operation.operation_id, 'startup_unprepared_operation');
    }
  }

  const latest = await store.snapshot();
  for (const operation of latest.sync_operations.filter(
    (candidate) => candidate.status === 'prepared' && !hasDurableDeletionRecord(latest, candidate.vault_id)
  )) {
    const targetRefs = recoverableTargetRefs(operation);
    if (targetRefs.length === 0) {
      if (await expectedRefsStillCurrent(git, operation)) {
        await abortStartupOperation(store, operation.operation_id, 'startup_prepared_ref_not_moved');
      } else {
        await blockVaultIntegrity(store, operation, 'prepared operation does not contain a recoverable target ref', log);
      }
      continue;
    }

    const actualRefs = new Map<string, string | null>();
    for (const [ref] of targetRefs) {
      actualRefs.set(ref, await git.getRef(operation.vault_id, ref));
    }

    const allTargetsAlreadyMoved = targetRefs.every(([ref, target]) => actualRefs.get(ref) === target);
    if (allTargetsAlreadyMoved) {
      await rollForwardPreparedOperation(store, git, operation.operation_id, log);
      continue;
    }

    const allTargetsStillExpected = targetRefs.every(([ref]) => {
      const expected = operation.expected_refs[ref] ?? null;
      return actualRefs.get(ref) === expected;
    });
    if (allTargetsStillExpected) {
      await abortStartupOperation(store, operation.operation_id, 'startup_prepared_ref_not_moved');
      continue;
    }

    await blockVaultIntegrity(store, operation, 'prepared operation target refs cannot be reconciled', log);
  }
}

function recoverableTargetRefs(operation: SyncOperationRow): Array<[string, string]> {
  const refs = new Map<string, string>();
  addTargetRefs(refs, operation.target_refs);

  const manifestTargetRefs =
    operation.prepared_manifest && typeof operation.prepared_manifest.target_refs === 'object'
      ? operation.prepared_manifest.target_refs
      : null;
  if (manifestTargetRefs !== null) {
    addTargetRefs(refs, manifestTargetRefs as Record<string, unknown>);
  }

  if (
    (operation.operation_type === 'server_merge' ||
      operation.operation_type === 'conflict_resolve' ||
      operation.operation_type === 'note_restore' ||
      operation.operation_type === 'commit_revert') &&
    typeof operation.target_commit === 'string' &&
    /^[0-9a-f]{40}$/u.test(operation.target_commit) &&
    !refs.has('refs/heads/main')
  ) {
    refs.set('refs/heads/main', operation.target_commit);
  }

  return [...refs.entries()];
}

function addTargetRefs(refs: Map<string, string>, targetRefs: Record<string, unknown>): void {
  for (const [ref, target] of Object.entries(targetRefs)) {
    if (typeof target === 'string' && /^[0-9a-f]{40}$/u.test(target)) {
      refs.set(ref, target);
    }
  }
}

async function expectedRefsStillCurrent(git: GitService, operation: SyncOperationRow): Promise<boolean> {
  const expectedRefs = Object.entries(operation.expected_refs);
  if (expectedRefs.length === 0) {
    return true;
  }
  for (const [ref, expected] of expectedRefs) {
    if ((await git.getRef(operation.vault_id, ref)) !== expected) {
      return false;
    }
  }
  return true;
}

async function abortStartupOperation(store: MetadataStore, operationId: string, reason: string): Promise<void> {
  await store.mutate((db) => {
    const operation = db.sync_operations.find((candidate) => candidate.operation_id === operationId);
    if (!operation || operation.status === 'committed') {
      return;
    }
    operation.status = 'aborted';
    operation.result = { reason };
    operation.updated_at = nowIso();
  });
}

async function blockVaultIntegrity(store: MetadataStore, operation: SyncOperationRow, reason: string, log: OperationalLog): Promise<void> {
  const blocked = await store.mutate((db) => {
    const latestOperation = db.sync_operations.find((candidate) => candidate.operation_id === operation.operation_id);
    if (latestOperation && latestOperation.status !== 'committed') {
      latestOperation.result = { reason };
      latestOperation.updated_at = nowIso();
    }
    const vault = db.vaults.find((candidate) => candidate.vault_id === operation.vault_id);
    if (vault) {
      const changed = vault.status !== 'blocked_integrity';
      vault.status = 'blocked_integrity';
      vault.updated_at = nowIso();
      return changed;
    }
    return false;
  });
  if (blocked) log.emit('warn', 'vault_integrity_blocked', { vault_id: operation.vault_id, source: 'startup' });
}

async function rollForwardPreparedOperation(store: MetadataStore, git: GitService, operationId: string, log: OperationalLog): Promise<void> {
  const snapshot = await store.snapshot();
  const pending = snapshot.sync_operations.find((candidate) => candidate.operation_id === operationId);
  if (pending?.operation_type === 'server_merge' &&
      Object.prototype.hasOwnProperty.call(pending.prepared_manifest ?? {}, 'metadata_conflict_rules')) {
    const manifest = pending.prepared_manifest ?? {};
    try {
      const rules = validateMetadataConflictRules(manifest.metadata_conflict_rules);
      const validatorResults = manifest.validator_results;
      if (manifest.metadata_conflict_rules_sha256 !== sha256Hex(JSON.stringify(rules)) ||
          !validatorResults || typeof validatorResults !== 'object' || Array.isArray(validatorResults)) {
        throw new Error('prepared merge evidence is incomplete');
      }
    } catch {
      await blockVaultIntegrity(store, pending, 'prepared merge evidence cannot be verified', log);
      return;
    }
  }
  if (pending?.operation_type === 'name_repair') {
    const manifest = pending.prepared_manifest ?? {};
    const targetMain = stringValue(manifest.target_main);
    const previousMain = stringValue(manifest.previous_main);
    try {
      if (!targetMain || !previousMain || typeof manifest.target_tree !== 'string' ||
          await git.treeHash(pending.vault_id, targetMain) !== manifest.target_tree ||
          await git.validateTreeRootIgnorePolicy(pending.vault_id, targetMain) !==
            (await git.readRootIgnoreBlob(pending.vault_id, previousMain)).oid) {
        throw new Error('prepared name repair target does not match its decision');
      }
    } catch {
      await blockVaultIntegrity(store, pending, 'prepared name repair cannot be verified', log);
      return;
    }
  }
  if (pending?.operation_type === 'commit_revert') {
    const manifest = pending.prepared_manifest ?? {};
    const targetMain = stringValue(manifest.target_main);
    const previousMain = stringValue(manifest.previous_main);
    const revertedSha = stringValue(manifest.revert_of);
    try {
      if (!targetMain || !previousMain || !revertedSha || typeof manifest.target_tree !== 'string' ||
          await git.treeHash(pending.vault_id, targetMain) !== manifest.target_tree ||
          !(await git.commitExists(pending.vault_id, revertedSha)) ||
          !(await git.isAncestor(pending.vault_id, revertedSha, targetMain))) {
        throw new Error('prepared revert target does not match its decision');
      }
    } catch {
      await blockVaultIntegrity(store, pending, 'prepared revert cannot be verified', log);
      return;
    }
  }
  if (pending?.operation_type === 'vault_settings') {
    const manifest = pending.prepared_manifest ?? {};
    const expectedOid = manifest.target_root_ignore_oid;
    const targetMain = stringValue(manifest.target_main);
    try {
      if (!targetMain || typeof expectedOid !== 'string' && expectedOid !== null ||
          await git.validateTreeRootIgnorePolicy(pending.vault_id, targetMain) !== expectedOid) {
        throw new Error('prepared settings root policy does not match target main');
      }
    } catch {
      await blockVaultIntegrity(store, pending, 'prepared vault settings root policy cannot be verified', log);
      return;
    }
  }
  let blockedVaultId: string | null = null;
  let recoveredPush: OperationalFields | null = null;
  let resolvedConflict: OperationalFields | null = null;
  const started = Date.now();
  await store.mutate((db) => {
    const operation = db.sync_operations.find((candidate) => candidate.operation_id === operationId);
    if (!operation || operation.status !== 'prepared') {
      return;
    }
    if (operation.operation_type === 'name_repair') {
      if (commitPreparedNameRepair(store, db, operationId)) {
        operation.result = { ...(operation.result ?? {}), reconciled_after_startup: true };
        return;
      }
      operation.result = { reason: 'name_repair_reconciliation_failed' };
      operation.updated_at = nowIso();
      const vault = db.vaults.find((candidate) => candidate.vault_id === operation.vault_id);
      if (vault) {
        if (vault.status !== 'blocked_integrity') blockedVaultId = vault.vault_id;
        vault.status = 'blocked_integrity';
        vault.updated_at = nowIso();
      }
      return;
    }
    if (operation.operation_type === 'commit_revert') {
      if (commitPreparedRevert(store, db, operationId)) {
        operation.result = { ...(operation.result ?? {}), reconciled_after_startup: true };
        return;
      }
      operation.result = { reason: 'commit_revert_reconciliation_failed' };
      operation.updated_at = nowIso();
      const vault = db.vaults.find((candidate) => candidate.vault_id === operation.vault_id);
      if (vault) {
        if (vault.status !== 'blocked_integrity') blockedVaultId = vault.vault_id;
        vault.status = 'blocked_integrity';
        vault.updated_at = nowIso();
      }
      return;
    }
    if (operation.operation_type === 'vault_settings') {
      const manifest = operation.prepared_manifest ?? {};
      const previousMain = stringValue(manifest.previous_main);
      const targetMain = stringValue(manifest.target_main);
      const actorUserId = stringValue(manifest.actor_user_id);
      const removedDirectories = stringArrayValue(manifest.removed_directories);
      const vault = db.vaults.find((candidate) => candidate.vault_id === operation.vault_id);
      let rules;
      try {
        rules = validateMetadataConflictRules(manifest.metadata_conflict_rules);
      } catch {
        rules = null;
      }
      if (!vault || !previousMain || !targetMain || !actorUserId || !removedDirectories || !rules ||
          vault.current_main !== previousMain || operation.expected_refs['refs/heads/main'] !== previousMain ||
          operation.target_refs['refs/heads/main'] !== targetMain || operation.target_commit !== targetMain) {
        operation.result = { reason: 'vault_settings_reconciliation_failed' };
        operation.updated_at = nowIso();
        if (vault) {
          if (vault.status !== 'blocked_integrity') blockedVaultId = vault.vault_id;
          vault.status = 'blocked_integrity';
          vault.updated_at = nowIso();
        }
        return;
      }
      const intents = removedDirectories.map((path) => ({ op: 'delete' as const, path }));
      vault.current_main = targetMain;
      vault.metadata_conflict_rules = rules;
      vault.updated_at = nowIso();
      const event = store.appendEvent(db, {
        event_type: 'main_advanced', vault_id: operation.vault_id, resource_ids: {},
        commit_cursors: { previous_main: previousMain, main: targetMain },
        payload: { settings_updated: true, root_ignore_oid: manifest.target_root_ignore_oid ?? null, directory_intents: intents }
      });
      const directoryState = db.directory_state_by_vault[operation.vault_id] ?? {
        explicit_dirs: [], updated_at: nowIso(), last_event_seq: 0
      };
      const removed = new Set(removedDirectories);
      directoryState.explicit_dirs = directoryState.explicit_dirs.filter((path) => !removed.has(path));
      directoryState.last_event_seq = event.event_seq;
      directoryState.updated_at = nowIso();
      db.directory_state_by_vault[operation.vault_id] = directoryState;
      db.audit_log.push({
        audit_id: newId('aud'), actor_user_id: actorUserId, actor_device_id: null, vault_id: operation.vault_id,
        action: 'vault_sync_settings_updated', resource_class: 'vault', resource_id: operation.vault_id, created_at: nowIso()
      });
      operation.status = 'committed';
      operation.result = { target_main: targetMain, event_seq: event.event_seq, reconciled_after_startup: true };
      operation.updated_at = nowIso();
      return;
    }
    if (operation.operation_type === 'conflict_refresh') {
      const manifest = operation.prepared_manifest ?? {};
      const conflictId = stringValue(manifest.conflict_id);
      const previousMain = stringValue(manifest.previous_main);
      const refreshedMain = stringValue(manifest.refreshed_main);
      const actorUserId = stringValue(manifest.actor_user_id);
      const affectedPaths = stringArrayValue(manifest.affected_paths);
      const rawDirectoryContext = manifest.refreshed_directory_context;
      const refreshedDirectoryContext = rawDirectoryContext === null
        ? null
        : rawDirectoryContext && typeof rawDirectoryContext === 'object' && !Array.isArray(rawDirectoryContext)
          ? rawDirectoryContext as DirectoryConflictContext
          : undefined;
      const protectedCurrentRef = conflictId ? conflictRef(conflictId, 'current') : null;
      const targetMain = protectedCurrentRef ? operation.target_refs[protectedCurrentRef] : null;
      const recoverableRefs = recoverableTargetRefs(operation);
      const conflict = conflictId
        ? db.conflicts.find(
            (candidate) => candidate.vault_id === operation.vault_id && candidate.conflict_id === conflictId
          )
        : undefined;
      const vault = db.vaults.find((candidate) => candidate.vault_id === operation.vault_id);
      if (
        !vault ||
        conflictId === null ||
        protectedCurrentRef === null ||
        !conflict ||
        conflict.status !== 'open' ||
        previousMain === null ||
        refreshedMain === null ||
        actorUserId === null ||
        affectedPaths === null ||
        refreshedDirectoryContext === undefined ||
        targetMain !== refreshedMain ||
        operation.target_commit !== refreshedMain ||
        operation.device_id !== conflict.device_id ||
        Object.keys(operation.expected_refs).length !== 1 ||
        operation.expected_refs[protectedCurrentRef] !== previousMain ||
        recoverableRefs.length !== 1 ||
        recoverableRefs[0]?.[0] !== protectedCurrentRef ||
        recoverableRefs[0]?.[1] !== refreshedMain ||
        conflict.current_main !== previousMain ||
        conflict.expected_main !== previousMain
      ) {
        operation.result = { reason: 'conflict_refresh_reconciliation_failed' };
        operation.updated_at = nowIso();
        if (vault) {
          if (vault.status !== 'blocked_integrity') blockedVaultId = vault.vault_id;
          vault.status = 'blocked_integrity';
          vault.updated_at = nowIso();
        }
        return;
      }

      const refreshedAt = nowIso();
      conflict.current_main = refreshedMain;
      conflict.expected_main = refreshedMain;
      conflict.affected_paths = affectedPaths;
      conflict.affected_path_count = affectedPaths.length;
      if (refreshedDirectoryContext) conflict.directory_context = refreshedDirectoryContext;
      conflict.validator_results = {
        ...conflict.validator_results,
        review_refreshed_from: previousMain,
        review_refreshed_at: refreshedAt,
        affected_paths: affectedPaths,
        affected_path_count: affectedPaths.length
      };
      conflict.validator_summary = {
        ...conflict.validator_summary,
        stale: false,
        refreshed_from: previousMain,
        path_count: affectedPaths.length
      };
      operation.status = 'committed';
      operation.result = {
        decision: 'refreshed',
        conflict_id: conflictId,
        previous_main: previousMain,
        refreshed_main: refreshedMain,
        reconciled_after_startup: true
      };
      operation.updated_at = refreshedAt;
      store.appendEvent(db, {
        event_type: 'conflict_review_refreshed',
        vault_id: operation.vault_id,
        resource_ids: {
          conflict_id: conflictId,
          device_id: conflict.device_id
        },
        commit_cursors: {
          previous_main: previousMain,
          main: refreshedMain,
          device_commit: conflict.device_commit
        },
        payload: {
          conflict_id: conflictId,
          reconciled_after_startup: true
        }
      });
      db.audit_log.push({
        audit_id: newId('aud'),
        actor_user_id: actorUserId,
        actor_device_id: null,
        vault_id: operation.vault_id,
        action: 'conflict_review_refreshed',
        resource_class: 'conflict',
        resource_id: conflictId,
        created_at: refreshedAt
      });
      return;
    }

    if (operation.operation_type === 'device_push') {
      const deviceRefEntry = Object.entries(operation.target_refs).find(([ref, target]) => {
        return ref.startsWith('refs/obts/devices/') && typeof target === 'string';
      });
      const device = operation.device_id
        ? db.devices.find((candidate) => candidate.device_id === operation.device_id)
        : undefined;
      if (!deviceRefEntry || !device || typeof deviceRefEntry[1] !== 'string') {
        operation.result = { reason: 'device_push_reconciliation_failed' };
        operation.updated_at = nowIso();
        const vault = db.vaults.find((candidate) => candidate.vault_id === operation.vault_id);
        if (vault) {
          if (vault.status !== 'blocked_integrity') blockedVaultId = vault.vault_id;
          vault.status = 'blocked_integrity';
          vault.updated_at = nowIso();
        }
        return;
      }
      const targetCommit = deviceRefEntry[1];
      device.device_ref_head = targetCommit;
      device.status = 'ahead';
      device.last_seen_at = nowIso();
      operation.status = 'committed';
      operation.result = { device_ref: targetCommit, reconciled_after_startup: true };
      operation.updated_at = nowIso();
      const vault = db.vaults.find((candidate) => candidate.vault_id === operation.vault_id);
      store.appendEvent(db, {
        event_type: 'device_ref_updated',
        vault_id: operation.vault_id,
        resource_ids: { device_id: device.device_id },
        commit_cursors: {
          device_ref: targetCommit,
          main: vault?.current_main ?? null
        },
        payload: {
          device_id: device.device_id,
          reconciled_after_startup: true
        }
      });
      return;
    }

    if (
      operation.operation_type === 'server_merge' ||
      operation.operation_type === 'conflict_resolve' ||
      operation.operation_type === 'note_restore'
    ) {
      const targetMain = operation.target_refs['refs/heads/main'];
      const previousMain = operation.expected_refs['refs/heads/main'] ?? null;
      const vault = db.vaults.find((candidate) => candidate.vault_id === operation.vault_id);
      if (!vault || typeof targetMain !== 'string') {
        operation.result = { reason: 'server_merge_reconciliation_failed' };
        operation.updated_at = nowIso();
        if (vault) {
          if (vault.status !== 'blocked_integrity') blockedVaultId = vault.vault_id;
          vault.status = 'blocked_integrity';
          vault.updated_at = nowIso();
        }
        return;
      }
      const device = operation.device_id
        ? db.devices.find((candidate) => candidate.device_id === operation.device_id)
        : undefined;
      const manifest = operation.prepared_manifest ?? {};
      const conflictId = stringValue(manifest.conflict_id);
      const actorUserId = stringValue(manifest.actor_user_id);
      const resolutionKind = isConflictResolutionKind(manifest.resolution_kind) ? manifest.resolution_kind : undefined;
      const resolutionConflict = operation.operation_type === 'conflict_resolve' && conflictId
        ? db.conflicts.find(
            (candidate) => candidate.vault_id === operation.vault_id && candidate.conflict_id === conflictId
          )
        : undefined;
      if (
        operation.operation_type === 'conflict_resolve' &&
        (!conflictId || !actorUserId || !resolutionKind || !resolutionConflict || !device)
      ) {
        operation.result = { reason: 'conflict_resolution_reconciliation_failed' };
        operation.updated_at = nowIso();
        if (vault.status !== 'blocked_integrity') blockedVaultId = vault.vault_id;
        vault.status = 'blocked_integrity';
        vault.updated_at = nowIso();
        return;
      }
      const recoveredAt = nowIso();
      vault.current_main = targetMain;
      vault.updated_at = recoveredAt;
      if (device && device.status !== 'revoked') {
        device.status = 'synced';
        if (operation.operation_type === 'conflict_resolve') {
          device.last_successful_sync_at = recoveredAt;
        }
      }
      if (resolutionConflict && actorUserId && resolutionKind) {
        resolutionConflict.status = 'resolved';
        resolutionConflict.resolved_at = recoveredAt;
        resolutionConflict.resolved_by_user_id = actorUserId;
        resolutionConflict.resolution_kind = resolutionKind;
        resolutionConflict.resolution_commit = targetMain;
        const requestHash = stringValue(manifest.resolution_request_hash);
        if (requestHash !== null) {
          resolutionConflict.resolution_request_hash = requestHash;
        }
      }
      operation.status = 'committed';
      operation.target_commit = targetMain;
      operation.result = {
        decision:
          operation.operation_type === 'conflict_resolve'
            ? 'resolved'
            : operation.operation_type === 'note_restore'
              ? 'note_restored'
              : 'merged',
        ...(operation.operation_type === 'conflict_resolve'
          ? { conflict_id: conflictId, resolution_kind: resolutionKind, resolution_commit: targetMain }
          : operation.operation_type === 'note_restore'
            ? {
                restore_commit: targetMain,
                source_commit: stringValue(manifest.source_commit),
                path_id: typeof manifest.path === 'string' ? redactedPathId(manifest.path) : null
              }
            : { merge_commit: targetMain }),
        ...(operation.operation_type === 'server_merge'
          ? {
              validator_results: manifest.validator_results ?? null,
              metadata_conflict_rules: manifest.metadata_conflict_rules ?? null,
              metadata_conflict_rules_sha256: manifest.metadata_conflict_rules_sha256 ?? null
            }
          : {}),
        reconciled_after_startup: true
      };
      operation.updated_at = nowIso();
      const recoveredEvent = store.appendEvent(db, {
        event_type: 'main_advanced',
        vault_id: operation.vault_id,
        resource_ids: {
          ...(device ? { device_id: device.device_id } : {}),
          ...(conflictId ? { conflict_id: conflictId } : {})
        },
        commit_cursors: {
          previous_main: previousMain,
          main: targetMain,
          device_commit: stringValue(manifest.device_commit)
        },
        payload: {
          decision:
            operation.operation_type === 'conflict_resolve'
              ? 'resolved'
              : operation.operation_type === 'note_restore'
                ? 'note_restored'
                : 'merged',
          merge_sequence: manifest.merge_sequence ?? null,
          merge_policy_version: manifest.merge_policy_version ?? null,
          ...(operation.operation_type === 'server_merge'
            ? {
                validator_results: manifest.validator_results ?? null,
                metadata_conflict_rules: manifest.metadata_conflict_rules ?? null,
                metadata_conflict_rules_sha256: manifest.metadata_conflict_rules_sha256 ?? null
              }
            : {}),
          ...(operation.operation_type === 'conflict_resolve'
            ? { conflict_id: conflictId, resolution_kind: resolutionKind }
            : {}),
          reconciled_after_startup: true,
          ...recoveredDirectoryEventPayload(operation)
        }
      });
      commitRecoveredDirectoryState(db, operation, recoveredEvent.event_seq);
      if (operation.operation_type === 'server_merge' && device) {
        recoveredPush = { vault_id: operation.vault_id, device_id: device.device_id, push_status: 'merged', event_seq: recoveredEvent.event_seq };
      }
      if (operation.operation_type === 'conflict_resolve' && conflictId && resolutionKind) {
        resolvedConflict = { vault_id: operation.vault_id, conflict_id: conflictId, resolution: resolutionKind, ...(actorUserId ? { user_id: actorUserId } : {}) };
        const conflict = db.conflicts.find(
          (candidate) => candidate.vault_id === operation.vault_id && candidate.conflict_id === conflictId
        );
        store.appendEvent(db, {
          event_type: 'conflict_resolved',
          vault_id: operation.vault_id,
          resource_ids: {
            conflict_id: conflictId,
            ...(device ? { device_id: device.device_id } : {})
          },
          commit_cursors: {
            main: targetMain,
            previous_main: previousMain,
            device_commit: stringValue(manifest.device_commit)
          },
          payload: {
            resolution_kind: resolutionKind,
            ...(conflict?.directory_context
              ? { directory_proposal_id: conflict.directory_context.proposal.proposal_id }
              : {}),
            reconciled_after_startup: true
          }
        });
        db.audit_log.push({
          audit_id: newId('aud'),
          actor_user_id: actorUserId,
          actor_device_id: null,
          vault_id: operation.vault_id,
          action: 'conflict_resolved',
          resource_class: 'conflict',
          resource_id: conflictId,
          created_at: recoveredAt
        });
      }
      if (operation.operation_type === 'note_restore') {
        store.appendEvent(db, {
          event_type: 'note_restored',
          vault_id: operation.vault_id,
          resource_ids: { vault_id: operation.vault_id },
          commit_cursors: {
            previous_main: previousMain,
            main: targetMain,
            source_commit: stringValue(manifest.source_commit)
          },
          payload: {
            path_id: typeof manifest.path === 'string' ? redactedPathId(manifest.path) : null,
            reconciled_after_startup: true
          }
        });
        const actorUserId = stringValue(manifest.actor_user_id);
        db.audit_log.push({
          audit_id: newId('aud'),
          actor_user_id: actorUserId,
          actor_device_id: null,
          vault_id: operation.vault_id,
          action: 'note_restored',
          resource_class: 'note',
          resource_id: null,
          created_at: nowIso()
        });
      }
      return;
    }

    operation.status = 'aborted';
    operation.result = { reason: 'startup_prepared_operation_without_ref_mutation' };
    operation.updated_at = nowIso();
  });
  if (recoveredPush) log.emit('info', 'push_integrated', { ...recoveredPush as OperationalFields, duration_ms: Date.now() - started });
  if (resolvedConflict) log.emit('info', 'conflict_resolved', resolvedConflict);
  if (blockedVaultId) log.emit('warn', 'vault_integrity_blocked', { vault_id: blockedVaultId, source: 'startup' });
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function stringArrayValue(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string') ? value : null;
}

function firstDetail(details: Array<string | null | undefined>): string {
  return details.find((detail): detail is string => typeof detail === 'string' && detail.length > 0) ?? 'readiness failed';
}

function readinessError(result: { ok: true } | { ok: false; error: string }): string | null {
  return result.ok ? null : result.error;
}

function deviceStatusLabel(status: string): string {
  if (status === 'synced') {
    return 'Synced';
  }
  if (status === 'review_needed') {
    return 'Conflict resolution needed';
  }
  if (status === 'blocked_recovery') {
    return 'Needs recovery';
  }
  if (status === 'paired') {
    return 'Checking';
  }
  if (status === 'revoked') {
    return 'Blocked';
  }
  return 'Ahead';
}

function dashboardDeviceStatusLabel(
  status: string,
  state: {
    behindMain: boolean;
    offline: boolean;
    localStatusFresh: boolean;
    pendingLocal: boolean;
    convergenceProven: boolean;
    localStatusLabel?: string | null;
    localErrorCode?: string | null;
  }
): string {
  if (status === 'review_needed') return 'Conflict resolution needed';
  if (isLocalStatusOverride(state.localStatusLabel ?? null, state.localErrorCode ?? null)) {
    return normalizedLocalDashboardLabel(state.localStatusLabel ?? null, state.localErrorCode ?? null);
  }
  if (status === 'synced' && state.offline) {
    return 'Offline';
  }
  if (status === 'synced' && state.behindMain) {
    return 'Behind';
  }
  if (status === 'synced' && state.pendingLocal) {
    return 'Ahead';
  }
  if (status === 'synced' && !state.convergenceProven) {
    return 'Status unknown';
  }
  return deviceStatusLabel(status);
}

function normalizedLocalDashboardLabel(label: string | null, code: string | null): string {
  if (code === 'conflict_review_required' || label === 'Conflict resolution needed') return 'Out of sync';
  if (code === 'object_too_large_for_chunk') return label === 'Out of sync — file exceeds upload limit' ? label : 'Out of sync — upload limit exceeded';
  if (code === 'blocked_integrity') return 'Server repair required';
  if (code === 'initial_import_confirmation_required') return 'Blocked';
  if (code === 'unportable_target_paths') return 'Out of sync — file names need repair';
  if (code && ['unsafe_local_state', 'apply_journal_recovery_required', 'apply_recovery_required', 'recovery_bundle_failed', 'recovery_bundle_verification_failed', 'recovery_bundle_durability_unavailable', 'directory_baseline_recovery_journal_invalid', 'directory_baseline_recovery_unsafe', 'directory_recovery_journal_invalid', 'directory_recovery_journal_mismatch', 'directory_recovery_decision_required', 'directory_recovery_changed', 'local_ref_recovery_required', 'replace_local_with_server_required', 'server_recovery_required', 'stale_device_ref', 'same_device_non_fast_forward', 'local_state_incomplete'].includes(code)) {
    return 'Out of sync — local recovery required';
  }
  if (code === 'local_snapshot_changed') return 'Checking';
  if (code === 'stale_directory_proposal_base') return 'Repairing baseline';
  if (code && ['git_error', 'server_git_error', 'server_processing_error'].includes(code)) return 'Server retrying';
  if (code) return 'Out of sync';
  if (label === 'Review needed' || label === 'Unsafe local state' || label === 'Needs recovery') return 'Out of sync';
  if (label && ['Out of sync', 'Out of sync — file exceeds upload limit', 'Out of sync — upload limit exceeded', 'Out of sync — local recovery required', 'Out of sync — file names need repair', 'Blocked', 'Offline', 'Ahead', 'Behind', 'Server repair required', 'Paused'].includes(label)) return label;
  if (label && NORMALIZED_ACTIVE_STATUS.test(label)) return label;
  const progressBase = localStatusBaseLabel(label);
  if (progressBase && ['Verifying contents', 'Preparing upload', 'Uploading', 'Applying', 'Checking', 'Merging', 'Server retrying', 'Repairing baseline', 'Finishing update', 'Waiting for operation'].includes(progressBase)) return progressBase;
  return 'Out of sync';
}

const DEVICE_STATUS_FRESH_MS = 5 * 60 * 1000;
// A suspended client reported a state that lasts until it runs again
// (OBTS-SYNC-SUSPEND-001), so the ordinary progress window does not make its
// report stale; the offline threshold still does.
const SUSPENDED_DEVICE_STATUS_MS = 24 * 60 * 60 * 1000;

function isFreshDeviceStatus(reportedAt: string | null, label: string | null = null): boolean {
  if (reportedAt === null) return false;
  const window = label === 'Paused' ? SUSPENDED_DEVICE_STATUS_MS : DEVICE_STATUS_FRESH_MS;
  return Date.now() - Date.parse(reportedAt) <= window;
}

function localStatusBaseLabel(label: string | null): string | null {
  if (label === null) return null;
  for (const base of ['Verifying contents', 'Preparing upload', 'Uploading', 'Applying', 'Checking', 'Merging', 'Server retrying', 'Repairing baseline', 'Finishing update', 'Waiting for operation', 'Paused']) {
    if (label === base || label.startsWith(`${base} `)) return base;
  }
  return label;
}

function isLocalStatusOverride(label: string | null, errorCode: string | null): boolean {
  const base = localStatusBaseLabel(label);
  return Boolean(
    errorCode ||
      base === 'Unsafe local state' ||
      base === 'Out of sync' ||
      base === 'Out of sync — file exceeds upload limit' ||
      base === 'Out of sync — upload limit exceeded' ||
      base === 'Out of sync — local recovery required' ||
      base === 'Out of sync — file names need repair' ||
      base === 'Conflict resolution needed' ||
      base === 'Needs recovery' ||
      base === 'Blocked' ||
      base === 'Verifying contents' ||
      base === 'Preparing upload' ||
      base === 'Uploading' ||
      base === 'Applying' ||
      base === 'Checking' ||
      base === 'Merging' ||
      base === 'Server retrying' ||
      base === 'Repairing baseline' ||
      base === 'Finishing update' ||
      base === 'Waiting for operation' ||
      base === 'Paused' ||
      base === 'Behind' ||
      base === 'Offline' ||
      base === 'Ahead' ||
      base === 'Review needed'
  );
}

function isBlockingLocalReport(label: string | null, errorCode: string | null): boolean {
  return Boolean(errorCode || ['Unsafe local state', 'Needs recovery', 'Blocked', 'Review needed', 'Conflict resolution needed', 'Out of sync — file exceeds upload limit', 'Out of sync — upload limit exceeded', 'Out of sync — local recovery required', 'Out of sync — file names need repair'].includes(label ?? ''));
}

function isMultipartInvalidJsonError(error: Error): boolean {
  return 'code' in error && error.code === 'FST_INVALID_JSON_FIELD_ERROR';
}

function hasEmptyBody(request: FastifyRequest): boolean {
  const length = request.headers['content-length'];
  return request.headers['transfer-encoding'] === undefined && (length === undefined || length === '0');
}

// Fastify rejects malformed request framing (body type, JSON syntax, size) before any route runs. Those
// are client errors; answer them with their own status and a fixed message rather than an internal error.
function frameworkClientError(error: Error): { status: number; code: string; message: string } | null {
  const { code, statusCode } = error as { code?: unknown; statusCode?: unknown };
  if (typeof code !== 'string' || !code.startsWith('FST_ERR_')) return null;
  if (typeof statusCode !== 'number' || statusCode < 400 || statusCode > 499) return null;
  switch (code) {
    case 'FST_ERR_CTP_INVALID_MEDIA_TYPE':
      return { status: 415, code: 'unsupported_media_type', message: 'Unsupported request content type.' };
    case 'FST_ERR_CTP_EMPTY_JSON_BODY':
    case 'FST_ERR_CTP_INVALID_JSON_BODY':
      return { status: 400, code: 'invalid_json', message: 'Expected valid JSON.' };
    case 'FST_ERR_CTP_BODY_TOO_LARGE':
      return { status: 413, code: 'request_too_large', message: 'Request body exceeds the configured byte limit.' };
    default:
      return { status: statusCode, code: 'invalid_request', message: 'Invalid request.' };
  }
}

function isMultipartLimitError(error: Error): boolean {
  return (
    'code' in error &&
    typeof error.code === 'string' &&
    (error.code === 'FST_REQ_FILE_TOO_LARGE' || error.code === 'FST_PARTS_LIMIT' || error.code === 'FST_FILES_LIMIT')
  );
}
