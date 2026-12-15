// A pending applied acknowledgement whose recorded local_main lags the applied
// refs (OBTS-PER-CLIENT-001, FM008 lane a).
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ObtsPluginClient } from '../src/client/core.js';
import { createObtsServer, type ObtsServer } from '../src/server/app.js';

type Json = Record<string, unknown>;
type Core = Record<string, any>;

class Session {
  cookie = '';
  csrf = '';

  constructor(readonly baseUrl: string) {}

  async post<T extends Json>(path: string, body: Json, csrf = true): Promise<{ status: number; body: T }> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(csrf && this.csrf ? { 'x-obts-csrf': this.csrf } : {})
      },
      body: JSON.stringify(body)
    });
    const headers = response.headers as Headers & { getSetCookie?: () => string[] };
    const cookies = (headers.getSetCookie?.() ?? []).map((cookie) => cookie.split(';')[0]).filter(Boolean);
    if (cookies.length > 0) this.cookie = cookies.join('; ');
    const parsed = (await response.json()) as T;
    if ('csrf_token' in parsed && typeof parsed.csrf_token === 'string') this.csrf = parsed.csrf_token;
    return { status: response.status, body: parsed };
  }
}

const roots: string[] = [];
const servers: ObtsServer[] = [];
const originalFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await Promise.all(servers.splice(0).map(async (server) => await server.app.close()));
  await Promise.all(roots.splice(0).map(async (root) => await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

const coreOf = (plugin: ObtsPluginClient): Core => (plugin as unknown as { client: Core }).client;

async function settle(plugin: ObtsPluginClient, maxCycles = 6): Promise<string[]> {
  const statuses: string[] = [];
  for (let cycle = 0; cycle < maxCycles; cycle += 1) {
    const result = await plugin.syncOnce();
    statuses.push(result.status);
    if (result.status === 'Synced') break;
  }
  return statuses;
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'obts-ack-lost-update-'));
  roots.push(root);
  const server = await createObtsServer({ dataDir: join(root, 'data'), sessionSecret: 'ack-lost-update-secret-with-entropy' }, { readiness: { autoStart: false } });
  servers.push(server);
  const baseUrl = await server.app.listen({ port: 0, host: '127.0.0.1' });
  const admin = new Session(baseUrl);
  await admin.post('/api/v1/setup', { username: 'admin', password: 'admin-password-1234' }, false);
  const vaultId = (await admin.post<{ vault_id: string }>('/api/v1/vaults', { display_name: 'Ack Lost Update' })).body.vault_id;
  const pair = async (vaultDir: string, deviceName: string) => {
    const plugin = new ObtsPluginClient(vaultDir, { serverUrl: baseUrl, deviceName });
    const connection = await plugin.startOnboarding('Ack Lost Update');
    await admin.post(`/api/v1/connections/${connection.connection_id}/approve`, { selection: 'existing_vault', vault_id: vaultId });
    const analysis = await plugin.analyzeOnboarding(connection.connection_id, connection.connection_secret);
    await plugin.finishOnboarding({ connectionId: connection.connection_id, secret: connection.connection_secret, analysis, mode: 'use_server' });
    return plugin;
  };
  const writerDir = join(root, 'writer');
  const writer = await pair(writerDir, 'writer');
  await writeFile(join(writerDir, 'a.md'), 'a0\n');
  await writeFile(join(writerDir, 'b.md'), 'b0\n');
  await writer.syncOnce({ confirmInitialImport: true });
  expect((await settle(writer)).at(-1)).toBe('Synced');
  const vaultDir = join(root, 'device');
  const plugin = await pair(vaultDir, 'device');
  expect((await settle(plugin)).at(-1)).toBe('Synced');
  const appliedRequests: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/sync/applied')) appliedRequests.push(url);
    return await originalFetch(input, init);
  }) as typeof fetch;
  return { server, baseUrl, vaultDir, plugin, core: coreOf(plugin), appliedRequests };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function serverMain(value: Fixture): Promise<string> {
  return String((await value.server.store.snapshot()).vaults[0]!.current_main);
}

async function deviceRow(value: Fixture): Promise<Record<string, unknown>> {
  const device = (await value.server.store.snapshot()).devices.find((candidate) => candidate.device_name === 'device');
  if (!device) throw new Error('device row is missing');
  return device as unknown as Record<string, unknown>;
}

async function readLocalState(value: Fixture): Promise<Record<string, any>> {
  return JSON.parse(await readFile(join(value.vaultDir, '.obts', 'state.json'), 'utf8'));
}

// The device pushes its own edit, applies the accepted target by ref-only
// apply, and loses the acknowledgement request. Then a writer that read the
// state before the apply republishes it: local_main falls back behind the
// refs while the pending acknowledgement names the applied target, and the
// failed sync latches. Primary and backup both carry the older cursor.
async function latchOnLaggingLocalMain(value: Fixture) {
  const previousMain = await serverMain(value);
  const complete = value.core.completePendingAppliedAcknowledgement.bind(value.core);
  value.core.completePendingAppliedAcknowledgement = async () => {
    throw new Error('simulated lost acknowledgement request');
  };
  await writeFile(join(value.vaultDir, 'a.md'), 'a1 typed on the device\n');
  await expect(value.plugin.syncOnce()).rejects.toThrow('simulated lost acknowledgement request');
  value.core.completePendingAppliedAcknowledgement = complete;
  const target = await serverMain(value);
  expect(target).not.toBe(previousMain);
  const pending = JSON.parse(await readFile(join(value.vaultDir, '.obts', 'pending-applied-ack.json'), 'utf8'));
  expect(pending.target_main).toBe(target);
  expect(await deviceRow(value)).toMatchObject({ pending_applied_main: target, last_applied_main: previousMain });

  const applied = await readLocalState(value);
  expect(applied).toMatchObject({ local_main: target, local_head: target });
  const stale = JSON.stringify(Object.assign({}, applied, {
    local_main: previousMain,
    last_applied_event_seq: Math.max(0, applied.last_applied_event_seq - 2),
    status_label: 'Out of sync',
    last_error_code: 'applied_main_acknowledgement_failed'
  }), null, 2);
  await writeFile(join(value.vaultDir, '.obts', 'state.json'), `${stale}\n`);
  await writeFile(join(value.vaultDir, '.obts', 'state.json.bak'), `${stale}\n`);
  return { previousMain, target };
}

describe('pending acknowledgement over a lagging local_main', () => {
  it('heals a latched device at startup and acknowledges the applied target', async () => {
    const value = await fixture();
    const { target } = await latchOnLaggingLocalMain(value);
    const before = value.appliedRequests.length;

    const restarted = new ObtsPluginClient(value.vaultDir, { serverUrl: value.baseUrl, deviceName: 'device' });
    await restarted.initialize();
    expect(await readLocalState(value)).toMatchObject({ local_main: target, local_head: target, last_error_code: null });

    // Local edits made while the device was latched stay and sync.
    await writeFile(join(value.vaultDir, 'b.md'), 'b1 typed while latched\n');
    await restarted.recordLocalChangeHint(['b.md']);
    expect((await settle(restarted)).at(-1)).toBe('Synced');
    expect(value.appliedRequests.length).toBeGreaterThan(before);
    const main = await serverMain(value);
    expect(await readLocalState(value)).toMatchObject({ local_main: main, local_head: main, last_error_code: null });
    expect(await deviceRow(value)).toMatchObject({ last_applied_main: main, pending_applied_main: null });
    await expect(stat(join(value.vaultDir, '.obts', 'pending-applied-ack.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(value.vaultDir, 'a.md'), 'utf8')).toBe('a1 typed on the device\n');
    expect(await readFile(join(value.vaultDir, 'b.md'), 'utf8')).toBe('b1 typed while latched\n');
    // A background status report still in flight would hold the server's close
    // open on its keep-alive socket.
    await coreOf(restarted).flushDeviceStatusReports();
  });

  it('settles the lagging cursor on the sync path too', async () => {
    const value = await fixture();
    const { target } = await latchOnLaggingLocalMain(value);
    // Without the startup pass, the acknowledgement retry repairs and settles it.
    await value.core.retryPendingAppliedAcknowledgement();
    expect(await readLocalState(value)).toMatchObject({ local_main: target, last_error_code: null });
    expect(await deviceRow(value)).toMatchObject({ last_applied_main: target, pending_applied_main: null });
  });

  it('keeps blocking when the local main ref does not hold the pending target', async () => {
    const value = await fixture();
    const { previousMain } = await latchOnLaggingLocalMain(value);
    await value.core.updateRef('refs/heads/main', previousMain, null, true);
    const before = value.appliedRequests.length;

    const restarted = new ObtsPluginClient(value.vaultDir, { serverUrl: value.baseUrl, deviceName: 'device' });
    await restarted.initialize();
    expect(await readLocalState(value)).toMatchObject({ local_main: previousMain, last_error_code: 'applied_main_acknowledgement_failed' });
    await expect(restarted.syncOnce()).rejects.toMatchObject({ code: 'applied_main_acknowledgement_failed' });
    expect(value.appliedRequests.length).toBe(before);
    expect(await deviceRow(value)).toMatchObject({ last_applied_main: previousMain });
    expect(await readLocalState(value)).toMatchObject({ local_main: previousMain });
  });

  it('keeps blocking while an apply journal owns the target', async () => {
    const value = await fixture();
    const { previousMain } = await latchOnLaggingLocalMain(value);
    const pending = JSON.parse(await readFile(join(value.vaultDir, '.obts', 'pending-applied-ack.json'), 'utf8'));
    const state = await readLocalState(value);
    await writeFile(join(value.vaultDir, '.obts', 'apply-journal.json'), '{"journal_version":7,"phase":"planned"}\n');
    expect(await value.core.repairLaggingAppliedMain(state, pending)).toMatchObject({ local_main: previousMain });
    await rm(join(value.vaultDir, '.obts', 'apply-journal.json'));
    expect(await value.core.repairLaggingAppliedMain(state, pending)).toMatchObject({ local_main: pending.target_main });
  });

  it('a watcher hint racing the own-push acknowledgement cannot revert local_main', async () => {
    const value = await fixture();
    const core = value.core;
    const raw = core.pathMutationGate.raw;
    const rename = raw.rename;
    // A mobile DataAdapter replaces a file in two native calls. Hold the gap
    // between them open while the applied state is being published.
    let armed = false;
    let openGap!: () => void;
    const gapOpened = new Promise<void>((resolve) => { openGap = resolve; });
    let hintLanded!: () => void;
    const hintPublished = new Promise<void>((resolve) => { hintLanded = resolve; });
    raw.rename = async (from: string, to: string) => {
      await rename(from, to);
      if (armed && from === '.obts/state.json' && to.includes('.obts-replace-backup')) {
        armed = false;
        openGap();
        // The gap stays open until the hint has published, so the hint always lands inside it.
        await hintPublished;
      }
    };
    // The user keeps typing: a watcher hint reads the state before the
    // ref-only apply publishes local_main and writes after it.
    let hint: Promise<void> | null = null;
    const applyRefOnly = core.applyRefOnly.bind(core);
    core.applyRefOnly = async (...args: unknown[]) => {
      core.applyRefOnly = applyRefOnly;
      const readState = core.readState.bind(core);
      let snapshotTaken!: () => void;
      const snapshot = new Promise<void>((resolve) => { snapshotTaken = resolve; });
      core.readState = async (...readArgs: unknown[]) => {
        core.readState = readState;
        const state = await readState(...readArgs);
        snapshotTaken();
        return state;
      };
      const updateQueue = core.updateQueue.bind(core);
      core.updateQueue = async (mutator: unknown) => {
        core.updateQueue = updateQueue;
        await gapOpened;
        try {
          return await updateQueue(mutator);
        } finally {
          hintLanded();
        }
      };
      armed = true;
      hint = value.plugin.recordLocalChangeHint(['a.md']);
      await snapshot;
      return await applyRefOnly(...args);
    };
    try {
      await writeFile(join(value.vaultDir, 'a.md'), 'a1 typed on the device\n');
      await value.plugin.syncOnce();
      await hint;
      expect(armed).toBe(false);
      const target = await serverMain(value);
      expect(await readLocalState(value)).toMatchObject({ local_main: target, local_head: target });
      expect(await deviceRow(value)).toMatchObject({ last_applied_main: target, pending_applied_main: null });
      expect((await settle(value.plugin)).at(-1)).toBe('Synced');
    } finally {
      raw.rename = rename;
    }
  });
});
