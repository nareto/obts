import { PluginBlockedError, type IndexDelta, type LocalPluginState, type ObtsPluginClient, type OnboardingAnalysis } from './core.js';
import { TransportError } from '../../obsidian-plugin/src/core/transport.js';

export type HeadlessRequest = {
  id: string | number;
  command: string;
  [key: string]: unknown;
};

export type HeadlessResponse =
  | { type: 'response'; id: string | number | null; ok: true; result: unknown }
  | { type: 'response'; id: string | number | null; ok: false; error: { code: string; message: string } };

export type HeadlessEvent =
  | { type: 'event'; event: 'ready' | 'state'; state: Awaited<ReturnType<ObtsPluginClient['readState']>> }
  | { type: 'event'; event: 'progress'; status: string; diagnosticPoint: string }
  | { type: 'event'; event: 'stopping'; reason: string };

export type HeadlessMessage = HeadlessResponse | HeadlessEvent;

const MAX_INDEX_DELTA_PAGE_BYTES = 480 * 1024;

function projectState(state: LocalPluginState): LocalPluginState {
  return {
    user_id: state.user_id,
    vault_id: state.vault_id,
    device_id: state.device_id,
    ...(state.device_name === undefined ? {} : { device_name: state.device_name }),
    device_ref: state.device_ref,
    server_device_ref: state.server_device_ref,
    local_main: state.local_main,
    local_head: state.local_head,
    initial_import_confirmed: state.initial_import_confirmed,
    status_label: state.status_label,
    last_error_code: state.last_error_code,
    ...(state.apply_validation_reason === undefined ? {} : { apply_validation_reason: state.apply_validation_reason }),
    ...(state.last_error_details === undefined ? {} : { last_error_details: state.last_error_details }),
    last_event_seq: state.last_event_seq,
    last_applied_event_seq: state.last_applied_event_seq,
    ...(state.unpaired_baseline_vault_id === undefined ? {} : { unpaired_baseline_vault_id: state.unpaired_baseline_vault_id }),
    ...(state.unpaired_baseline_main === undefined ? {} : { unpaired_baseline_main: state.unpaired_baseline_main }),
    updated_at: state.updated_at
  };
}

type IndexDeltaPage = IndexDelta & {
  next_cursor: number | null;
  total_files: number;
  total_changes: number;
};

export type HeadlessClient = Pick<
  ObtsPluginClient,
  | 'initialize'
  | 'setProgressListener'
  | 'stopDeviceStatusReports'
  | 'runInRequestScope'
  | 'abortRequests'
  | 'readState'
  | 'readQueue'
  | 'readPendingOnboarding'
  | 'readIndexDelta'
  | 'maintenanceTick'
  | 'startOnboarding'
  | 'pollOnboarding'
  | 'analyzeOnboarding'
  | 'finishOnboarding'
  | 'cancelOnboarding'
  | 'recordLocalChangeHint'
  | 'queueLocalChanges'
  | 'syncOnce'
  | 'pollRemoteEventsAndApply'
  | 'replaceLocalWithServer'
  | 'rebuildFromServerMain'
  | 'renameCurrentDevice'
  | 'unpairCurrentDevice'
  | 'resetLocalPairingState'
>;

export class HeadlessSession {
  private tail: Promise<void> = Promise.resolve();
  private emitTail: Promise<void> = Promise.resolve();
  private stopping = false;
  private indexDeltaCache: { fromCommit: string | null; delta: IndexDelta } | null = null;

  constructor(
    private readonly client: HeadlessClient,
    private readonly emit: (message: HeadlessMessage) => Promise<void>
  ) {}

  private emitMessage(message: HeadlessMessage): Promise<void> {
    const operation = this.emitTail.then(async () => await this.emit(message));
    this.emitTail = operation.catch(() => undefined);
    return operation;
  }

  async start(): Promise<void> {
    this.client.setProgressListener((status, diagnosticPoint) => {
      void this.emitMessage({ type: 'event', event: 'progress', status, diagnosticPoint });
    });
    const state = await this.client.runInRequestScope(async () => {
      await this.client.initialize();
      return await this.client.readState();
    });
    await this.emitMessage({ type: 'event', event: 'ready', state: projectState(state) });
  }

  submit(value: unknown): Promise<void> {
    const operation = this.tail.then(() => this.client.runInRequestScope(() => this.execute(value)));
    this.tail = operation.catch(() => undefined);
    return operation;
  }

  private async execute(value: unknown): Promise<void> {
    let request: HeadlessRequest;
    try {
      request = parseRequest(value);
    } catch (error) {
      await this.emitMessage({ type: 'response', id: requestId(value), ok: false, error: protocolError(error) });
      return;
    }
    if (this.stopping && request.command !== 'shutdown') {
      await this.emitMessage({
        type: 'response',
        id: request.id,
        ok: false,
        error: { code: 'shutting_down', message: 'The headless client is shutting down.' }
      });
      return;
    }
    try {
      const { result, stateChanged, shouldStop } = await this.dispatch(request);
      if (stateChanged) {
        await this.emitMessage({ type: 'event', event: 'state', state: projectState(await this.client.readState()) });
      }
      await this.emitMessage({ type: 'response', id: request.id, ok: true, result });
      if (shouldStop) this.stopping = true;
    } catch (error) {
      if (request.command === 'maintenance-tick' && error && typeof error === 'object' &&
          'code' in error && (error.code === 'catchup_local_changes' || error.code === 'catchup_recovery_required')) {
        try {
          const state = await this.client.readState();
          if (state.last_error_code === error.code) {
            await this.emitMessage({ type: 'event', event: 'state', state: projectState(state) });
          }
        } catch {}
      }
      await this.emitMessage({ type: 'response', id: request.id, ok: false, error: protocolError(error) });
    }
  }

  async stop(reason: string): Promise<void> {
    this.stopping = true;
    this.client.stopDeviceStatusReports();
    this.client.abortRequests();
    await this.tail;
    this.client.setProgressListener(null);
    await this.emitMessage({ type: 'event', event: 'stopping', reason });
  }

  private async dispatch(request: HeadlessRequest): Promise<{ result: unknown; stateChanged: boolean; shouldStop?: boolean }> {
    switch (request.command) {
      case 'read-state':
        return { result: projectState(await this.client.readState()), stateChanged: false };
      case 'read-queue':
        return { result: await this.client.readQueue(), stateChanged: false };
      case 'read-pending-onboarding':
        return { result: await this.client.readPendingOnboarding(), stateChanged: false };
      case 'read-index-delta':
        return {
          result: await this.readIndexDeltaPage(
            optionalString(request, 'fromCommit') ?? null,
            optionalNonNegativeInteger(request, 'cursor') ?? 0
          ),
          stateChanged: false
        };
      case 'maintenance-tick':
        return { result: await this.client.maintenanceTick(), stateChanged: false };
      case 'start-onboarding':
        return { result: await this.client.startOnboarding(requiredString(request, 'localVaultName')), stateChanged: true };
      case 'poll-onboarding':
        return {
          result: await this.client.pollOnboarding(requiredString(request, 'connectionId'), requiredString(request, 'secret')),
          stateChanged: true
        };
      case 'analyze-onboarding':
        return {
          result: await this.client.analyzeOnboarding(requiredString(request, 'connectionId'), requiredString(request, 'secret')),
          stateChanged: true
        };
      case 'finish-onboarding': {
        const mode = request.mode === undefined ? undefined : requiredString(request, 'mode');
        if (mode !== undefined && mode !== 'initialize' && mode !== 'use_server' && mode !== 'merge') {
          throw new ProtocolInputError('invalid_mode', 'mode must be initialize, use_server, or merge.');
        }
        return {
          result: await this.client.finishOnboarding({
            connectionId: requiredString(request, 'connectionId'),
            secret: requiredString(request, 'secret'),
            ...(request.analysis == null ? {} : { analysis: requiredObject(request, 'analysis') as OnboardingAnalysis }),
            ...(mode === undefined ? {} : { mode })
          }),
          stateChanged: true
        };
      }
      case 'cancel-onboarding':
        await this.client.cancelOnboarding();
        return { result: { status: 'cancelled' }, stateChanged: true };
      case 'record-local-change':
        await this.client.recordLocalChangeHint(requiredStringArray(request, 'paths'));
        return { result: { status: 'recorded' }, stateChanged: true };
      case 'queue-local-changes': {
        const paths = optionalStringArray(request, 'paths');
        const renamePairs = optionalRenamePairs(request, 'rename_pairs');
        const directoriesChanged = optionalBoolean(request, 'directories_changed');
        const commitTrailers = optionalCommitTrailers(request, 'commit_trailers');
        const result = await this.client.queueLocalChanges({
          ...(paths === undefined ? {} : { paths }),
          ...(renamePairs === undefined ? {} : { rename_pairs: renamePairs }),
          ...(directoriesChanged === undefined ? {} : { directories_changed: directoriesChanged }),
          ...(commitTrailers === undefined ? {} : { commit_trailers: commitTrailers })
        });
        return { result, stateChanged: true };
      }
      case 'sync-once': {
        const confirmInitialImport = optionalBoolean(request, 'confirmInitialImport');
        return {
          result: await this.client.syncOnce(confirmInitialImport === undefined ? {} : { confirmInitialImport }),
          stateChanged: true
        };
      }
      case 'poll-remote-events':
        return { result: await this.client.pollRemoteEventsAndApply(), stateChanged: true };
      case 'replace-local-with-server':
        return { result: await this.client.replaceLocalWithServer(), stateChanged: true };
      case 'rebuild-from-server-main':
        return { result: await this.client.rebuildFromServerMain(), stateChanged: true };
      case 'rename-device':
        return { result: { deviceName: await this.client.renameCurrentDevice(requiredString(request, 'deviceName')) }, stateChanged: true };
      case 'unpair-device':
        return { result: await this.client.unpairCurrentDevice(), stateChanged: true };
      case 'reset-local-pairing':
        return { result: await this.client.resetLocalPairingState(), stateChanged: true };
      case 'shutdown':
        return { result: { status: 'stopping' }, stateChanged: false, shouldStop: true };
      default:
        throw new ProtocolInputError('unknown_command', `Unknown headless command: ${request.command}`);
    }
  }

  private async readIndexDeltaPage(fromCommit: string | null, cursor: number): Promise<IndexDeltaPage> {
    if (cursor === 0) {
      this.indexDeltaCache = { fromCommit, delta: await this.client.readIndexDelta(fromCommit) };
    }
    const cached = this.indexDeltaCache;
    if (!cached || cached.fromCommit !== fromCommit) {
      throw new ProtocolInputError('invalid_cursor', 'read-index-delta cursor does not match an active inventory.');
    }
    const { delta } = cached;
    const totalEntries = delta.files.length + delta.changes.length;
    if (cursor > totalEntries) {
      throw new ProtocolInputError('invalid_cursor', 'read-index-delta cursor exceeds the active inventory.');
    }
    const page: IndexDeltaPage = {
      head: delta.head,
      base: delta.base,
      mode: delta.mode,
      files: [],
      changes: [],
      next_cursor: null,
      total_files: delta.files.length,
      total_changes: delta.changes.length
    };
    let usedBytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
    let nextCursor = cursor;
    while (nextCursor < totalEntries) {
      const entry = nextCursor < delta.files.length
        ? delta.files[nextCursor]
        : delta.changes[nextCursor - delta.files.length];
      const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
      if (usedBytes + entryBytes > MAX_INDEX_DELTA_PAGE_BYTES && nextCursor > cursor) break;
      if (usedBytes + entryBytes > MAX_INDEX_DELTA_PAGE_BYTES) {
        throw new ProtocolInputError('index_entry_too_large', 'One index entry exceeds the protocol page limit.');
      }
      if (nextCursor < delta.files.length) page.files.push(entry as IndexDelta['files'][number]);
      else page.changes.push(entry as IndexDelta['changes'][number]);
      usedBytes += entryBytes;
      nextCursor += 1;
    }
    page.next_cursor = nextCursor < totalEntries ? nextCursor : null;
    return page;
  }
}

export class ProtocolInputError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export function parseRequest(value: unknown): HeadlessRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ProtocolInputError('invalid_request', 'Each request must be a JSON object.');
  }
  const request = value as Record<string, unknown>;
  if ((typeof request.id !== 'string' && typeof request.id !== 'number') || String(request.id).length === 0) {
    throw new ProtocolInputError('invalid_request', 'Each request requires a non-empty string or number id.');
  }
  if (typeof request.command !== 'string' || request.command.trim().length === 0) {
    throw new ProtocolInputError('invalid_request', 'Each request requires a command.');
  }
  return { ...request, id: request.id, command: request.command.trim() };
}

function requiredString(request: HeadlessRequest, field: string): string {
  const value = request[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ProtocolInputError('invalid_request', `${field} must be a non-empty string.`);
  }
  return value;
}

function requiredStringArray(request: HeadlessRequest, field: string): string[] {
  const value = request[field];
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new ProtocolInputError('invalid_request', `${field} must be an array of strings.`);
  }
  return value;
}

function optionalStringArray(request: HeadlessRequest, field: string): string[] | undefined {
  const value = request[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new ProtocolInputError('invalid_request', `${field} must be an array of strings.`);
  }
  return value as string[];
}

function optionalRenamePairs(request: HeadlessRequest, field: string): Array<{ source_path: string; destination_path: string }> | undefined {
  const value = request[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => {
    return Boolean(item) && typeof item === 'object' && !Array.isArray(item) &&
      typeof (item as Record<string, unknown>).source_path === 'string' &&
      typeof (item as Record<string, unknown>).destination_path === 'string';
  })) {
    throw new ProtocolInputError('invalid_request', `${field} must be an array of {source_path, destination_path} objects.`);
  }
  return value as Array<{ source_path: string; destination_path: string }>;
}

const COMMIT_TRAILER_KEY = /^[A-Za-z0-9-]{1,64}$/u;
const COMMIT_TRAILER_MAX_VALUE = 200;

// Trailers become lines of a local commit message, so a key is a bounded
// identifier and a value is one bounded line.
function optionalCommitTrailers(request: HeadlessRequest, field: string): Array<{ key: string; value: string }> | undefined {
  const value = request[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => {
    return Boolean(item) && typeof item === 'object' && !Array.isArray(item) &&
      typeof (item as Record<string, unknown>).key === 'string' &&
      typeof (item as Record<string, unknown>).value === 'string';
  })) {
    throw new ProtocolInputError('invalid_request', `${field} must be an array of {key, value} objects.`);
  }
  for (const item of value as Array<{ key: string; value: string }>) {
    if (!COMMIT_TRAILER_KEY.test(item.key)) {
      throw new ProtocolInputError('invalid_request', `${field} keys must be 1-64 letters, digits, or dashes.`);
    }
    if (item.value.length === 0 || item.value.length > COMMIT_TRAILER_MAX_VALUE ||
        item.value.trim() !== item.value || /[\r\n\u0000]/u.test(item.value)) {
      throw new ProtocolInputError('invalid_request', `${field} values must be one trimmed line of at most ${COMMIT_TRAILER_MAX_VALUE} characters.`);
    }
  }
  return value as Array<{ key: string; value: string }>;
}

function requiredObject(request: HeadlessRequest, field: string): Record<string, unknown> {
  const value = request[field];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ProtocolInputError('invalid_request', `${field} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function optionalNonNegativeInteger(request: HeadlessRequest, field: string): number | undefined {
  const value = request[field];
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new ProtocolInputError('invalid_request', `${field} must be a non-negative safe integer.`);
  }
  return value as number;
}

function optionalBoolean(request: HeadlessRequest, field: string): boolean | undefined {
  const value = request[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new ProtocolInputError('invalid_request', `${field} must be a boolean.`);
  return value;
}

function optionalString(request: HeadlessRequest, field: string): string | undefined {
  const value = request[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ProtocolInputError('invalid_request', `${field} must be a non-empty string when provided.`);
  }
  return value;
}

function requestId(value: unknown): string | number | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const id = (value as Record<string, unknown>).id;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

function protocolError(error: unknown): { code: string; message: string } {
  if (error instanceof ProtocolInputError || error instanceof PluginBlockedError || error instanceof TransportError) {
    return { code: error.code, message: error.message };
  }
  return { code: 'internal_error', message: error instanceof Error ? error.message : 'Unknown headless client error.' };
}
