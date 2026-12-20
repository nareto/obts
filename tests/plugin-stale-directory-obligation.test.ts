import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ObtsPluginClient } from '../src/client/core.js';
import { createObtsServer, type ObtsServer } from '../src/server/app.js';

type Core = Record<string, any>;

const roots: string[] = [];
const servers: ObtsServer[] = [];
/** A horizon that stays live however long the case's Git and server work takes on a loaded host. */
const HORIZON_LIVE_MS = 24 * 60 * 60 * 1000;

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => await server.app.close()));
  await Promise.all(roots.splice(0).map(async (root) => await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

async function settle(plugin: ObtsPluginClient, maxCycles = 6): Promise<string[]> {
  const statuses: string[] = [];
  for (let cycle = 0; cycle < maxCycles; cycle += 1) {
    const result = await plugin.syncOnce();
    statuses.push(result.status);
    if (result.status === 'Synced') break;
  }
  return statuses;
}

function spy(core: Core, name: string) {
  const original = core[name].bind(core);
  const calls: unknown[][] = [];
  core[name] = async (...args: unknown[]) => {
    calls.push(args);
    return await original(...args);
  };
  return calls;
}

async function setHorizonExpiry(core: Core, expiry: number) {
  await core.mutateStaleProvenance(async (saved: any) => { for (const h of saved.horizons) h.expiry = expiry; });
}

async function classifyAtLocalMain(core: Core) {
  const state = await core.readState();
  return await core.queueStaleCohort(state.local_main, state.server_device_ref);
}

/**
 * A device holding a stale obligation on an explicit empty folder, reached
 * through the public sync path: an apply creates folder `P` (its horizon
 * touches `P` and `P/x.md`), and the user creates the empty folder `P/Sub`
 * before that horizon is classified. The folder's create intent overlaps the
 * horizon, so it is captured as a stale cohort, which the server accepts.
 */
async function heldEmptyFolderObligation() {
  const root = await mkdtemp(join(tmpdir(), 'obts-stale-directory-'));
  roots.push(root);
  const server = await createObtsServer({ dataDir: join(root, 'data'), sessionSecret: 'stale-directory-obligation-secret' }, { readiness: { autoStart: false } });
  servers.push(server);
  const url = await server.app.listen({ port: 0, host: '127.0.0.1' });
  const setup = await server.app.inject({ method: 'POST', url: '/api/v1/setup', payload: { username: 'owner', password: 'stale-directory-password' } });
  const headers = { cookie: setup.headers['set-cookie'], 'x-obts-csrf': setup.json().csrf_token };
  const vaultId = (await server.app.inject({ method: 'POST', url: '/api/v1/vaults', headers, payload: { display_name: 'Stale directory' } })).json().vault_id as string;
  const pair = async (dir: string, deviceName: string) => {
    await mkdir(dir, { recursive: true });
    const plugin = new ObtsPluginClient(dir, { serverUrl: url, deviceName });
    const connection = await plugin.startOnboarding('fixture');
    expect((await server.app.inject({ method: 'POST', url: `/api/v1/connections/${connection.connection_id}/approve`, headers,
      payload: { selection: 'existing_vault', vault_id: vaultId } })).statusCode).toBe(200);
    const analysis = await plugin.analyzeOnboarding(connection.connection_id, connection.connection_secret);
    await plugin.finishOnboarding({ connectionId: connection.connection_id, secret: connection.connection_secret, analysis, mode: 'use_server' });
    return plugin;
  };
  const writerDir = join(root, 'writer');
  const writer = await pair(writerDir, 'directory-writer');
  await writeFile(join(writerDir, 'a.md'), 'a0\n');
  await writer.syncOnce({ confirmInitialImport: true });
  expect((await settle(writer)).at(-1)).toBe('Synced');
  const dir = join(root, 'device');
  const plugin = await pair(dir, 'directory-device');
  expect((await settle(plugin)).at(-1)).toBe('Synced');
  const core = (plugin as unknown as { client: Core }).client;
  const m0 = (await plugin.readState()).local_main!;

  await mkdir(join(writerDir, 'P'));
  await writeFile(join(writerDir, 'P', 'x.md'), 'x\n');
  expect((await settle(writer)).at(-1)).toBe('Synced');
  expect((await settle(plugin)).at(-1)).toBe('Synced');
  expect((await core.readStaleProvenance()).horizons.some((h: any) => h.base === m0 && h.touched.includes('P'))).toBe(true);
  await mkdir(join(dir, 'P', 'Sub'));
  expect((await settle(plugin)).at(-1)).toBe('Synced');

  const serverDirectories = async () => {
    const snapshot = await server.store.snapshot();
    return [...(snapshot.directory_state_by_vault[vaultId]?.explicit_dirs ?? [])].sort();
  };
  const currentMain = async () => String((await server.store.snapshot()).vaults.find((v) => v.vault_id === vaultId)!.current_main);
  // Everything has synced: canonical main lists the folder and the device
  // agrees on it, yet the obligation remains.
  expect(await serverDirectories()).toContain('P/Sub');
  expect((await plugin.readState()).local_main).toBe(await currentMain());
  expect((await core.readDirectoryState()).pending_intents).toEqual([]);
  expect((await core.readDirectoryState()).explicit_empty_dirs).toContain('P/Sub');
  expect(await core.adapterIsDirectory('P/Sub')).toBe(true);
  expect((await core.readStaleProvenance()).obligations['P/Sub']).toMatchObject({ base: m0 });
  return { server, writer, writerDir, plugin, dir, core, m0, serverDirectories, currentMain };
}

describe('stale obligations on explicit empty folders (OBTS-SYNC-STALE-001)', () => {
  it('settles a held obligation on its next sync, and the following own-commit apply is ref-only', async () => {
    const f = await heldEmptyFolderObligation();
    await setHorizonExpiry(f.core, Date.now() - 1);
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    const saved = await f.core.readStaleProvenance();
    expect(saved.obligations).toEqual({});
    // The no-op settlement hands over to a fresh horizon at the obligation's
    // base, which keeps that base pinned until the horizon itself retires.
    expect(saved.horizons.some((h: any) => h.base === f.m0 && h.touched.includes('P/Sub'))).toBe(true);
    expect(await f.core.resolveRef(`refs/obts/stale-bases/${f.m0}`)).toBe(f.m0);

    const refOnly = spy(f.core, 'applyRefOnly');
    await writeFile(join(f.dir, 'a.md'), 'a1 local\n');
    expect((await settle(f.plugin)).at(-1)).toBe('Synced');
    expect(refOnly).toHaveLength(1);
    expect((await f.plugin.readState()).local_main).toBe(await f.currentMain());
    expect(await f.serverDirectories()).toContain('P/Sub');
    expect(await f.core.adapterIsDirectory('P/Sub')).toBe(true);
  });

  it('keeps the obligation while its path is inside an active horizon', async () => {
    const f = await heldEmptyFolderObligation();
    await setHorizonExpiry(f.core, Date.now() + HORIZON_LIVE_MS);
    await classifyAtLocalMain(f.core);
    expect((await f.core.readStaleProvenance()).obligations['P/Sub']).toMatchObject({ base: f.m0 });
    await setHorizonExpiry(f.core, Date.now() - 1);
    await classifyAtLocalMain(f.core);
    expect((await f.core.readStaleProvenance()).obligations['P/Sub']).toBeUndefined();
  });

  it('keeps the obligation on a folder deleted locally that canonical main still lists', async () => {
    const f = await heldEmptyFolderObligation();
    await rm(join(f.dir, 'P', 'Sub'), { recursive: true });
    await setHorizonExpiry(f.core, Date.now() - 1);
    // Before reconciliation records the deletion as an intent.
    await classifyAtLocalMain(f.core);
    expect((await f.core.readStaleProvenance()).obligations['P/Sub']).toMatchObject({ base: f.m0 });
    // After it, the pending delete intent keeps it too.
    await f.core.reconcileDirectoryState();
    expect((await f.core.readDirectoryState()).pending_intents.map((i: any) => [i.op, i.path])).toEqual([['delete', 'P/Sub']]);
    await classifyAtLocalMain(f.core);
    expect((await f.core.readStaleProvenance()).obligations['P/Sub']).toMatchObject({ base: f.m0 });
  });

  it('keeps the obligation while a pending directory intent overlaps its path', async () => {
    const f = await heldEmptyFolderObligation();
    // The recorded folder is still there and still recorded, but a local-only
    // folder inside it is not canonical yet.
    await mkdir(join(f.dir, 'P', 'Sub', 'Inner'));
    await f.core.reconcileDirectoryState();
    expect((await f.core.readDirectoryState()).pending_intents.map((i: any) => [i.op, i.path])).toEqual([['create', 'P/Sub/Inner']]);
    expect((await f.core.readDirectoryState()).explicit_empty_dirs).toContain('P/Sub');
    await setHorizonExpiry(f.core, Date.now() - 1);
    await classifyAtLocalMain(f.core);
    expect((await f.core.readStaleProvenance()).obligations['P/Sub']).toMatchObject({ base: f.m0 });
  });

  it('keeps the obligation on a folder that exists locally but not canonically', async () => {
    const f = await heldEmptyFolderObligation();
    // A folder the directory state has not recorded as synced with canonical
    // main. No public path leaves an obligation on such a folder without a
    // pending intent, so the obligation is recorded through the provenance API.
    await mkdir(join(f.dir, 'Local'));
    await f.core.mutateStaleProvenance(async (saved: any) => {
      saved.obligations.Local = { base: f.m0, generation: 1, signature: 'uncaptured' };
    });
    await setHorizonExpiry(f.core, Date.now() - 1);
    await classifyAtLocalMain(f.core);
    const saved = await f.core.readStaleProvenance();
    expect(saved.obligations.Local).toMatchObject({ base: f.m0 });
    expect(saved.obligations['P/Sub']).toBeUndefined();
    expect(await f.serverDirectories()).not.toContain('Local');
  });
});
