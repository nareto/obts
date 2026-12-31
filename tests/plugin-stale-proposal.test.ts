import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import git from 'isomorphic-git';
import { ObtsPluginClient } from '../src/client/core.js';
import { NodeDataAdapter } from '../src/client/nodeDataAdapter.js';
import { createObtsServer, type ObtsServer } from '../src/server/app.js';
import { awaitChildSeam } from './helpers/childSeam.js';

const BASE = 'first\n\nunchanged middle\n\nlast\n';
const REMOTE = BASE.replace('first', 'remote');
const LOCAL = BASE.replace('last', 'local');
const MERGED = REMOTE.replace('last', 'local');
const roots: string[] = [];
const servers: ObtsServer[] = [];
const nativeWrite = NodeDataAdapter.prototype.writeBinary;
const pluginMain = createRequire(import.meta.url)('../obsidian-plugin/src/main.cjs') as any;
/** A horizon that stays live however long the case's Git and server work takes on a loaded host. */
const HORIZON_LIVE_MS = 24 * 60 * 60 * 1000;
/** Adapter calls the own-lineage decision may add to queueing one explicit-base proposal. */
const DECISION_COST_BOUND = 100;
const stableJson = (value: any): string => JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
    : item
);

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((s) => s.app.close()));
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'obts-client-stale-'));
  roots.push(root);
  const server = await createObtsServer({ dataDir: join(root, 'server'), sessionSecret: 'client-stale-fixture-secret' }, { readiness: { autoStart: false } });
  servers.push(server);
  const url = await server.app.listen({ port: 0, host: '127.0.0.1' });
  const setup = await server.app.inject({ method: 'POST', url: '/api/v1/setup', payload: { username: 'owner', password: 'client-stale-test-password' } });
  const headers = { cookie: setup.headers['set-cookie'], 'x-obts-csrf': setup.json().csrf_token };
  const vault = await server.app.inject({ method: 'POST', url: '/api/v1/vaults', headers, payload: { display_name: 'Stale client fixture' } });
  const vaultId = vault.json().vault_id as string;
  const dir = join(root, 'client');
  await mkdir(dir);
  const plugin = new ObtsPluginClient(dir, { serverUrl: url, deviceName: 'stale-client' });
  async function pair(client: ObtsPluginClient) {
    const connection = await client.startOnboarding('fixture');
    expect((await server.app.inject({ method: 'POST', url: `/api/v1/connections/${connection.connection_id}/approve`, headers,
      payload: { selection: 'existing_vault', vault_id: vaultId } })).statusCode).toBe(200);
    const analysis = await client.analyzeOnboarding(connection.connection_id, connection.connection_secret);
    await client.finishOnboarding({ connectionId: connection.connection_id, secret: connection.connection_secret, analysis, mode: 'use_server' });
  }
  await pair(plugin);
  await writeFile(join(dir, 'note.md'), BASE);
  await writeFile(join(dir, 'untouched.md'), 'unchanged\n');
  expect((await plugin.syncOnce()).status).toBe('Synced');
  const core = plugin.client as any;
  const m0 = (await plugin.readState()).local_main!;
  async function remote(bytes = REMOTE, extra: Record<string, string> = {}) {
    const prior = await server.git.getRef(vaultId, 'refs/heads/main');
    const tree = await server.git.createTreeFromCommitWithChanges({ vaultId, sourceCommit: prior!, writes: new Map(Object.entries({ 'note.md': bytes, ...extra }).map(([path, text]) => [path, Buffer.from(text)])), deletes: [] });
    const c = await server.git.createMainCommitFromTree({ vaultId, tree, parentMain: prior!, subject: 'remote fixture', body: '', actor: 'fixture' });
    await server.git.updateRef(vaultId, 'refs/heads/main', c, prior);
    await server.store.mutate((db) => { db.vaults.find((v) => v.vault_id === vaultId)!.current_main = c; });
    return c;
  }
  async function canonical(path = 'note.md') {
    return (await server.git.readBlobAtPath(vaultId, (await server.git.getRef(vaultId, 'refs/heads/main'))!, path)).toString();
  }
  const provenance = () => core.readStaleProvenance();
  const restart = async () => {
    const next = new ObtsPluginClient(dir, { serverUrl: url, deviceName: 'stale-client' });
    await next.initialize();
    return { plugin: next, core: next.client as any };
  };
  return { root, server, url, vaultId, headers, dir, plugin, core, m0, remote, canonical, provenance, restart, pair };
}

function openEditor(f: Awaited<ReturnType<typeof fixture>>, path: string, text: () => string) {
  f.core.plugin.app.workspace = { getLeavesOfType: () => [{ view: { file: { path }, editor: { getValue: text } } }] };
  f.core.plugin.app.vault.read = async (file: { path: string }) => readFile(join(f.dir, file.path), 'utf8');
  f.core.plugin.app.vault.modify = async (file: { path: string }, value: string) => f.core.adapter.write(file.path, value);
  f.core.plugin.flushOpenMarkdownEditorsToDisk = (...args: any[]) => pluginMain.prototype.flushOpenMarkdownEditorsToDisk.call(f.core.plugin, ...args);
}

/** A commit that descends from `parent` but is no ancestor of anything the device created. */
async function siblingCommit(core: any, parent: string) {
  const { tree } = (await git.readCommit({ fs: core.fs, dir: core.vaultDir, gitdir: core.gitdir, oid: parent })).commit;
  const author = { name: 'sibling', email: 'sibling@example.invalid', timestamp: 1, timezoneOffset: 0 };
  return await git.writeCommit({ fs: core.fs, dir: core.vaultDir, gitdir: core.gitdir,
    commit: { tree, parent: [parent], author, committer: author, message: 'sibling commit\n' } });
}

async function markHorizonsExpired(core: any) {
  await core.mutateStaleProvenance(async (saved: any) => { for (const h of saved.horizons) h.expiry = Date.now() - 1; });
}
async function expire(core: any) {
  await core.mutateStaleProvenance(async (saved: any) => { for (const h of saved.horizons) h.expiry = Date.now() - 1; });
  await core.queueStaleCohort((await core.readState()).local_main, (await core.readState()).server_device_ref);
}
async function assertProposal(f: Awaited<ReturnType<typeof fixture>>, parent: string, base = f.m0) {
  const q = await f.core.readQueue();
  expect(q.pending_proposal_base).toBe(base);
  const parsed = await git.readCommit({ fs: f.core.fs, dir: f.core.vaultDir, gitdir: f.core.gitdir, oid: q.pending_commit });
  expect(parsed.commit.parent).toEqual([parent]);
  expect(await f.core.resolveRef(`refs/obts/stale-bases/${base}`)).toBe(base);
  return q;
}

describe('client stale authoring cohorts with the real server', () => {
  it.each(['disjoint', 'overlap', 'delete'] as const)('settles a during-apply %s edit from M0, never fast-forwards over C', async (kind) => {
    const f = await fixture();
    const c = await f.remote();
    const original = f.core.stageRecoveryBundleFiles.bind(f.core);
    let injected = false;
    f.core.stageRecoveryBundleFiles = async (...args: any[]) => {
      if (!injected) {
        injected = true;
        if (kind === 'delete') await f.core.adapter.remove('note.md');
        else await f.core.adapter.write('note.md', kind === 'disjoint' ? LOCAL : 'overlapping local replacement\n');
      }
      return original(...args);
    };
    await f.core.pullAndApply(true);
    const q = await assertProposal(f, c);
    const result = await f.core.uploadQueuedCommit(q);
    if (kind === 'disjoint') {
      expect(result.status).toBe('merged');
      await f.core.pullAndApply(true);
      expect(await f.canonical()).toBe(MERGED);
      expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(MERGED);
      expect((await f.provenance()).obligations).toEqual({});
    } else {
      expect(result.status).toBe('conflicted');
      expect(await f.canonical()).toBe(REMOTE);
      const conflict = (await f.server.store.snapshot()).conflicts.find((r) => r.device_commit === q.pending_commit)!;
      expect(conflict).toMatchObject({ status: 'open', base_commit: f.m0, current_main: c });
      if (kind === 'delete') await expect(readFile(join(f.dir, 'note.md'))).rejects.toMatchObject({ code: 'ENOENT' });
      else expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe('overlapping local replacement\n');
    }
  });

  it('classifies a wrapped writer queued behind the actual raw apply write', async () => {
    let core: any;
    let queued: Promise<void> | undefined;
    vi.spyOn(NodeDataAdapter.prototype, 'writeBinary').mockImplementation(async function (this: NodeDataAdapter, path, bytes) {
      if (core && this === core.adapter && path === 'note.md' && Buffer.from(bytes).toString() === REMOTE && !queued) {
        queued = core.adapter.write('note.md', LOCAL);
      }
      return nativeWrite.call(this, path, bytes);
    });
    const f = await fixture();
    core = f.core;
    const c = await f.remote();
    await core.pullAndApply(true);
    await queued;
    const q = await assertProposal(f, c);
    expect((await core.uploadQueuedCommit(q)).status).toBe('merged');
    expect(await f.canonical()).toBe(MERGED);
  });

  it('keeps post-apply editor flushes and horizon saves stale without per-write hooks', async () => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    expect((await f.provenance()).horizons.some((h: any) => h.base === f.m0 && h.touched.includes('note.md'))).toBe(true);
    const ArtifactPlugin = createRequire(import.meta.url)('../obsidian-plugin/src/main.cjs') as any;
    f.core.plugin.app.workspace = { getLeavesOfType: () => [{ view: { file: { path: 'note.md' }, editor: { getValue: () => LOCAL } } }] };
    f.core.plugin.app.vault.read = async () => readFile(join(f.dir, 'note.md'), 'utf8');
    f.core.plugin.app.vault.modify = async (file: { path: string }, text: string) => f.core.adapter.write(file.path, text);
    f.core.plugin.flushOpenMarkdownEditorsToDisk = () => ArtifactPlugin.prototype.flushOpenMarkdownEditorsToDisk.call(f.core.plugin);
    expect(await f.core.flushEditorBuffersToDisk()).toEqual(['note.md']);
    await f.core.queueStaleCohort(c, (await f.plugin.readState()).server_device_ref);
    const q = await assertProposal(f, c);
    expect((await f.core.uploadQueuedCommit(q)).status).toBe('merged');
    expect(await f.canonical()).toBe(MERGED);
  });

  it('never writes an unreloaded pre-apply editor view back over applied server bytes', async () => {
    const f = await fixture();
    await f.remote();
    let view = BASE;
    openEditor(f, 'note.md', () => view);
    await f.core.pullAndApply(true);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(REMOTE);
    expect((await f.core.readQueue()).pending_commit).toBeFalsy();
    await markHorizonsExpired(f.core);
    expect(await f.core.flushEditorBuffersToDisk()).toEqual([]);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(REMOTE);
    view = REMOTE;
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    expect(await f.canonical()).toBe(REMOTE);
    expect((await f.core.readQueue()).pending_commit).toBeFalsy();
    expect((await f.provenance()).obligations).toEqual({});
  });

  it('still flushes an edit typed into a view that has not reloaded the applied bytes', async () => {
    const f = await fixture();
    await f.remote();
    openEditor(f, 'note.md', () => BASE);
    await f.core.pullAndApply(true);
    openEditor(f, 'note.md', () => LOCAL);
    expect(await f.core.flushEditorBuffersToDisk()).toEqual(['note.md']);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(LOCAL);
  });

  it('drains the adapter after expiry before releasing the durable horizon', async () => {
    const f = await fixture();
    await f.remote();
    await f.core.pullAndApply(true);
    await f.core.mutateStaleProvenance(async (saved: any) => { for (const h of saved.horizons) h.expiry = Date.now() - 1; });
    let release!: () => void;
    f.core.adapter.promise = new Promise<void>((resolve) => { release = resolve; });
    // The cohort captures the vault once before it parks on the adapter drain and
    // again after it. A raw write landing while the first capture is still reading
    // note.md is a legitimate "contents changed during a checkpoint" outcome, so
    // wait for that capture to finish instead of for a fixed 20 ms that a loaded
    // host does not honour.
    const capturePaths = f.core.localChangedPathsFromTree.bind(f.core);
    let signalFirstCapture!: () => void;
    const firstCapture = new Promise<void>((resolve) => { signalFirstCapture = resolve; });
    let captures = 0;
    f.core.localChangedPathsFromTree = async (...args: any[]) => {
      const result = await capturePaths(...args);
      captures += 1;
      if (captures === 1) signalFirstCapture();
      return result;
    };
    let completed = false;
    const expirePromise = f.core.queueStaleCohort((await f.plugin.readState()).local_main, f.m0).then(() => { completed = true; });
    await firstCapture;
    expect(completed).toBe(false);
    expect((await f.provenance()).horizons.length).toBeGreaterThan(0);
    const bytes = Buffer.from(LOCAL);
    await nativeWrite.call(f.core.adapter, 'note.md', bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    release();
    await expirePromise;
    expect((await f.plugin.readQueue()).pending_proposal_base).toBe(f.m0);
    expect((await f.provenance()).horizons).toEqual([]);
  });

  it('treats an edit after expiry/drain as ordinary and releases unused base pins', async () => {
    const f = await fixture();
    await f.remote();
    await f.core.pullAndApply(true);
    await expire(f.core);
    expect((await f.provenance()).horizons).toEqual([]);
    expect(await f.core.resolveRef(`refs/obts/stale-bases/${f.m0}`)).toBeNull();
    await f.core.adapter.write('note.md', 'fresh observed-C edit\n');
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    expect(await f.canonical()).toBe('fresh observed-C edit\n');
  });

  it('leaves untouched in-apply bytes out of the stale cohort and settles them sequentially', async () => {
    const f = await fixture();
    const c = await f.remote();
    const original = f.core.stageRecoveryBundleFiles.bind(f.core);
    let injected = false;
    f.core.stageRecoveryBundleFiles = async (...args: any[]) => {
      if (!injected) {
        injected = true;
        await f.core.adapter.write('note.md', LOCAL);
        await f.core.adapter.write('untouched.md', 'fresh untouched edit\n');
      }
      return original(...args);
    };
    await f.core.pullAndApply(true);
    const q = await assertProposal(f, c);
    expect((await f.core.listTreeBlobOids(q.pending_commit)).get('untouched.md')).toBe((await f.core.listTreeBlobOids(c)).get('untouched.md'));
    expect(q.changed_paths).toContain('untouched.md');
    expect((await f.core.uploadQueuedCommit(q)).status).toBe('merged');
    expect(await f.canonical('untouched.md')).toBe('unchanged\n');
    await f.core.pullAndApply(true);
    await f.plugin.syncOnce();
    expect(await f.canonical()).toBe(MERGED);
    expect(await f.canonical('untouched.md')).toBe('fresh untouched edit\n');
  });

  it('does not classify an untouched-only edit during apply as stale', async () => {
    const f = await fixture();
    await f.remote();
    const original = f.core.stageRecoveryBundleFiles.bind(f.core);
    f.core.stageRecoveryBundleFiles = async (...args: any[]) => {
      await f.core.adapter.write('untouched.md', 'ordinary\n');
      return original(...args);
    };
    await f.core.pullAndApply(true);
    expect((await f.provenance()).obligations['untouched.md']).toBeUndefined();
    expect((await f.plugin.readQueue()).pending_proposal_base).toBeNull();
    await f.plugin.syncOnce();
    expect(await f.canonical('untouched.md')).toBe('ordinary\n');
  });

  it('retains the oldest unsettled base across a later apply and newer generation', async () => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    await f.core.queueStaleCohort(c, f.m0);
    const first = await f.plugin.readQueue();
    expect((await f.core.uploadQueuedCommit(first)).status).toBe('merged');
    await f.core.adapter.write('note.md', LOCAL.replace('middle', 'second local middle'));
    await f.core.pullAndApply(true);
    const saved = await f.provenance();
    expect(saved.obligations['note.md']).toMatchObject({ base: f.m0, generation: 2 });
    expect((await f.plugin.readQueue()).pending_proposal_base).toBe(f.m0);
  });

  it('restarts with an active horizon even when wall-clock expiry passed during downtime', async () => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.mutateStaleProvenance(async (saved: any) => { for (const h of saved.horizons) h.expiry = Date.now() - 1; });
    const next = await f.restart();
    expect((await next.core.readStaleProvenance()).horizons.some((h: any) => h.expiry > Date.now())).toBe(true);
    await next.core.adapter.write('note.md', LOCAL);
    await next.core.queueStaleCohort(c, f.m0);
    expect((await next.plugin.readQueue()).pending_proposal_base).toBe(f.m0);
    expect((await next.core.uploadQueuedCommit(await next.plugin.readQueue())).status).toBe('merged');
    expect(await f.canonical()).toBe(MERGED);
  });

  it('recovers an obligation and stranded commit from durable pre-publication intent', async () => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    const update = f.core.updateQueue.bind(f.core);
    f.core.updateQueue = async () => { throw new Error('crash before queue publication'); };
    await expect(f.core.queueStaleCohort(c, f.m0)).rejects.toThrow('crash before queue');
    f.core.updateQueue = update;
    const intent = (await f.provenance()).intent;
    // Also exercise the earlier seam: ref advanced but intent.commit not saved.
    await f.core.mutateStaleProvenance(async (saved: any) => { saved.intent.commit = null; });
    const next = await f.restart();
    expect(await next.plugin.readQueue()).toMatchObject({ pending_commit: intent.commit, pending_proposal_base: f.m0 });
    expect((await next.core.uploadQueuedCommit(await next.plugin.readQueue())).status).toBe('merged');
    expect(await f.canonical()).toBe(MERGED);
  });

  it.each(['multipart', 'chunked'] as const)('restarts mid-upload with immutable M0 (%s)', async (transport) => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    await f.core.queueStaleCohort(c, f.m0);
    if (transport === 'multipart') f.core.syncCapabilities = async () => ({ capabilities: [] });
    let refMoved!: () => void;
    const moved = new Promise<void>((resolve) => { refMoved = resolve; });
    const fail = vi.spyOn(f.server.sync as any, 'mergeDeviceCommit').mockImplementationOnce(async () => { refMoved(); throw new Error('ref moved before integration'); });
    if (transport === 'chunked') f.core.pollPushTransfer = async () => { await moved; throw new Error('client stopped polling'); };
    await expect(f.core.uploadQueuedCommit(await f.plugin.readQueue())).rejects.toThrow();
    fail.mockRestore();
    if (transport === 'chunked') f.core.pollPushTransfer = Object.getPrototypeOf(f.core).pollPushTransfer;
    const queue = await f.plugin.readQueue();
    expect(await f.server.git.getRef(f.vaultId, (await f.plugin.readState()).device_ref!)).toBe(queue.pending_commit);
    if (transport === 'chunked') {
      const checkpoint = JSON.parse(await readFile(join(f.dir, '.obts', 'upload-transfer.json'), 'utf8'));
      expect(checkpoint.transfer_request.base_commit).toBe(f.m0);
      expect(checkpoint.identity).toMatch(/^[a-f0-9]{64}$/);
      // A corrupted queue base no longer dead-ends the attempt: recovery
      // reconciles the immutable checkpoint under its original authoring base.
      await f.core.writeQueue({ ...queue, pending_proposal_base: c });
      expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
      await f.core.writeQueue(queue);
    }
    const next = await f.restart();
    if (transport === 'multipart') next.core.syncCapabilities = async () => ({ capabilities: [] });
    expect((await next.plugin.readQueue()).pending_proposal_base).toBe(f.m0);
    // Chunked recovery already reconciled the immutable attempt, so the
    // repeated upload of the same target can be idempotent.
    expect(transport === 'chunked' ? ['merged', 'noop'] : ['merged'])
      .toContain((await next.core.uploadQueuedCommit(await next.plugin.readQueue())).status);
    expect(await f.canonical()).toBe(MERGED);
    const state = await next.plugin.readState();
    const operation = (await f.server.store.exportOperationHistory(f.vaultId)).find((o) =>
      o.operation_type === 'device_push' && o.device_id === state.device_id && o.target_commit === queue.pending_commit)!;
    expect(operation.proposal_base).toBe(f.m0);
  });

  it.each(['journal', 'horizon', 'obligation', 'queued', 'upload'] as const)('survives an actual SIGKILL at the %s durable seam', async (seam) => {
    const f = await fixture();
    const c = await f.remote();
    if (seam !== 'journal' && seam !== 'horizon') {
      await f.core.pullAndApply(true);
      await f.core.adapter.write('note.md', LOCAL);
    }
    if (seam === 'upload') await f.core.queueStaleCohort(c, f.m0);
    const child = fork('tests/fixtures/stale-proposal-child.mjs', [f.dir, f.url, seam], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    try {
      expect(await awaitChildSeam(child, 'Stale seam')).toMatchObject({ seam });
      const killed = new Promise((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
      child.kill('SIGKILL');
      expect(await killed).toBe('SIGKILL');
    } finally { if (child.exitCode === null) child.kill('SIGKILL'); }
    if (seam === 'journal' || seam === 'horizon') await writeFile(join(f.dir, 'note.md'), LOCAL);
    const next = await f.restart();
    if (!(await next.plugin.readQueue()).pending_commit) await next.core.queueStaleCohort(c, f.m0);
    expect((await next.plugin.readQueue()).pending_proposal_base).toBe(f.m0);
    expect((await next.core.uploadQueuedCommit(await next.plugin.readQueue())).status).toBe('merged');
    expect(await f.canonical()).toBe(MERGED);
  });

  it('retains provenance when bounded post-apply capture fails and the scan is delayed until restart', async () => {
    const f = await fixture();
    await f.remote();
    f.core.plugin.flushOpenMarkdownEditorsToDisk = async () => f.core.adapter.write('note.md', LOCAL);
    // A file that keeps changing under the tail's own reads: every attempt to
    // settle the post-apply capture sees the path move again, so the capture
    // can never prove the change and the tail must defer the scan, not publish.
    const report = f.core.reportOperationProgress.bind(f.core);
    let churning = false;
    f.core.reportOperationProgress = (label: string, point: string) => {
      if (label.startsWith('Applying (checking local edits)')) churning = true;
      if (label.startsWith('Applying (finishing)')) churning = false;
      return report(label, point);
    };
    const adapterStat = f.core.adapter.stat.bind(f.core.adapter);
    f.core.adapter.stat = async (filePath: string) => {
      if (churning && String(filePath).replace(/^\/+/u, '') === 'note.md') await f.core.adapter.write('note.md', LOCAL);
      return await adapterStat(filePath);
    };
    await f.core.pullAndApply(true);
    expect((await f.plugin.readQueue()).pending_commit).toBeNull();
    expect((await f.provenance()).obligations['note.md'].base).toBe(f.m0);
    const next = await f.restart();
    await next.plugin.syncOnce();
    expect(await f.canonical()).toBe(MERGED);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(MERGED);
  });

  it('recovers queue-before-journal-cleanup without replacing the immutable proposal', async () => {
    const f = await fixture();
    const c = await f.remote();
    const stage = f.core.stageRecoveryBundleFiles.bind(f.core);
    let injected = false;
    f.core.stageRecoveryBundleFiles = async (...args: any[]) => {
      if (!injected) { injected = true; await f.core.adapter.write('note.md', LOCAL); }
      return stage(...args);
    };
    f.core.clearApplyState = async () => { throw new Error('crash before journal cleanup'); };
    await expect(f.core.pullAndApply(true)).rejects.toThrow('crash before journal cleanup');
    const queued = await f.plugin.readQueue();
    expect(queued.pending_proposal_base).toBe(f.m0);
    const next = await f.restart();
    expect(await next.plugin.readQueue()).toMatchObject({ pending_commit: queued.pending_commit, pending_proposal_base: f.m0 });
    expect((await next.plugin.readState()).local_head).toBe(queued.pending_commit);
    expect(await next.core.resolveRef('refs/heads/local')).toBe(queued.pending_commit);
    expect((await next.core.uploadQueuedCommit(await next.plugin.readQueue())).status).toBe('merged');
    expect(await f.canonical()).toBe(MERGED);
    expect((await next.plugin.readState()).local_main).toBe(c);
  });

  it('preserves M0 through a root-policy candidate rebuild and restart', async () => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    await f.core.queueStaleCohort(c, f.m0);
    const queue = await f.plugin.readQueue();
    await f.core.adapter.write('.gitignore', 'excluded.md\n');
    const rebuilt = await f.core.rebuildQueuedCommitForRootPolicy(queue.pending_commit, await f.plugin.readState(), queue);
    expect(rebuilt.queue.pending_proposal_base).toBe(f.m0);
    expect(rebuilt.queue.pending_commit).not.toBe(queue.pending_commit);
    const next = await f.restart();
    expect((await next.plugin.readQueue()).pending_proposal_base).toBe(f.m0);
    expect((await next.core.uploadQueuedCommit(await next.plugin.readQueue())).status).toBe('merged');
    expect(await f.canonical()).toBe(MERGED);
  });

  it('journals a legacy checkpoint before replacing its queued successor', async () => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    await f.core.queueStaleCohort(c, f.m0);
    const putChunk = f.core.putPushChunk.bind(f.core);
    f.core.putPushChunk = async () => { throw new Error('offline mid-upload'); };
    await expect(f.core.uploadQueuedCommit(await f.plugin.readQueue())).rejects.toThrow('offline mid-upload');
    const checkpointPath = join(f.dir, '.obts', 'upload-transfer.json');
    const checkpoint = JSON.parse(await readFile(checkpointPath, 'utf8'));
    delete checkpoint.transfer_request.root_ignore_capability;
    delete checkpoint.transfer_request.root_ignore_oid;
    const { createHash } = await import('node:crypto');
    checkpoint.attempt_id = `xfer_${createHash('sha256').update(JSON.stringify(checkpoint.transfer_request)).digest('hex').slice(0, 32)}`;
    await writeFile(checkpointPath, JSON.stringify(checkpoint));
    const oldQueue = await f.plugin.readQueue();
    await f.core.adapter.write('note.md', 'successor local edit\n');
    const successor = await f.core.createLocalCommit('replacement successor');
    await f.core.writeQueue({ ...oldQueue, pending_commit: successor, status: 'queued_local' });
    const recovery = JSON.parse(await readFile(join(f.dir, '.obts', 'upload-recovery.json'), 'utf8'));
    expect(recovery).toMatchObject({ old_commit: oldQueue.pending_commit, successor_commit: successor });
    expect(recovery.checkpoint).toMatchObject({ target_commit: oldQueue.pending_commit });
    expect((await f.plugin.readQueue()).pending_commit).toBe(successor);
    expect(await f.core.resolveRef(`refs/obts/upload-recovery/${oldQueue.pending_commit}`)).toBe(oldQueue.pending_commit);
    f.core.putPushChunk = putChunk;
    const reconciled = await f.core.uploadQueuedCommit(await f.plugin.readQueue());
    expect(reconciled.status).toBe('merged');
    expect(await f.canonical()).toBe(MERGED);
    expect(await f.plugin.readQueue()).toMatchObject({ pending_commit: successor });
    expect(await readFile(join(f.dir, '.obts', 'upload-recovery.json'), 'utf8').catch(() => null)).toBeNull();
  });

  it('preserves M0 through an expired chunk-transfer replacement', async () => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    await f.core.queueStaleCohort(c, f.m0);
    f.core.putPushChunk = async () => { throw new Error('offline mid-upload'); };
    await expect(f.core.uploadQueuedCommit(await f.plugin.readQueue())).rejects.toThrow('offline mid-upload');
    const checkpoint = JSON.parse(await readFile(join(f.dir, '.obts', 'upload-transfer.json'), 'utf8'));
    const sessionPath = join(f.server.config.transferDir, checkpoint.transfer_id, 'session.json');
    const session = JSON.parse(await readFile(sessionPath, 'utf8'));
    session.expires_at = new Date(Date.now() - 1000).toISOString();
    await writeFile(sessionPath, JSON.stringify(session));
    const create = vi.spyOn(f.server.chunkTransfers, 'createPush');
    const next = await f.restart();
    expect((await next.core.uploadQueuedCommit(await next.plugin.readQueue())).status).toBe('merged');
    expect(create.mock.calls.at(-1)![1].base_commit).toBe(f.m0);
    expect(await f.canonical()).toBe(MERGED);
  });

  it('keeps a known-fresh C-based revert out of an older-base sticky cohort', async () => {
    const f = await fixture();
    const c = await f.remote(REMOTE, { 'untouched.md': 'observed new canonical value\n' });
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    // Capture p as stale before closing the horizon; q is still exactly C.
    await f.core.mutateStaleProvenance(async (saved: any) => { for (const h of saved.horizons) h.expiry = Date.now() - 1; });
    const captured = await f.core.localChangedPathsFromTree(await f.core.listTreeBlobOids(c), true);
    await f.core.classifyStaleSnapshot(c, captured.snapshot);
    expect((await f.provenance()).horizons).toEqual([]);
    await f.core.adapter.write('untouched.md', 'unchanged\n'); // Deliberate revert authored from observed C.
    await f.core.queueStaleCohort(c, f.m0);
    const queue = await f.plugin.readQueue();
    expect(queue.pending_proposal_base).toBe(f.m0);
    expect((await f.core.listTreeBlobOids(queue.pending_commit)).get('untouched.md')).toBe((await f.core.listTreeBlobOids(c)).get('untouched.md'));
    await f.core.uploadQueuedCommit(queue);
    expect(await f.canonical('untouched.md')).toBe('observed new canonical value\n');
    await f.core.pullAndApply(true);
    await f.plugin.syncOnce();
    expect(await f.canonical()).toBe(MERGED);
    expect(await f.canonical('untouched.md')).toBe('unchanged\n');
  });

  it('holds a late untouched edit outside an already captured immutable stale proposal', async () => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    await f.core.queueStaleCohort(c, f.m0);
    const queue = await f.plugin.readQueue();
    await f.core.adapter.write('untouched.md', 'late unreported fresh edit\n');
    expect((await f.core.listTreeBlobOids(queue.pending_commit)).get('untouched.md')).toBe((await f.core.listTreeBlobOids(c)).get('untouched.md'));
    await f.core.uploadQueuedCommit(queue);
    await f.core.pullAndApply(true);
    await f.plugin.syncOnce();
    expect(await f.canonical()).toBe(MERGED);
    expect(await f.canonical('untouched.md')).toBe('late unreported fresh edit\n');
  });

  it('fails closed on corrupt durable provenance instead of manufacturing a new base', async () => {
    const f = await fixture();
    await writeFile(join(f.dir, '.obts', 'stale-provenance.json'), '{broken');
    const next = await f.restart();
    expect((await next.plugin.readState()).last_error_code).toBe('stale_provenance_corrupt');
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(BASE);
  });

  it('leaves a legacy unbased queue item with its legacy natural-base behavior', async () => {
    const f = await fixture();
    await f.remote();
    await f.core.pullAndApply(true);
    await expire(f.core);
    await f.core.adapter.write('note.md', LOCAL);
    const commit = await f.core.createLocalCommit('legacy C-child proposal');
    await f.core.writeQueue({ pending_commit: commit, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
    const next = await f.restart();
    expect((await next.plugin.readQueue()).pending_proposal_base).toBeNull();
    expect((await next.core.uploadQueuedCommit(await next.plugin.readQueue())).status).toBe('merged');
    expect(await f.canonical()).toBe(LOCAL); // Named upgrade residual; never invent M0.
  });
});

it('protects an already captured stale cohort when new vault settings exclude its path', async () => {
  const f = await fixture();
  const c = await f.remote();
  await f.core.pullAndApply(true);
  await f.core.adapter.write('note.md', LOCAL);
  await f.core.queueStaleCohort(c, f.m0);
  const queue = await assertProposal(f, c);
  await f.core.reportDeviceStatus();
  await f.core.flushDeviceStatusReports();
  expect((await f.server.store.snapshot()).devices.find((device) => device.vault_id === f.vaultId)!.path_capabilities)
    .toMatchObject({ root_ignore: true });
  const actorUserId = (await f.server.store.snapshot()).users[0]!.user_id;
  const before = await f.server.sync.getVaultSyncSettings(f.vaultId, actorUserId);
  const input = { vaultId: f.vaultId, actorUserId, expectedMain: String(before.current_main),
    expectedRootIgnoreOid: before.root_ignore_oid as string | null, rootIgnore: 'note.md\n', metadataConflictRules: [] };
  const preview = await f.server.sync.previewVaultSyncSettings(input);
  const saved = await f.server.sync.saveVaultSyncSettings({ ...input, expectedPreviewTree: String(preview.preview_tree),
    expectedReviewFingerprint: String(preview.review_fingerprint), expectedMetadataConflictRules: before.metadata_conflict_rules });
  const main = String(saved.current_main);
  const result = await f.core.uploadQueuedCommit(queue);
  expect(result.status).toBe('conflicted');
  expect(await f.server.git.getRef(f.vaultId, 'refs/heads/main')).toBe(main);
  expect(await f.server.git.readBlobAtPathIfPresent(f.vaultId, main, 'note.md')).toBeNull();
  expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(LOCAL);
  const conflict = (await f.server.store.snapshot()).conflicts.find((entry) => entry.device_commit === queue.pending_commit)!;
  expect(conflict).toMatchObject({ status: 'open', base_commit: f.m0 });
  expect(conflict.affected_paths).toContain('note.md');
  expect(await f.core.resolveRef(`refs/obts/stale-bases/${f.m0}`)).toBe(f.m0);
  expect((await f.provenance()).intent).toMatchObject({ base: f.m0, commit: queue.pending_commit, outcome: 'conflicted' });
});

it('rebuilds preserved local bytes through the stale cohort base', async () => {
  const f = await fixture();
  const c = await f.remote();
  await f.core.adapter.write('note.md', LOCAL);
  const result = await f.core.rebuildFromServerMain();
  const q = await f.plugin.readQueue();
  expect(result.status).toBe('Ahead');
  expect(q.pending_proposal_base).toBe(f.m0);
  const commit = await git.readCommit({ fs: f.core.fs, dir: f.core.vaultDir, gitdir: f.core.gitdir, oid: q.pending_commit! });
  expect(commit.commit.parent).toEqual([c]);
  expect((await f.core.uploadQueuedCommit(q)).status).toBe('merged');
  expect(await f.canonical()).toBe(MERGED);
});

it('roll-forward retains the original touched footprint when C is already written', async () => {
  const f = await fixture();
  const c = await f.remote();
  f.core.clearApplyState = async () => { throw new Error('crash after C written'); };
  await expect(f.core.pullAndApply(true)).rejects.toThrow('crash after C');
  expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(REMOTE);
  const next = await f.restart();
  await next.core.adapter.write('note.md', LOCAL);
  await next.core.queueStaleCohort(c, f.m0);
  expect((await next.plugin.readQueue()).pending_proposal_base).toBe(f.m0);
  expect((await next.core.uploadQueuedCommit(await next.plugin.readQueue())).status).toBe('merged');
  expect(await f.canonical()).toBe(MERGED);
});

it('hands retirement over to an old-base horizon at the physical JSON publication seam', async () => {
  const f = await fixture();
  const c = await f.remote();
  await f.core.pullAndApply(true);
  await f.core.adapter.write('note.md', LOCAL);
  await f.core.mutateStaleProvenance(async (saved: any) => { for (const h of saved.horizons) h.expiry = Date.now() - 1; });
  await f.core.queueStaleCohort(c, f.m0);
  expect((await f.provenance()).horizons).toEqual([]);
  expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
  const write = f.core.fsp.writeFile.bind(f.core.fsp);
  let injected = false;
  f.core.fsp.writeFile = async (path: string, bytes: any, ...args: any[]) => {
    if (path.includes('stale-provenance.json.tmp-') && !injected) {
      const saved = JSON.parse(bytes.toString());
      if (!saved.obligations['note.md'] && !saved.intent && saved.horizons.some((h: any) => h.base === f.m0)) {
        // An old-buffer autosave admitted during the durable retirement write.
        injected = true;
        await f.core.adapter.write('note.md', LOCAL);
      }
    }
    return write(path, bytes, ...args);
  };
  await f.core.pullAndApply(true);
  expect(injected).toBe(true);
  const state = await f.plugin.readState();
  await f.core.queueStaleCohort(state.local_main, state.server_device_ref);
  const q = await f.plugin.readQueue();
  expect(q.pending_proposal_base).toBe(f.m0);
  expect((await f.core.uploadQueuedCommit(q)).status).toBe('merged');
  expect(await f.canonical()).toBe(MERGED);
});

it('settles an equal-C obligation locally and sends later observed-C edits ordinarily', async () => {
  const f = await fixture();
  const c = await f.remote();
  await f.core.pullAndApply(true);
  await f.core.adapter.write('note.md', LOCAL);
  const captured = await f.core.localChangedPathsFromTree(await f.core.listTreeBlobOids(c), true);
  await f.core.classifyStaleSnapshot(c, captured.snapshot);
  expect((await f.provenance()).obligations['note.md'].base).toBe(f.m0);
  await f.core.adapter.write('note.md', REMOTE);
  await f.core.mutateStaleProvenance(async (saved: any) => { for (const h of saved.horizons) h.expiry = Date.now() - 1; });
  expect(await f.core.queueStaleCohort(c, f.m0)).toBe(false);
  expect((await f.plugin.syncOnce()).status).toBe('Synced');
  expect((await f.provenance()).horizons).toEqual([expect.objectContaining({ base: f.m0, touched: ['note.md'] })]);
  expect((await f.provenance()).obligations).toEqual({});
  expect(await f.core.resolveRef(`refs/obts/stale-bases/${f.m0}`)).toBe(f.m0);
  await expire(f.core);
  expect((await f.provenance()).horizons).toEqual([]);
  expect(await f.core.resolveRef(`refs/obts/stale-bases/${f.m0}`)).toBeNull();
  await f.core.adapter.write('note.md', REMOTE.replace('remote', 'fresh-observed-remote'));
  expect(await f.core.queueStaleCohort(c, f.m0)).toBe(false);
  expect((await f.plugin.syncOnce()).status).toBe('Synced');
  expect(await f.canonical()).toBe(REMOTE.replace('remote', 'fresh-observed-remote'));
});

it('authors a rename continued during an own-edit upload from the accepted proposal, not its older base', async () => {
  const f = await fixture();
  const proposalText = 'proposal text\n';
  await f.core.adapter.write('note.md', proposalText);
  const p = await f.core.createLocalCommit('ordinary own-edit proposal');
  await f.core.writeQueue({ pending_commit: p, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
  const beforeRename = await f.provenance();
  expect(beforeRename.rename_pairs).toEqual([]);
  expect(beforeRename.obligations).toEqual({});
  expect(beforeRename.horizons.every((horizon: any) => horizon.touched.length === 0)).toBe(true);

  const put = f.core.putPushChunk.bind(f.core);
  let injected = false;
  f.core.putPushChunk = async (...args: any[]) => {
    if (!injected) {
      injected = true;
      await f.core.adapter.rename('note.md', 'renamed.md');
      await f.core.adapter.write('renamed.md', `${proposalText}\ncontinued formatting\n`);
      await f.plugin.client.recordLocalRenameHint('note.md', 'renamed.md');
    }
    return put(...args);
  };

  expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
  expect(await f.canonical()).toBe(proposalText);
  const pairDuringAcceptance = (await f.provenance()).rename_pairs[0];
  expect(pairDuringAcceptance).toMatchObject({ source_path: 'note.md', destination_path: 'renamed.md', base: f.m0 });
  const resumed = await f.restart();
  await resumed.core.pullAndApply(true);

  const state = await resumed.plugin.readState();
  expect(state.local_main).toBe(p);
  const afterApply = await resumed.core.readStaleProvenance();
  expect(afterApply.accepted_proposal).toBeNull();
  expect(Object.keys(afterApply.obligations).sort()).toEqual(['note.md', 'renamed.md']);
  expect.soft(afterApply.obligations['renamed.md'].base).toBe(p);
  expect(await resumed.core.queueStaleCohort(p, state.server_device_ref)).toBe(true);
  const q = await resumed.plugin.readQueue();
  expect.soft(q.pending_proposal_base).toBe(p);
  const result = await resumed.core.uploadQueuedCommit(q);
  expect.soft(result.status).toBe('merged');
  await expect(f.canonical('note.md')).rejects.toThrow();
  expect(await f.canonical('renamed.md')).toBe(`${proposalText}\ncontinued formatting\n`);
  expect(await f.core.adapter.stat('note.md')).toBeNull();
  expect(await readFile(join(f.dir, 'renamed.md'), 'utf8')).toBe(`${proposalText}\ncontinued formatting\n`);
});

describe('rename recorded during the apply of an accepted own commit', () => {
  const continued = LOCAL.replace('local', 'local continued');

  // Upload P, then start its apply and rename the note after the pre-apply
  // authoring base was chosen, before the apply moves the refs.
  async function renameDuringOwnApply(beforeApply: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void> = async () => undefined) {
    const f = await fixture();
    await f.core.adapter.write('note.md', LOCAL);
    const p = await f.core.createLocalCommit('ordinary own-edit proposal');
    await f.core.writeQueue({ pending_commit: p, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    const accepted = await f.plugin.readState();
    expect(accepted).toMatchObject({ local_head: p, server_device_ref: p, local_main: f.m0 });
    await beforeApply(f);
    const preApply = f.core.preApplyAuthoringBase.bind(f.core);
    let pairAtRecord: any;
    f.core.preApplyAuthoringBase = async (...args: any[]) => {
      const base = await preApply(...args);
      if (!pairAtRecord) {
        await f.core.adapter.rename('note.md', 'renamed.md');
        await f.core.adapter.write('renamed.md', continued);
        await f.core.recordLocalRenameHint('note.md', 'renamed.md');
        pairAtRecord = (await f.provenance()).rename_pairs[0];
      }
      return base;
    };
    await f.core.pullAndApply(true);
    expect(pairAtRecord).toMatchObject({ source_path: 'note.md', destination_path: 'renamed.md' });
    return { ...f, p, pairAtRecord };
  }

  it('takes the accepted own commit as the pair base and merges the next upload', async () => {
    const f = await renameDuringOwnApply();
    expect(f.pairAtRecord.base).toBe(f.p);
    const state = await f.plugin.readState();
    expect(state.local_main).toBe(f.p);
    expect(await f.core.queueStaleCohort(state.local_main, state.server_device_ref)).toBe(true);
    const q = await f.plugin.readQueue();
    expect(q.pending_proposal_base).toBe(f.p);
    expect((await f.core.uploadQueuedCommit(q)).status).toBe('merged');
    await expect(f.canonical('note.md')).rejects.toThrow();
    expect(await f.canonical('renamed.md')).toBe(continued);
    expect(await readFile(join(f.dir, 'renamed.md'), 'utf8')).toBe(continued);
  });

  it.each(['disjoint', 'overlap'] as const)('keeps another device\'s %s source edit made after the apply', async (kind) => {
    const f = await renameDuringOwnApply();
    const state = await f.plugin.readState();
    expect(await f.core.queueStaleCohort(state.local_main, state.server_device_ref)).toBe(true);
    const q = await f.plugin.readQueue();
    const remoteText = kind === 'disjoint' ? LOCAL.replace('first', 'remote first') : LOCAL.replace('local', 'remote local');
    const remote = await f.remote(remoteText);
    const result = await f.core.uploadQueuedCommit(q);
    expect(await readFile(join(f.dir, 'renamed.md'), 'utf8')).toBe(continued);
    if (kind === 'disjoint') {
      expect(result.status).toBe('merged');
      expect(await f.canonical('renamed.md')).toBe(LOCAL.replace('first', 'remote first').replace('local', 'local continued'));
      await expect(f.canonical('note.md')).rejects.toThrow();
    } else {
      expect(result.status).toBe('conflicted');
      expect(await f.server.git.getRef(f.vaultId, 'refs/heads/main')).toBe(remote);
      expect(await f.canonical('note.md')).toBe(remoteText);
    }
  });

  it('keeps another device\'s source edit that the running apply carries', async () => {
    const remoteText = LOCAL.replace('first', 'remote first');
    const f = await renameDuringOwnApply(async (fx) => { await fx.remote(remoteText); });
    let result: any = null;
    for (let attempt = 0; attempt < 3 && !['Synced', 'Conflict resolution needed'].includes(result?.status); attempt += 1) {
      result = await f.plugin.syncOnce();
    }
    expect(f.pairAtRecord.base).toBe(f.p);
    expect(await readFile(join(f.dir, 'renamed.md'), 'utf8')).toContain('local continued');
    if (result.status === 'Synced') {
      expect(await f.canonical('renamed.md')).toBe(LOCAL.replace('first', 'remote first').replace('local', 'local continued'));
      await expect(f.canonical('note.md')).rejects.toThrow();
    } else {
      expect(result.status).toBe('Conflict resolution needed');
      expect(await f.canonical('note.md')).toBe(remoteText);
    }
  });

  it('keeps the pre-upload main as the base while the own commit is still queued', async () => {
    const f = await fixture();
    await f.core.adapter.write('note.md', LOCAL);
    const p = await f.core.createLocalCommit('queued own-edit proposal');
    await f.core.writeQueue({ pending_commit: p, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
    await f.core.writeState({ ...await f.plugin.readState(), local_head: p });
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.core.recordLocalRenameHint('note.md', 'renamed.md');
    expect((await f.provenance()).rename_pairs[0].base).toBe(f.m0);
  });

  it('lowers the pair base to an older horizon left on the source by an OBTS write', async () => {
    const f = await fixture();
    await f.core.adapter.write('note.md', LOCAL);
    const p = await f.core.createLocalCommit('ordinary own-edit proposal');
    await f.core.writeQueue({ pending_commit: p, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    await f.core.mutateStaleProvenance(async (saved: any) => {
      saved.horizons.push({ apply_id: 'apply_rollback', base: f.m0, touched: ['note.md'], expiry: Date.now() + HORIZON_LIVE_MS });
    });
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.core.recordLocalRenameHint('note.md', 'renamed.md');
    expect((await f.provenance()).rename_pairs[0].base).toBe(f.m0);
  });
});

it.each([
  ['source obligation', (saved: any, pair: any, f: any) => { saved.obligations[pair.source_path] = { base: f.m0, generation: 0, signature: 'uncaptured' }; }],
  ['destination horizon', (saved: any, pair: any, f: any) => { saved.horizons.push({ apply_id: 'apply_test', base: f.m0, touched: [pair.destination_path], expiry: Date.now() + 60_000 }); }],
  ['held fallback', (saved: any, pair: any, f: any) => { saved.held_proposals.push({ commit: f.m0, recorded_main: f.m0, footprint: [pair.source_path, pair.destination_path], cohort: [], fallbacks: { [pair.destination_path]: f.m0 }, main: null, outcome: null }); }],
  ['stale intent capture', (saved: any, pair: any, f: any) => { saved.intent = { parent: f.m0, tree: f.m0, base: f.m0, captures: { [pair.source_path]: 0 }, rename_pairs: [], capture_id: '0123456789abcdef', commit: f.m0, outcome: null, main: null }; }],
  ['blocked successor', (saved: any, pair: any) => { pair.blocked_commit = 'a'.repeat(40); }],
  ['confirmed lineage', (saved: any, pair: any) => { pair.lineage_confirmed = true; }]
] as const)('does not rebase pending rename with overlapping %s evidence', async (_name, addEvidence) => {
  const f = await fixture();
  await f.core.adapter.write('note.md', 'accepted P bytes\n');
  const p = await f.core.createLocalCommit('ordinary proposal');
  await f.core.writeQueue({ pending_commit: p, pending_proposal_base: null, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
  await f.core.writeState({ ...await f.plugin.readState(), local_head: p });
  await f.core.adapter.rename('note.md', 'renamed.md');
  await f.plugin.client.recordLocalRenameHint('note.md', 'renamed.md');
  await f.core.mutateStaleProvenance(async (saved: any) => addEvidence(saved, saved.rename_pairs[0], f));
  expect(await f.core.preApplyAuthoringBase(await f.plugin.readState(), p)).toBe(p);
  expect((await f.provenance()).rename_pairs[0].base).toBe(f.m0);
});

it('rebases a pending rename without rebasing an unrelated older obligation', async () => {
  const f = await fixture();
  await f.core.adapter.write('note.md', 'accepted P bytes\n');
  const p = await f.core.createLocalCommit('ordinary proposal');
  await f.core.writeQueue({ pending_commit: p, pending_proposal_base: null, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
  await f.core.writeState({ ...await f.plugin.readState(), local_head: p });
  await f.core.adapter.rename('note.md', 'renamed.md');
  await f.plugin.client.recordLocalRenameHint('note.md', 'renamed.md');
  await f.core.mutateStaleProvenance(async (saved: any) => {
    saved.obligations['unrelated.md'] = { base: f.m0, generation: 0, signature: 'uncaptured' };
  });
  expect(await f.core.preApplyAuthoringBase(await f.plugin.readState(), p)).toBe(p);
  const saved = await f.provenance();
  expect(saved.rename_pairs[0].base).toBe(p);
  expect(saved.obligations['unrelated.md'].base).toBe(f.m0);
});

describe('accepted ordinary rename base boundaries', () => {
  async function pendingRename() {
    const f = await fixture();
    const proposalText = 'accepted proposal\n';
    const continuedText = `${proposalText}\ncontinued formatting\n`;
    await f.core.adapter.write('note.md', proposalText);
    const p = await f.core.createLocalCommit('ordinary rename predecessor');
    await f.core.writeQueue({ pending_commit: p, pending_proposal_base: null, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
    await f.core.writeState({ ...await f.plugin.readState(), local_head: p });
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.core.adapter.write('renamed.md', continuedText);
    await f.core.recordLocalRenameHint('note.md', 'renamed.md');
    return { ...f, p, proposalText, continuedText };
  }

  it.each(['disjoint', 'overlap'] as const)('preserves a remote %s change after promoting a rename', async (kind) => {
    const f = await pendingRename();
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    await f.core.pullAndApply(true);
    const q = await f.plugin.readQueue();
    expect(q.pending_proposal_base).toBe(f.p);
    const remoteText = kind === 'overlap' ? 'concurrent remote replacement\n' : f.proposalText;
    const remote = await f.remote(remoteText, { 'untouched.md': 'remote unrelated edit\n' });
    const result = await f.core.uploadQueuedCommit(q);
    expect(await f.canonical('untouched.md')).toBe('remote unrelated edit\n');
    expect(await readFile(join(f.dir, 'renamed.md'), 'utf8')).toBe(f.continuedText);
    if (kind === 'overlap') {
      expect(result.status).toBe('conflicted');
      expect(await f.server.git.getRef(f.vaultId, 'refs/heads/main')).toBe(remote);
      expect(await f.canonical()).toBe(remoteText);
    } else {
      expect(result.status).toBe('merged');
      expect(await f.canonical('renamed.md')).toBe(f.continuedText);
      await expect(f.canonical()).rejects.toThrow();
    }
  });

  it.each(['obligation', 'horizon', 'accepted identity', 'intent consistency'] as const)('rechecks %s introduced at the serialized mutation boundary', async (kind) => {
    const f = await pendingRename();
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    const proposal = await git.readCommit({ fs: f.core.fs, dir: f.core.vaultDir, gitdir: f.core.gitdir, oid: f.p });
    const mutate = f.core.mutateStaleProvenance.bind(f.core);
    let injected = false;
    f.core.mutateStaleProvenance = async (fn: any) => {
      if (!injected) {
        injected = true;
        await mutate(async (saved: any) => {
          if (kind === 'obligation') saved.obligations['renamed.md'] = { base: f.m0, generation: 0, signature: 'uncaptured' };
          else if (kind === 'horizon') saved.horizons.push({ apply_id: 'apply_racing', base: f.m0, touched: ['note.md'], expiry: Date.now() + HORIZON_LIVE_MS });
          else if (kind === 'accepted identity') saved.accepted_proposal = { commit: f.m0, base: null };
          else saved.intent = { parent: f.m0, tree: proposal.commit.tree, base: f.m0,
            captures: { 'untouched.md': 0 }, rename_pairs: [], commit: f.p, outcome: 'merged', main: f.p };
        });
      }
      return mutate(fn);
    };
    await f.core.preApplyAuthoringBase(await f.plugin.readState(), f.p);
    expect(injected).toBe(true);
    expect((await f.provenance()).rename_pairs[0].base).toBe(f.m0);
  });

  it('advances the pair base for a stale proposal whose target carries its endpoints', async () => {
    const f = await pendingRename();
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    await f.core.mutateStaleProvenance(async (saved: any) => { saved.accepted_proposal.base = f.m0; });
    await f.core.preApplyAuthoringBase(await f.plugin.readState(), f.p);
    expect((await f.provenance()).rename_pairs[0].base).toBe(f.p);
  });

  // R1: a live horizon on an endpoint means a save after P's capture may hold
  // bytes older than P, even at P's own recorded base.
  it.each([['at P\'s recorded base', true], ['at an independent base', false]] as const)('keeps the pair base of a stale proposal while an endpoint horizon %s is live', async (_kind, own) => {
    const f = await pendingRename();
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    const other = own ? f.m0 : await siblingCommit(f.core, f.m0);
    await f.core.mutateStaleProvenance(async (saved: any) => {
      saved.accepted_proposal.base = f.m0;
      saved.horizons.push({ apply_id: 'apply_endpoint', base: other, touched: ['note.md'], expiry: Date.now() + HORIZON_LIVE_MS });
    });
    await f.core.preApplyAuthoringBase(await f.plugin.readState(), f.p);
    expect((await f.provenance()).rename_pairs[0].base).toBe(f.m0);
  });

  it('advances an independent second pair when the first pair has an older obligation', async () => {
    const f = await pendingRename();
    await f.core.adapter.rename('untouched.md', 'second.md');
    await f.core.recordLocalRenameHint('untouched.md', 'second.md');
    await f.core.mutateStaleProvenance(async (saved: any) => {
      saved.obligations['note.md'] = { base: f.m0, generation: 0, signature: 'uncaptured' };
    });
    await f.core.preApplyAuthoringBase(await f.plugin.readState(), f.p);
    const saved = await f.provenance();
    expect(saved.rename_pairs.map((pair: any) => [pair.source_path, pair.base])).toEqual([
      ['note.md', f.m0], ['untouched.md', f.p]
    ]);
    expect(saved.obligations['note.md'].base).toBe(f.m0);
  });

  it.each(['missing identity', 'different head', 'already canonical', 'different endpoint', 'occupied destination'] as const)('retains the original rename base for %s', async (kind) => {
    const f = await pendingRename();
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    let state = await f.plugin.readState();
    let target = f.p;
    if (kind === 'missing identity') await f.core.mutateStaleProvenance(async (saved: any) => { saved.accepted_proposal = null; });
    if (kind === 'different head') state = { ...state, local_head: f.m0 };
    if (kind === 'already canonical') state = { ...state, local_main: f.p };
    if (kind === 'different endpoint') {
      // A target that differs at the pair's own source cannot rebase the pair,
      // however unrelated its other changes are.
      target = await f.remote('remote replacement of the rename source\n', { 'untouched.md': 'remote\n' });
      const pulled = await f.core.pull(state.vault_id, state.device_id, await f.core.readDeviceToken(), f.m0, 'latest', 0);
      await f.core.importPack(pulled.packfile);
    }
    if (kind === 'occupied destination') {
      // Exercise the occupied-tree guard without changing an immutable commit.
      const entry = f.core.readTreePathEntry.bind(f.core);
      f.core.readTreePathEntry = async (commit: string, path: string) =>
        entry(commit, path === 'renamed.md' ? 'untouched.md' : path);
    }
    await f.core.preApplyAuthoringBase(state, target);
    expect((await f.provenance()).rename_pairs[0].base).toBe(f.m0);
  });

  it.each(['before', 'after'] as const)('recovers a fault %s durable rename-base publication', async (seam) => {
    const f = await pendingRename();
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    const rename = f.core.fsp.rename.bind(f.core.fsp);
    let injected = false;
    f.core.fsp.rename = async (source: string, destination: string) => {
      if (!injected && destination === f.core.staleProvenancePath) {
        const candidate = JSON.parse(await f.core.fsp.readFile(source, 'utf8'));
        if (candidate.rename_pairs?.[0]?.base === f.p) {
          injected = true;
          if (seam === 'after') await rename(source, destination);
          throw new Error('rename base publication fault');
        }
      }
      return rename(source, destination);
    };
    try {
      await expect(f.core.preApplyAuthoringBase(await f.plugin.readState(), f.p)).rejects.toThrow('rename base publication fault');
    } finally {
      f.core.fsp.rename = rename;
    }
    expect(injected).toBe(true);
    const persisted = await f.provenance();
    expect(persisted.rename_pairs[0].base).toBe(seam === 'before' ? f.m0 : f.p);
    expect(await f.core.resolveRef(`refs/obts/stale-bases/${persisted.rename_pairs[0].base}`)).toBe(persisted.rename_pairs[0].base);
    const next = await f.restart();
    await next.core.pullAndApply(true);
    const q = await next.plugin.readQueue();
    expect(q.pending_proposal_base).toBe(f.p);
    expect((await next.core.uploadQueuedCommit(q)).status).toBe('merged');
    expect(await f.canonical('renamed.md')).toBe(f.continuedText);
  });

  it.each(['accepted-record', 'accepted-clear'] as const)('recovers an actual SIGKILL at %s with a pending rename', async (seam) => {
    const f = await pendingRename();
    const child = fork('tests/fixtures/stale-proposal-child.mjs', [f.dir, f.url, seam], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    try {
      expect(await awaitChildSeam(child, 'Publication seam')).toMatchObject({ seam });
      const killed = new Promise((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
      child.kill('SIGKILL');
      expect(await killed).toBe('SIGKILL');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    const next = await f.restart();
    if ((await next.plugin.readQueue()).pending_commit) await next.core.uploadQueuedCommit(await next.plugin.readQueue());
    expect((await next.core.readStaleProvenance()).accepted_proposal).toEqual({ commit: f.p, base: null });
    await next.core.pullAndApply(true);
    const q = await next.plugin.readQueue();
    expect(q.pending_proposal_base).toBe(f.p);
    expect((await next.core.uploadQueuedCommit(q)).status).toBe('merged');
    expect(await f.canonical('renamed.md')).toBe(f.continuedText);
  });
});

it.each(['fast-forward', 'disjoint-merge', 'overlap-merge'] as const)('keeps existing-note same-line continued typing on acknowledged P (%s)', async (kind) => {
  const f = await fixture();
  await f.core.adapter.write('note.md', LOCAL);
  const p = await f.core.createLocalCommit('ordinary typing proposal');
  await f.core.writeQueue({ pending_commit: p, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
  if (kind !== 'fast-forward') await f.remote();
  const put = f.core.putPushChunk.bind(f.core);
  let injected = false;
  const continued = kind === 'overlap-merge' ? LOCAL.replace('first', 'overlapping continued first') : LOCAL.replace('local', 'newer local');
  f.core.putPushChunk = async (...args: any[]) => {
    if (!injected) { injected = true; await f.core.adapter.write('note.md', continued); }
    return put(...args);
  };
  expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
  await f.core.pullAndApply(true);
  const result = await f.plugin.syncOnce();
  if (kind === 'overlap-merge') {
    expect(result.status).toBe('Conflict resolution needed');
    expect(await f.canonical()).toBe(MERGED);
  } else {
    if (result.status !== 'Synced') expect((await f.plugin.syncOnce()).status).toBe('Synced');
    const expected = kind === 'fast-forward' ? continued : REMOTE.replace('last', 'newer local');
    expect(await f.canonical()).toBe(expected);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(expected);
  }
});

it('falls back to canonical main for an already-contained P or missing accepted evidence', async () => {
  const f = await fixture();
  const state = await f.plugin.readState();
  await f.core.mutateStaleProvenance(async (saved: any) => { saved.accepted_proposal = { commit: f.m0, base: null }; });
  expect(await f.core.preApplyAuthoringBase(state, f.m0)).toBe(f.m0);
  await f.core.adapter.write('note.md', LOCAL);
  const p = await f.core.createLocalCommit('proposal with missing evidence');
  const actual = await f.plugin.readState();
  await f.core.mutateStaleProvenance(async (saved: any) => { saved.accepted_proposal = null; saved.intent = null; });
  expect(await f.core.preApplyAuthoringBase({ ...actual, server_device_ref: p, local_main: f.m0 }, p)).toBe(f.m0);
});

it('reconstructs missing stale cohort obligations from the accepted record, without rebasing to P', async () => {
  const f = await fixture(); const c = await f.remote(); await f.core.pullAndApply(true);
  await f.core.adapter.write('note.md', LOCAL); await f.core.queueStaleCohort(c, f.m0);
  const q = await f.plugin.readQueue(); await f.core.uploadQueuedCommit(q);
  await f.core.mutateStaleProvenance(async (saved: any) => { saved.obligations = {}; saved.intent = null; });
  const pulled = await f.core.pull((await f.plugin.readState()).vault_id, (await f.plugin.readState()).device_id, await f.core.readDeviceToken(), c, 'latest', 0);
  await f.core.importPack(pulled.packfile);
  const target = pulled.manifest.target_main;
  expect(await f.core.preApplyAuthoringBase(await f.plugin.readState(), target)).toBe(q.pending_commit);
  expect((await f.provenance()).obligations['note.md'].base).toBe(f.m0);
});

it('does not silently erase a held observed-C revert when main re-changes that non-cohort path', async () => {
  const f = await fixture();
  const c = await f.remote(REMOTE, { 'untouched.md': 'observed C value\n' }); await f.core.pullAndApply(true);
  await f.core.adapter.write('note.md', LOCAL);
  await expire(f.core);
  await f.core.adapter.write('untouched.md', 'unchanged\n');
  await f.core.queueStaleCohort(c, f.m0);
  await f.remote(REMOTE, { 'untouched.md': 'second remote value\n' });
  await f.core.uploadQueuedCommit(await f.plugin.readQueue()); await f.core.pullAndApply(true);
  const result = await f.plugin.syncOnce();
  expect(result.status).toBe('Conflict resolution needed');
  expect(await f.canonical('untouched.md')).toBe('second remote value\n');
  expect(await readFile(join(f.dir, 'untouched.md'), 'utf8')).toBe('unchanged\n');
});

it('keeps continued typing on an inherited path P-based after a stale cohort acknowledgment', async () => {
  const f = await fixture(); const c = await f.remote(REMOTE, { 'untouched.md': 'accepted inherited value\n' });
  await f.core.pullAndApply(true); await f.core.adapter.write('note.md', LOCAL); await expire(f.core);
  await f.core.queueStaleCohort(c, f.m0);
  await f.core.adapter.write('untouched.md', 'continued inherited typing\n');
  await f.core.uploadQueuedCommit(await f.plugin.readQueue()); await f.core.pullAndApply(true);
  for (let i = 0; i < 3; i++) { if ((await f.plugin.syncOnce()).status === 'Synced') break; }
  expect(await f.canonical('untouched.md')).toBe('continued inherited typing\n');
  expect(await f.canonical()).toBe(MERGED);
});

it.each([
  { horizons: [null] }, { horizons: ['wrong'] }, { obligations: { 'note.md': null } },
  { obligations: { 'note.md': [] } }, { intent: { base: 'a'.repeat(40) } },
  { accepted_proposal: { commit: 'a'.repeat(40), base: 2 } }
])('surfaces nested corrupt evidence through recovery status: %j', async (invalid) => {
  const f = await fixture();
  await writeFile(join(f.dir, '.obts', 'stale-provenance.json'), JSON.stringify({ version: 2, horizons: [], obligations: {}, intent: null, accepted_proposal: null, ...invalid }));
  const next = await f.restart();
  expect((await next.plugin.readState()).last_error_code).toBe('stale_provenance_corrupt');
  await expect(next.core.readStaleProvenance()).rejects.toMatchObject({ code: 'stale_provenance_corrupt' });
});

it('preserves corrupt provenance evidence in a verified recovery bundle and repairs through the oldest protected base', async () => {
  const f = await fixture(); await expire(f.core); const c = await f.remote(); await f.core.pullAndApply(true);
  await f.core.adapter.write('note.md', LOCAL);
  const corrupt = JSON.stringify({ version: 2, horizons: [], obligations: { 'note.md': null }, intent: null });
  await writeFile(join(f.dir, '.obts', 'stale-provenance.json'), corrupt);
  const next = await f.restart();
  expect((await next.core.rebuildFromServerMain()).status).toBe('Ahead');
  expect((await next.plugin.readQueue()).pending_proposal_base).toBe(f.m0);
  const { readdir } = await import('node:fs/promises');
  let found = false;
  for (const bundle of await readdir(join(f.dir, '.obts', 'recovery'))) {
    try {
      if (await readFile(join(f.dir, '.obts', 'recovery', bundle, 'journal', 'stale-provenance.json'), 'utf8') === corrupt) {
        const { createHash } = await import('node:crypto');
        const checksums = await readFile(join(f.dir, '.obts', 'recovery', bundle, 'checksums.sha256'), 'utf8');
        expect(checksums).toContain(`${createHash('sha256').update(corrupt).digest('hex')}  journal/stale-provenance.json`);
        found = true;
      }
    } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  }
  expect(found).toBe(true);
  expect((await next.core.uploadQueuedCommit(await next.plugin.readQueue())).status).toBe('merged');
  expect(await f.canonical()).toBe(MERGED);
});


it.each(['replacement-intent', 'replacement-ref', 'accepted-record', 'accepted-clear'] as const)('recovers an actual SIGKILL at %s without changing the cohort base', async (seam) => {
  const f = await fixture(); await expire(f.core); const c = await f.remote(); await f.core.pullAndApply(true);
  await f.core.adapter.write('note.md', LOCAL); await f.core.queueStaleCohort(c, f.m0);
  const before = await f.plugin.readQueue();
  if (seam.startsWith('replacement')) await f.core.adapter.write('.gitignore', 'excluded.md\n');
  const child = fork('tests/fixtures/stale-proposal-child.mjs', [f.dir, f.url, seam], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  try {
    expect(await awaitChildSeam(child, 'Publication seam')).toMatchObject({ seam });
    const killed = new Promise((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
    child.kill('SIGKILL'); expect(await killed).toBe('SIGKILL');
  } finally { if (child.exitCode === null) child.kill('SIGKILL'); }
  const next = await f.restart();
  if (seam.startsWith('replacement')) {
    const queue = await next.plugin.readQueue();
    expect(queue.pending_commit).not.toBe(before.pending_commit);
    expect(queue.pending_proposal_base).toBe(f.m0);
    expect(await next.core.resolveRef('refs/heads/local')).toBe(queue.pending_commit);
    expect((await next.core.readStaleProvenance()).intent.commit).toBe(queue.pending_commit);
    expect((await next.core.uploadQueuedCommit(queue)).status).toBe('merged');
  } else {
    if ((await next.plugin.readQueue()).pending_commit) await next.core.uploadQueuedCommit(await next.plugin.readQueue());
    const accepted = (await next.core.readStaleProvenance()).accepted_proposal;
    expect(accepted).toEqual({ commit: before.pending_commit, base: f.m0 });
    next.core.plugin.flushOpenMarkdownEditorsToDisk = async () => next.core.adapter.write('note.md', LOCAL); // Old buffer after result writes.
    await next.core.pullAndApply(true);
    await next.core.adapter.write('note.md', LOCAL);
    const state = await next.plugin.readState();
    await next.core.queueStaleCohort(state.local_main, state.server_device_ref);
    const queue = await next.plugin.readQueue();
    expect(queue.pending_proposal_base).toBe(f.m0);
    expect((await next.core.uploadQueuedCommit(queue)).status).toBe('merged');
  }
  expect(await f.canonical()).toBe(MERGED);
});

it.each(['folder-delete', 'file-split'] as const)('settles an in-horizon %s tombstone and its held fresh work without waiting', async (kind) => {
  const f = await fixture(); await expire(f.core);
  await f.core.adapter.mkdir('folder');
  await f.core.adapter.write('folder/note.md', 'folder bytes\n');
  expect((await f.plugin.syncOnce()).status).toBe('Synced');
  const otherDir = join(f.root, 'other'); await mkdir(otherDir);
  const other = new ObtsPluginClient(otherDir, { serverUrl: f.url, deviceName: 'directory-author' });
  const connection = await other.startOnboarding('fixture');
  expect((await f.server.app.inject({ method: 'POST', url: `/api/v1/connections/${connection.connection_id}/approve`, headers: f.headers,
    payload: { selection: 'existing_vault', vault_id: f.vaultId } })).statusCode).toBe(200);
  const analysis = await other.analyzeOnboarding(connection.connection_id, connection.connection_secret);
  await other.finishOnboarding({ connectionId: connection.connection_id, secret: connection.connection_secret, analysis, mode: 'use_server' });
  await mkdir(join(otherDir, 'folder', 'empty'));
  expect((await other.syncOnce()).status).toBe('Synced');
  expect((await f.plugin.syncOnce()).status).toBe('Synced');
  expect((await f.provenance()).horizons.some((h: any) => h.touched.some((p: string) => p === 'folder' || p.startsWith('folder/')))).toBe(true);
  await f.core.adapter.rmdir('folder', true);
  if (kind === 'file-split') await f.core.adapter.remove('untouched.md');
  else await f.core.adapter.write('untouched.md', 'fresh retained edit\n');
  expect((await f.plugin.syncOnce()).status).toBe('Ahead');
  expect((await f.plugin.syncOnce()).status).toBe('Checking');
  expect((await f.plugin.syncOnce()).status).toBe('Synced');
  const main = (await f.server.git.getRef(f.vaultId, 'refs/heads/main'))!;
  const files = await f.server.git.listTreePaths(f.vaultId, main);
  expect(files).not.toContain('folder/note.md');
  await expect(readFile(join(f.dir, 'folder', 'note.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  if (kind === 'file-split') {
    expect(files).not.toContain('untouched.md');
    await expect(readFile(join(f.dir, 'untouched.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  } else {
    expect(await f.canonical('untouched.md')).toBe('fresh retained edit\n');
    expect(await readFile(join(f.dir, 'untouched.md'), 'utf8')).toBe('fresh retained edit\n');
  }
  expect((await f.plugin.readQueue()).pending_commit).toBeNull();
  expect((await f.server.store.snapshot()).conflicts).toEqual([]);
});

it.each([false, true])('repairs corrupt evidence around immutable queued P/base and retains later disk work (later edit=%s)', async (laterEdit) => {
  const f = await fixture(); await expire(f.core); const c = await f.remote(); await f.core.pullAndApply(true);
  await f.core.adapter.write('note.md', LOCAL); await f.core.queueStaleCohort(c, f.m0);
  const original = await f.plugin.readQueue();
  const latest = LOCAL.replace('unchanged middle', 'later local middle');
  if (laterEdit) await f.core.adapter.write('note.md', latest);
  const corrupt = JSON.stringify({ version: 2, horizons: [null], obligations: {}, intent: null });
  await writeFile(join(f.dir, '.obts', 'stale-provenance.json'), corrupt);
  const next = await f.restart();
  expect((await next.core.rebuildFromServerMain()).status).toBe('Ahead');
  const repaired = await next.plugin.readQueue();
  expect(repaired.pending_commit).toBe(original.pending_commit);
  expect(repaired.pending_proposal_base).toBe(original.pending_proposal_base);
  const evidence = await next.core.readStaleProvenance();
  expect(evidence.intent.commit).toBe(original.pending_commit);
  expect(evidence.intent.captures['note.md']).toBe(0);
  expect(evidence.obligations['note.md'].generation).toBeGreaterThanOrEqual(laterEdit ? 1 : 0);
  expect((await next.core.uploadQueuedCommit(repaired)).status).toBe('merged');
  expect(await f.canonical()).toBe(MERGED);
  await next.core.pullAndApply(true);
  if (laterEdit) {
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(latest);
    const followup = await next.plugin.readQueue();
    expect(followup.pending_commit).not.toBe(original.pending_commit);
    expect(followup.pending_proposal_base).toBe(f.m0);
    expect((await next.core.uploadQueuedCommit(followup)).status).toBe('merged');
    expect(await f.canonical()).toBe(MERGED.replace('unchanged middle', 'later local middle'));
  }
});

it('blocks corrupt-evidence repair when the queued base object is missing, without discarding evidence', async () => {
  const f = await fixture(); await expire(f.core); const c = await f.remote(); await f.core.pullAndApply(true);
  await f.core.adapter.write('note.md', LOCAL); await f.core.queueStaleCohort(c, f.m0);
  const queue = await f.plugin.readQueue();
  await f.core.writeQueue({ ...queue, pending_proposal_base: 'f'.repeat(40) });
  const corrupt = JSON.stringify({ version: 2, horizons: [], obligations: { 'note.md': null }, intent: null });
  await writeFile(join(f.dir, '.obts', 'stale-provenance.json'), corrupt);
  const next = await f.restart();
  await expect(next.core.rebuildFromServerMain()).rejects.toMatchObject({ code: 'stale_base_missing' });
  expect(await readFile(join(f.dir, '.obts', 'stale-provenance.json'), 'utf8')).toBe(corrupt);
  expect((await next.plugin.readQueue()).pending_commit).toBe(queue.pending_commit);
  const { readdir } = await import('node:fs/promises');
  const copies = await Promise.all((await readdir(join(f.dir, '.obts', 'recovery'))).map(async (bundle) => {
    try { return await readFile(join(f.dir, '.obts', 'recovery', bundle, 'journal', 'stale-provenance.json'), 'utf8'); }
    catch (error: any) { if (error.code !== 'ENOENT') throw error; return null; }
  }));
  expect(copies).toContain(corrupt);
  expect(await f.canonical()).toBe(REMOTE);
});

it('uses canonical main when the accepted record is ambiguous or no longer owns local head', async () => {
  const f = await fixture(); await f.core.adapter.write('note.md', LOCAL);
  const p = await f.core.createLocalCommit('ambiguous accepted identity');
  const parsed = (await git.readCommit({ fs: f.core.fs, dir: f.dir, gitdir: f.core.gitdir, oid: p })).commit;
  await f.core.mutateStaleProvenance(async (saved: any) => {
    saved.accepted_proposal = { commit: p, base: null };
    saved.intent = { commit: p, tree: parsed.tree, parent: parsed.parent[0], base: f.m0, captures: {}, outcome: null, main: null };
  });
  const state = await f.plugin.readState();
  expect(await f.core.preApplyAuthoringBase(state, p)).toBe(f.m0);
  await f.core.mutateStaleProvenance(async (saved: any) => { saved.intent = null; });
  expect(await f.core.preApplyAuthoringBase({ ...state, local_head: f.m0 }, p)).toBe(f.m0);
});

it.each(['outcome', 'main', 'captures', 'replacement'] as const)('rejects a wrong-shaped terminal intent %s without a raw parser exception', async (field) => {
  const f = await fixture(); const c = await f.remote(); await f.core.pullAndApply(true);
  await f.core.adapter.write('note.md', LOCAL); await f.core.queueStaleCohort(c, f.m0);
  const saved = await f.provenance(); saved.intent[field] = field === 'outcome' ? {} : null;
  if (field === 'main') { saved.intent.outcome = 'merged'; saved.intent.main = 123; }
  await writeFile(join(f.dir, '.obts', 'stale-provenance.json'), JSON.stringify(saved));
  const next = await f.restart();
  expect((await next.plugin.readState()).last_error_code).toBe('stale_provenance_corrupt');
});

// OBTS-SYNC-RENAME-001: a destination folder that P and its target do not
// contain yet is free, not a hierarchy issue, so the pair still advances to P.
describe('rename or move into a folder the accepted own commit does not contain', () => {
  const continued = LOCAL.replace('local', 'local continued');

  // The single-writer torture seeds: the move is recorded while the device's
  // own ordinary commit P uploads, and the server merges P with another
  // device's unrelated change, so the target is a merge that carries P's source.
  async function moveWhileOwnCommitUploads(destination: string, alsoInP: Record<string, string> = {}, remoteSource = BASE, typed = continued) {
    const f = await fixture();
    await f.core.adapter.write('note.md', LOCAL);
    for (const [path, text] of Object.entries(alsoInP)) await f.core.adapter.write(path, text);
    const p = await f.core.createLocalCommit('ordinary proposal before the move');
    await f.core.writeQueue({ pending_commit: p, pending_proposal_base: null, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
    await f.core.writeState({ ...await f.plugin.readState(), local_head: p });
    await f.core.adapter.rename('note.md', destination);
    await f.core.adapter.write(destination, typed);
    await f.core.recordLocalRenameHint('note.md', destination);
    expect((await f.provenance()).rename_pairs[0]).toMatchObject({ source_path: 'note.md', destination_path: destination, base: f.m0 });
    await f.remote(remoteSource, { 'untouched.md': 'remote unrelated edit\n' });
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    return { ...f, p };
  }

  // Rule 2 control: another device's change to the source after the pair base
  // differs from P in the target, so the pair keeps its base and the change
  // ends in a merge or a protected conflict, never in silent loss.
  it('keeps another device\'s change to the source that the target carries', async () => {
    const remoteText = BASE.replace('first', 'remote first');
    const f = await moveWhileOwnCommitUploads('folder/note.md', {}, remoteText);
    const target = await f.server.git.getRef(f.vaultId, 'refs/heads/main');
    await f.core.pullAndApply(true);
    expect((await f.plugin.readState()).local_main).toBe(target);
    const q = await f.plugin.readQueue();
    expect(q.pending_proposal_base).toBe(f.m0);
    const result = await f.core.uploadQueuedCommit(q);
    expect(await readFile(join(f.dir, 'folder/note.md'), 'utf8')).toBe(continued);
    if (result.status === 'merged') {
      expect(await f.canonical('folder/note.md')).toBe(LOCAL.replace('first', 'remote first').replace('local', 'local continued'));
      await expect(f.canonical('note.md')).rejects.toThrow();
    } else {
      expect(result.status).toBe('conflicted');
      expect(await f.server.git.getRef(f.vaultId, 'refs/heads/main')).toBe(target);
      expect(await f.canonical()).toBe(LOCAL.replace('first', 'remote first'));
    }
  });

  // OBTS-SYNC-RENAME-001: the pair that preApply kept at K, because the target
  // carries another device's change to the source, is captured at K. The apply
  // of the target left an obligation on the source at its newer pre-apply base
  // P; the proposal does not take it, and the frozen pair carries the
  // proposal's base, so the device reads back the intent it wrote.
  const REMOTE_FIRST = BASE.replace('first', 'remote first');
  const TARGET_NOTE = LOCAL.replace('first', 'remote first');
  const destinations = [['a rename in the same folder', 'renamed.md'], ['a move into a new folder', 'folder/note.md']] as const;
  const openConflicts = async (f: Awaited<ReturnType<typeof fixture>>) =>
    (await f.server.store.snapshot()).conflicts.filter((r) => r.status === 'open');

  async function captureKeptPair(destination: string, typed: string) {
    const f = await moveWhileOwnCommitUploads(destination, {}, REMOTE_FIRST, typed);
    const target = await f.server.git.getRef(f.vaultId, 'refs/heads/main');
    await f.core.pullAndApply(true);
    expect((await f.plugin.readState()).local_main).toBe(target);
    expect((await f.provenance()).intent).toMatchObject({ base: f.m0, outcome: null,
      rename_pairs: [{ source_path: 'note.md', destination_path: destination, base: f.m0 }] });
    expect(await f.plugin.readQueue()).toMatchObject({ pending_proposal_base: f.m0,
      pending_rename_pairs: [{ source_path: 'note.md', destination_path: destination }] });
    return { ...f, target };
  }

  async function syncUntilSettled(f: Awaited<ReturnType<typeof fixture>>) {
    let status = '';
    for (let attempt = 0; attempt < 6 && !['Synced', 'Conflict resolution needed'].includes(status); attempt += 1) {
      await markHorizonsExpired(f.core);
      status = (await f.plugin.syncOnce()).status;
    }
    return status;
  }

  // Once the outcome settled, an edit is ordinary work on main: no stale
  // evidence on the note, no stale cohort, Synced without a conflict.
  async function expectNextEditOrdinary(f: Awaited<ReturnType<typeof captureKeptPair>>, path: string) {
    expect(await syncUntilSettled(f)).toBe('Synced');
    expect((await f.provenance()).obligations).toEqual({});
    expect((await f.provenance()).rename_pairs).toEqual([]);
    const edited = `${await readFile(join(f.dir, path), 'utf8')}next edit\n`;
    await f.core.adapter.write(path, edited);
    await f.plugin.recordLocalChangeHint([path]);
    const state = await f.plugin.readState();
    await f.core.queueStaleCohort(state.local_main, state.server_device_ref);
    expect((await f.plugin.readQueue()).pending_commit).toBeNull();
    expect(await syncUntilSettled(f)).toBe('Synced');
    expect(await f.canonical(path)).toBe(edited);
    expect(await openConflicts(f)).toEqual([]);
    expect((await f.plugin.readState()).last_error_code).toBeNull();
  }

  it.each(destinations)('merges another device\'s change on another line with %s and the text typed after it', async (_kind, destination) => {
    const typed = LOCAL.replace('unchanged middle', 'unchanged middle typed');
    const f = await captureKeptPair(destination, typed);
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    const merged = TARGET_NOTE.replace('unchanged middle', 'unchanged middle typed');
    expect(await f.canonical(destination)).toBe(merged);
    await expect(f.canonical('note.md')).rejects.toThrow();
    expect(await f.canonical('untouched.md')).toBe('remote unrelated edit\n');
    expect(await openConflicts(f)).toEqual([]);
    await f.core.pullAndApply(true);
    expect(await readFile(join(f.dir, destination), 'utf8')).toBe(merged);
    await expectNextEditOrdinary(f, destination);
  });

  it.each(destinations.flatMap(([kind, destination]) =>
    (['keep_server', 'use_device'] as const).map((choice) => [kind, choice, destination] as const)))(
    'keeps another device\'s change on the same line in one protected conflict with %s, resolved %s', async (_kind, choice, destination) => {
      const typed = LOCAL.replace('first', 'typed first');
      const f = await captureKeptPair(destination, typed);
      expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('conflicted');
      expect(await f.server.git.getRef(f.vaultId, 'refs/heads/main')).toBe(f.target);
      expect(await f.canonical()).toBe(TARGET_NOTE);
      expect(await readFile(join(f.dir, destination), 'utf8')).toBe(typed);
      const [conflict, ...others] = await openConflicts(f);
      expect(others).toEqual([]);
      expect(conflict!.base_commit).toBe(f.m0);
      const review = await f.server.app.inject({ method: 'GET', headers: f.headers,
        url: `/api/v1/vaults/${f.vaultId}/conflicts/${conflict!.conflict_id}` });
      expect((await f.server.app.inject({ method: 'POST', headers: f.headers,
        url: `/api/v1/vaults/${f.vaultId}/conflicts/${conflict!.conflict_id}/resolve`,
        payload: { expected_main: review.json().conflict.expected_main, resolution_kind: choice } })).statusCode).toBe(200);
      await f.plugin.pollRemoteEventsAndApply();
      expect(await syncUntilSettled(f)).toBe('Synced');
      expect(await openConflicts(f)).toEqual([]);
      if (choice === 'keep_server') {
        // OBTS-SYNC-ACK-001: the device's files still equal the conflicted
        // proposal's entries, so they take the kept server state; the
        // device's text stays in the conflict record.
        expect(await f.canonical()).toBe(TARGET_NOTE);
        await expect(f.canonical(destination)).rejects.toThrow();
        expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(TARGET_NOTE);
        await expect(readFile(join(f.dir, destination))).rejects.toMatchObject({ code: 'ENOENT' });
        expect((await f.server.git.readBlobAtPath(f.vaultId, conflict!.device_commit, destination)).toString()).toBe(typed);
        await expectNextEditOrdinary(f, 'note.md');
      } else {
        expect(await f.canonical(destination)).toBe(typed);
        await expect(f.canonical('note.md')).rejects.toThrow();
        expect(await readFile(join(f.dir, destination), 'utf8')).toBe(typed);
        await expectNextEditOrdinary(f, destination);
      }
    });

  it('captures the kept pair at its base across a restart before the upload', async () => {
    const typed = LOCAL.replace('unchanged middle', 'unchanged middle typed');
    const f = await captureKeptPair('folder/note.md', typed);
    const next = await f.restart();
    expect((await next.plugin.readState()).last_error_code).toBeNull();
    const q = await next.plugin.readQueue();
    expect(q.pending_proposal_base).toBe(f.m0);
    expect((await next.core.uploadQueuedCommit(q)).status).toBe('merged');
    expect(await f.canonical('folder/note.md')).toBe(TARGET_NOTE.replace('unchanged middle', 'unchanged middle typed'));
    await next.core.pullAndApply(true);
    expect((await next.plugin.syncOnce()).status).toBe('Synced');
    expect(await openConflicts(f)).toEqual([]);
  });

  // OBTS-SYNC-RENAME-001: a frozen proposal has one base. A pending pair whose
  // base is newer than its endpoints' obligations is frozen at the proposal's
  // older base, never with its own.
  it('freezes a pair recorded at a newer base than its endpoints\' obligations at the proposal\'s base', async () => {
    const f = await fixture();
    // Another device's change to the note keeps OBTS-SYNC-OWN-001 from claiming main.
    const c = await f.remote(REMOTE_FIRST);
    await f.core.pullAndApply(true);
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.core.recordLocalRenameHint('note.md', 'renamed.md');
    await f.core.mutateStaleProvenance(async (saved: any) => {
      saved.rename_pairs[0].base = c;
      for (const p of ['note.md', 'renamed.md']) saved.obligations[p] = { base: f.m0, generation: 0, signature: 'uncaptured' };
    });
    expect(await f.core.queueStaleCohort(c, (await f.plugin.readState()).server_device_ref)).toBe(true);
    expect((await f.provenance()).intent).toMatchObject({ base: f.m0,
      rename_pairs: [{ source_path: 'note.md', destination_path: 'renamed.md', base: f.m0 }] });
    const q = await f.plugin.readQueue();
    expect(q.pending_proposal_base).toBe(f.m0);
    expect((await f.core.uploadQueuedCommit(q)).status).toBe('merged');
    expect(await f.canonical('renamed.md')).toBe(REMOTE_FIRST);
    await expect(f.canonical('note.md')).rejects.toThrow();
  });

  it.each([
    ['a move', 'folder/note.md'],
    ['a rename and a move', 'folder/renamed.md'],
    ['a move two folders deep', 'folder/sub/note.md']
  ] as const)('advances the pair base and merges %s recorded while the own commit uploads', async (_kind, destination) => {
    const f = await moveWhileOwnCommitUploads(destination);
    await f.core.pullAndApply(true);
    expect((await f.provenance()).rename_pairs).toEqual([]);
    const q = await f.plugin.readQueue();
    // OBTS-SYNC-OWN-001: only P's unchanged integration lies between P and
    // local_main on the pair's paths, so the proposal claims local_main.
    const localMain = (await f.plugin.readState()).local_main;
    const result = await f.core.uploadQueuedCommit(q);
    expect({ base: q.pending_proposal_base, status: result.status }).toEqual({ base: localMain, status: 'merged' });
    expect(await f.canonical(destination)).toBe(continued);
    await expect(f.canonical('note.md')).rejects.toThrow();
    expect(await f.canonical('untouched.md')).toBe('remote unrelated edit\n');
    expect(await readFile(join(f.dir, destination), 'utf8')).toBe(continued);
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
  });

  it('advances the pair base in the pre-apply upgrade, not only through a later capture', async () => {
    const f = await moveWhileOwnCommitUploads('folder/note.md');
    const target = await f.server.git.getRef(f.vaultId, 'refs/heads/main');
    const pulled = await f.core.pull((await f.plugin.readState()).vault_id, (await f.plugin.readState()).device_id,
      await f.core.readDeviceToken(), f.m0, 'latest', 0);
    await f.core.importPack(pulled.packfile);
    expect(await f.core.preApplyAuthoringBase(await f.plugin.readState(), target)).toBe(f.p);
    expect((await f.provenance()).rename_pairs[0].base).toBe(f.p);
  });

  it('keeps the pair base when P has a folder whose name differs from the destination folder only by case', async () => {
    const f = await moveWhileOwnCommitUploads('folder/note.md', { 'Folder/other.md': 'other\n' });
    expect(await f.core.preApplyAuthoringBase(await f.plugin.readState(), f.p)).toBe(f.p);
    expect((await f.provenance()).rename_pairs[0].base).toBe(f.m0);
  });

  it('keeps the pair base when P has a file where the destination folder would be', async () => {
    const f = await moveWhileOwnCommitUploads('folder/note.md');
    const entry = f.core.readTreePathEntry.bind(f.core);
    // Exercise the hierarchy guard without changing an immutable commit.
    f.core.readTreePathEntry = async (commit: string, path: string) =>
      entry(commit, path === 'folder/note.md' ? 'untouched.md/note.md' : path);
    expect(await f.core.preApplyAuthoringBase(await f.plugin.readState(), f.p)).toBe(f.p);
    expect((await f.provenance()).rename_pairs[0].base).toBe(f.m0);
  });

  it('keeps the pair base while a horizon an apply left on the source is live', async () => {
    const f = await moveWhileOwnCommitUploads('folder/note.md');
    await f.core.mutateStaleProvenance(async (saved: any) => {
      saved.horizons.push({ apply_id: 'apply_source', base: f.m0, touched: ['note.md'], expiry: Date.now() + HORIZON_LIVE_MS });
    });
    await f.core.preApplyAuthoringBase(await f.plugin.readState(), f.p);
    expect((await f.provenance()).rename_pairs[0].base).toBe(f.m0);
  });

  // Rule 2 control: another device's change to the source after the pair base
  // ends in a merge or a protected conflict, never in silent loss.
  it.each(['disjoint', 'overlap'] as const)('keeps another device\'s %s source edit made after the own commit was applied', async (kind) => {
    const f = await moveWhileOwnCommitUploads('folder/note.md');
    await f.core.pullAndApply(true);
    const q = await f.plugin.readQueue();
    // OBTS-SYNC-OWN-001: the pair claims local_main, P's unchanged integration.
    expect(q.pending_proposal_base).toBe((await f.plugin.readState()).local_main);
    const remoteText = kind === 'disjoint' ? LOCAL.replace('first', 'remote first') : LOCAL.replace('local', 'remote local');
    const remote = await f.remote(remoteText);
    const result = await f.core.uploadQueuedCommit(q);
    expect(await readFile(join(f.dir, 'folder/note.md'), 'utf8')).toBe(continued);
    if (kind === 'disjoint') {
      expect(result.status).toBe('merged');
      expect(await f.canonical('folder/note.md')).toBe(LOCAL.replace('first', 'remote first').replace('local', 'local continued'));
      await expect(f.canonical('note.md')).rejects.toThrow();
    } else {
      expect(result.status).toBe('conflicted');
      expect(await f.server.git.getRef(f.vaultId, 'refs/heads/main')).toBe(remote);
      expect(await f.canonical()).toBe(remoteText);
    }
  });

  // Rule 2 control: an editor that still shows the pre-apply bytes saves them
  // after an apply wrote the note; moved into a new folder, they are still
  // proposed at the pre-apply base, so the applied change is not overwritten.
  it('still proposes a stale editor save moved into a new folder at the pre-apply base', async () => {
    const f = await fixture();
    const remote = await f.remote();
    await f.core.pullAndApply(true);
    const stale = BASE.replace('last', 'typed in a stale view');
    await f.core.adapter.write('note.md', stale);
    await f.core.adapter.rename('note.md', 'folder/note.md');
    await f.core.recordLocalRenameHint('note.md', 'folder/note.md');
    expect((await f.provenance()).rename_pairs[0].base).toBe(f.m0);
    await expire(f.core);
    const q = await f.plugin.readQueue();
    expect(q.pending_proposal_base).toBe(f.m0);
    const result = await f.core.uploadQueuedCommit(q);
    expect(await readFile(join(f.dir, 'folder/note.md'), 'utf8')).toBe(stale);
    if (result.status === 'merged') {
      expect(await f.canonical('folder/note.md')).toBe(REMOTE.replace('last', 'typed in a stale view'));
      await expect(f.canonical('note.md')).rejects.toThrow();
    } else {
      expect(result.status).toBe('conflicted');
      expect(await f.server.git.getRef(f.vaultId, 'refs/heads/main')).toBe(remote);
      expect(await f.canonical()).toBe(REMOTE);
    }
  });
});

// OBTS-SYNC-RENAME-001: a successor rename collapses the pending pair A->B,
// recorded at local_main while the own commit P uploaded, into A->C. The
// collapsed pair keeps A, its base and its events, so it is the same pair and
// advances to P under the same guards on A, B and C.
describe('a second rename that collapses a pending pair while the apply of the accepted own commit starts', () => {
  const continued = LOCAL.replace('local', 'local continued');

  // The single-writer torture seed 528: the first rename is recorded while P
  // waits to upload; the second one while P's apply starts, either before the
  // pre-apply upgrade or after it read the pair and before it advanced it.
  async function renameTwiceAroundOwnUpload(when: 'before' | 'during', alsoDuring: (f: any) => Promise<void> = async () => undefined) {
    const f = await fixture();
    await f.core.adapter.write('note.md', LOCAL);
    const p = await f.core.createLocalCommit('ordinary proposal before the renames');
    await f.core.writeQueue({ pending_commit: p, pending_proposal_base: null, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
    await f.core.writeState({ ...await f.plugin.readState(), local_head: p });
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.core.recordLocalRenameHint('note.md', 'renamed.md');
    expect((await f.provenance()).rename_pairs[0]).toMatchObject({ source_path: 'note.md', destination_path: 'renamed.md', base: f.m0 });
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    const fx = { ...f, p };
    const second = async () => {
      await f.core.adapter.rename('renamed.md', 'final.md');
      await f.core.adapter.write('final.md', continued);
      await f.core.recordLocalRenameHint('renamed.md', 'final.md');
      await alsoDuring(fx);
    };
    if (when === 'before') await second();
    else {
      const carried = f.core.acceptedRenamePairCarried.bind(f.core);
      let injected = false;
      f.core.acceptedRenamePairCarried = async (...args: any[]) => {
        const result = await carried(...args);
        if (!injected) { injected = true; await second(); }
        return result;
      };
    }
    return fx;
  }

  it.each(['before', 'during'] as const)('advances the collapsed pair to the accepted own commit when the second rename lands %s the pre-apply upgrade', async (when) => {
    const f = await renameTwiceAroundOwnUpload(when);
    const state = await f.plugin.readState();
    expect(await f.core.preApplyAuthoringBase(state, f.p)).toBe(f.p);
    expect((await f.provenance()).rename_pairs).toEqual([expect.objectContaining({
      source_path: 'note.md', destination_path: 'final.md', base: f.p
    })]);
  });

  it.each(['before', 'during'] as const)('merges the collapsed rename of the single writer when the second rename lands %s the pre-apply upgrade', async (when) => {
    const f = await renameTwiceAroundOwnUpload(when);
    await f.core.pullAndApply(true);
    expect((await f.provenance()).rename_pairs).toEqual([]);
    const q = await f.plugin.readQueue();
    expect(q.pending_rename_pairs).toEqual([{ source_path: 'note.md', destination_path: 'final.md' }]);
    const result = await f.core.uploadQueuedCommit(q);
    expect({ base: q.pending_proposal_base, status: result.status }).toEqual({ base: f.p, status: 'merged' });
    expect(await f.canonical('final.md')).toBe(continued);
    await expect(f.canonical('note.md')).rejects.toThrow();
    expect(await readFile(join(f.dir, 'final.md'), 'utf8')).toBe(continued);
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
  });

  // Rule 2 control: an OBTS write into any name the collapsed pair passed
  // through leaves a horizon before it writes, so the pair keeps the old base.
  it.each(['note.md', 'renamed.md', 'final.md'])('keeps the collapsed pair base while a horizon an apply left on %s is live', async (path) => {
    const f = await renameTwiceAroundOwnUpload('during', async (fx) => {
      await fx.core.mutateStaleProvenance(async (saved: any) => {
        saved.horizons.push({ apply_id: 'apply_endpoint', base: fx.m0, touched: [path], expiry: Date.now() + HORIZON_LIVE_MS });
      });
    });
    await f.core.preApplyAuthoringBase(await f.plugin.readState(), f.p);
    expect((await f.provenance()).rename_pairs).toEqual([expect.objectContaining({
      source_path: 'note.md', destination_path: 'final.md', base: f.m0
    })]);
  });

  // Rule 2 control: another device's change to the source differs from P in
  // the target, so the collapsed pair keeps the old base.
  it('keeps the collapsed pair base when the target differs from the accepted own commit at the source', async () => {
    const f = await renameTwiceAroundOwnUpload('during');
    const target = await f.remote('remote replacement of the rename source\n', { 'untouched.md': 'remote\n' });
    const state = await f.plugin.readState();
    const pulled = await f.core.pull(state.vault_id, state.device_id, await f.core.readDeviceToken(), f.m0, 'latest', 0);
    await f.core.importPack(pulled.packfile);
    await f.core.preApplyAuthoringBase(state, target);
    expect((await f.provenance()).rename_pairs).toEqual([expect.objectContaining({
      source_path: 'note.md', destination_path: 'final.md', base: f.m0
    })]);
  });

  // Rule 2 control: another device's change to the source after the collapsed
  // rename was proposed at P ends in a merge or a protected conflict.
  it.each(['disjoint', 'overlap'] as const)('keeps another device\'s %s source edit made after the collapsed rename was applied', async (kind) => {
    const f = await renameTwiceAroundOwnUpload('during');
    await f.core.pullAndApply(true);
    const q = await f.plugin.readQueue();
    expect(q.pending_proposal_base).toBe(f.p);
    const remoteText = kind === 'disjoint' ? LOCAL.replace('first', 'remote first') : LOCAL.replace('local', 'remote local');
    const remote = await f.remote(remoteText);
    const result = await f.core.uploadQueuedCommit(q);
    expect(await readFile(join(f.dir, 'final.md'), 'utf8')).toBe(continued);
    if (kind === 'disjoint') {
      expect(result.status).toBe('merged');
      expect(await f.canonical('final.md')).toBe(continued.replace('first', 'remote first'));
      await expect(f.canonical('note.md')).rejects.toThrow();
    } else {
      expect(result.status).toBe('conflicted');
      expect(await f.server.git.getRef(f.vaultId, 'refs/heads/main')).toBe(remote);
      expect(await f.canonical('note.md')).toBe(remoteText);
    }
  });

  // Rule 2 control: an editor that still shows the pre-apply bytes saves them
  // after an apply wrote the note, and the note is renamed twice: the
  // collapsed pair is still proposed at the pre-apply base.
  it('still proposes a stale editor save renamed twice at the pre-apply base', async () => {
    const f = await fixture();
    const remote = await f.remote();
    await f.core.pullAndApply(true);
    const stale = BASE.replace('last', 'typed in a stale view');
    await f.core.adapter.write('note.md', stale);
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.core.recordLocalRenameHint('note.md', 'renamed.md');
    await f.core.adapter.rename('renamed.md', 'final.md');
    await f.core.recordLocalRenameHint('renamed.md', 'final.md');
    expect((await f.provenance()).rename_pairs).toEqual([expect.objectContaining({
      source_path: 'note.md', destination_path: 'final.md', base: f.m0
    })]);
    await expire(f.core);
    const q = await f.plugin.readQueue();
    expect(q.pending_proposal_base).toBe(f.m0);
    const result = await f.core.uploadQueuedCommit(q);
    expect(await readFile(join(f.dir, 'final.md'), 'utf8')).toBe(stale);
    if (result.status === 'merged') {
      expect(await f.canonical('final.md')).toBe(REMOTE.replace('last', 'typed in a stale view'));
      await expect(f.canonical('note.md')).rejects.toThrow();
    } else {
      expect(result.status).toBe('conflicted');
      expect(await f.server.git.getRef(f.vaultId, 'refs/heads/main')).toBe(remote);
      expect(await f.canonical()).toBe(REMOTE);
    }
  });
});

describe('moving a note back into the folder its accepted move left', () => {
  const edited = BASE.replace('last', 'typed after moving back');

  async function move(f: Awaited<ReturnType<typeof fixture>>, from: string, to: string) {
    const folder = to.slice(0, to.lastIndexOf('/'));
    if (folder && (await f.core.adapter.stat(folder))?.type !== 'folder') await f.core.adapter.mkdir(folder);
    await f.core.adapter.rename(from, to);
    await f.core.recordLocalRenameHint(from, to);
  }

  // The single-writer torture sequence: move into f1, sync, move into f2,
  // sync. P is the second move; its capture holds the note's path in f1 and
  // the folder f1, which the move left empty, both at the first move's commit.
  async function remoteWrite(f: Awaited<ReturnType<typeof fixture>>, path: string, text: string) {
    const prior = (await f.server.git.getRef(f.vaultId, 'refs/heads/main'))!;
    const tree = await f.server.git.createTreeFromCommitWithChanges({ vaultId: f.vaultId, sourceCommit: prior,
      writes: new Map([[path, Buffer.from(text)]]), deletes: [] });
    const c = await f.server.git.createMainCommitFromTree({ vaultId: f.vaultId, tree, parentMain: prior, subject: 'remote fixture', body: '', actor: 'fixture' });
    await f.server.git.updateRef(f.vaultId, 'refs/heads/main', c, prior);
    await f.server.store.mutate((db) => { db.vaults.find((v) => v.vault_id === f.vaultId)!.current_main = c; });
  }

  async function movedOutOfFolder(beforeSettlement?: (f: Awaited<ReturnType<typeof fixture>>, saved: any, b: string) => void,
    duringUpload?: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
    const f = await fixture();
    await move(f, 'note.md', 'f1/note.md');
    await f.core.syncOnce({ fullAudit: true });
    const b = (await f.plugin.readState()).local_main!;
    expect(await f.canonical('f1/note.md')).toBe(BASE);
    await move(f, 'f1/note.md', 'f2/note.md');
    if (duringUpload) {
      const real = (f.server.sync as any).mergeDeviceCommit.bind(f.server.sync);
      let injected = false;
      vi.spyOn(f.server.sync as any, 'mergeDeviceCommit').mockImplementation(async (...args: any[]) => {
        if (!injected) {
          injected = true;
          await duringUpload(f);
        }
        return real(...args);
      });
    }
    if (beforeSettlement) {
      const original = f.core.preApplyAuthoringBase.bind(f.core);
      let done = false;
      f.core.preApplyAuthoringBase = async (...args: any[]) => {
        if (!done && (await f.core.readStaleProvenance()).accepted_proposal) {
          done = true;
          await f.core.mutateStaleProvenance(async (saved: any) => {
            expect(saved.intent.captures).toEqual(expect.objectContaining({ 'f1/note.md': expect.any(Number), f1: expect.any(Number) }));
            beforeSettlement(f, saved, b);
          });
        }
        return original(...args);
      };
    }
    if (duringUpload) await f.core.syncOnce({ fullAudit: true }).catch(() => undefined);
    else await f.core.syncOnce({ fullAudit: true });
    if (!duringUpload) expect(await f.canonical('f2/note.md')).toBe(BASE);
    return { ...f, b };
  }

  async function moveBackAndEdit(f: Awaited<ReturnType<typeof fixture>>) {
    await move(f, 'f2/note.md', 'f1/note.md');
    await f.core.adapter.write('f1/note.md', edited);
    await f.plugin.recordLocalChangeHint(['f1/note.md']);
    // A protected conflict blocks the sync; the assertions read the outcome.
    await f.core.syncOnce({ fullAudit: true }).catch(() => undefined);
    // A merge may also bring another device's change into the file.
    expect(await readFile(join(f.dir, 'f1/note.md'), 'utf8')).toContain('typed after moving back');
  }

  it('settles the note path and the folder the accepted move left, so moving back and editing merges', async () => {
    const f = await movedOutOfFolder();
    expect((await f.provenance()).obligations).toEqual({});
    await moveBackAndEdit(f);
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
    expect(await f.canonical('f1/note.md')).toBe(edited);
    await expect(f.canonical('f2/note.md')).rejects.toThrow();
  });

  // Rule 2 controls: evidence the accepted capture does not own keeps the base.
  it('keeps the note and its folder at their bases when the note has an obligation at an older base', async () => {
    const f = await movedOutOfFolder((fx, saved) => { saved.obligations['f1/note.md'].base = fx.m0; });
    const saved = await f.provenance();
    expect(saved.obligations['f1/note.md']?.base).toBe(f.m0);
    expect(saved.obligations.f1?.base).toBe(f.b);
  });

  it('keeps the note at the recorded base when another cohort has an obligation on its folder', async () => {
    const f = await movedOutOfFolder((fx, saved) => { saved.obligations.f1 = { base: fx.m0, generation: 0, signature: 'uncaptured' }; });
    const saved = await f.provenance();
    expect(saved.obligations['f1/note.md']?.base).toBe(f.b);
    expect(saved.obligations.f1?.base).toBe(f.m0);
  });

  it.each(['a live horizon on the folder', 'a reclassified folder obligation'] as const)('keeps the note and its folder at the recorded base when %s re-based them after the capture', async (kind) => {
    const f = await movedOutOfFolder((_fx, saved, b) => {
      if (kind === 'a live horizon on the folder') saved.horizons.push({ apply_id: 'apply_after_capture', base: b, touched: ['f1'], expiry: Date.now() + HORIZON_LIVE_MS });
      else saved.obligations.f1.generation += 1;
    });
    const saved = await f.provenance();
    expect(saved.obligations['f1/note.md']?.base).toBe(f.b);
    expect(saved.obligations.f1?.base).toBe(f.b);
  });

  // Another device changes the note after the first move: while the move out
  // of f1 uploads (the target then differs from P on the note, which keeps
  // its base) or after it was applied. Moving back ends in a merge or a
  // protected conflict that keeps the other device's change.
  it.each(['while the move out uploads', 'after the move out was applied'] as const)('keeps another device\'s change to the moved note made %s', async (when) => {
    const remoteText = BASE.replace('first', 'remote first');
    const f = when === 'while the move out uploads'
      ? await movedOutOfFolder(undefined, (fx) => remoteWrite(fx, 'f1/note.md', remoteText))
      : await movedOutOfFolder();
    if (when === 'after the move out was applied') await remoteWrite(f, 'f2/note.md', remoteText);
    await moveBackAndEdit(f);
    const conflicts = (await f.server.store.snapshot()).conflicts;
    const main = (await f.server.git.getRef(f.vaultId, 'refs/heads/main'))!;
    const canonicalTexts = await Promise.all(['f1/note.md', 'f2/note.md'].map((path) =>
      f.server.git.readBlobAtPath(f.vaultId, main, path).then((bytes) => bytes.toString(), () => '')));
    expect(canonicalTexts.some((text) => text.includes('remote first'))).toBe(true);
    if (conflicts.length) expect(conflicts.every((conflict) => conflict.status === 'open')).toBe(true);
    else expect(canonicalTexts[0]).toBe(remoteText.replace('last', 'typed after moving back'));
  });
});

describe('moving a note into a folder and straight back before a sync', () => {
  const typed = BASE.replace('first', 'first typed');
  const tagged = `${typed}#tag\n`;

  async function move(f: Awaited<ReturnType<typeof fixture>>, from: string, to: string) {
    const folder = to.slice(0, to.lastIndexOf('/'));
    if (folder && (await f.core.adapter.stat(folder))?.type !== 'folder') await f.core.adapter.mkdir(folder);
    await f.core.adapter.rename(from, to);
    await f.core.recordLocalRenameHint(from, to);
  }

  async function remoteWrite(f: Awaited<ReturnType<typeof fixture>>, path: string, text: string) {
    const prior = (await f.server.git.getRef(f.vaultId, 'refs/heads/main'))!;
    const tree = await f.server.git.createTreeFromCommitWithChanges({ vaultId: f.vaultId, sourceCommit: prior,
      writes: new Map([[path, Buffer.from(text)]]), deletes: [] });
    const c = await f.server.git.createMainCommitFromTree({ vaultId: f.vaultId, tree, parentMain: prior, subject: 'remote fixture', body: '', actor: 'fixture' });
    await f.server.git.updateRef(f.vaultId, 'refs/heads/main', c, prior);
    await f.server.store.mutate((db) => { db.vaults.find((v) => v.vault_id === f.vaultId)!.current_main = c; });
  }

  // The single-writer torture sequence: type into the note, move it into f2
  // and straight back, sync. The undone move leaves an obligation at B = m0
  // on f2/note.md, a path absent at B, in P and on disk; P captures the note
  // and the folder f2 at B, and the note's path inside f2 with the folder.
  async function movedInAndOut(beforeSettlement?: (f: Awaited<ReturnType<typeof fixture>>, saved: any) => void | Promise<void>,
    duringUpload?: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
    const f = await fixture();
    await f.core.adapter.write('note.md', typed);
    await f.plugin.recordLocalChangeHint(['note.md']);
    await move(f, 'note.md', 'f2/note.md');
    await move(f, 'f2/note.md', 'note.md');
    expect((await f.provenance()).obligations['f2/note.md']?.base).toBe(f.m0);
    if (duringUpload) {
      const real = (f.server.sync as any).mergeDeviceCommit.bind(f.server.sync);
      let injected = false;
      vi.spyOn(f.server.sync as any, 'mergeDeviceCommit').mockImplementation(async (...args: any[]) => {
        if (!injected) {
          injected = true;
          await duringUpload(f);
        }
        return real(...args);
      });
    }
    // The stale provenance right after P's acceptance was settled.
    let settled: any = null;
    if (beforeSettlement) {
      const original = f.core.preApplyAuthoringBase.bind(f.core);
      let done = false;
      f.core.preApplyAuthoringBase = async (...args: any[]) => {
        const first = !done && (await f.core.readStaleProvenance()).accepted_proposal?.base === f.m0;
        if (first) {
          done = true;
          await f.core.mutateStaleProvenance(async (saved: any) => {
            expect(Object.keys(saved.intent.captures).sort()).toEqual(['f2', 'f2/note.md', 'note.md']);
            await beforeSettlement(f, saved);
          });
        }
        const result = await original(...args);
        if (first) settled = await f.core.readStaleProvenance();
        return result;
      };
    }
    await syncUntilIdle(f);
    if (!duringUpload) expect(await f.canonical('note.md')).toBe(typed);
    return Object.assign(f, { settled: () => settled });
  }

  // Sync until nothing is queued; a protected conflict blocks the sync.
  async function syncUntilIdle(f: Awaited<ReturnType<typeof fixture>>) {
    for (let round = 0; round < 4; round += 1) {
      const result = await f.core.syncOnce({ fullAudit: true }).catch(() => null);
      if (!result || !(await f.plugin.readQueue()).pending_commit) return;
    }
  }

  async function moveInAgainAndTag(f: Awaited<ReturnType<typeof fixture>>) {
    await move(f, 'note.md', 'f2/note.md');
    const pairBase = (await f.provenance()).rename_pairs.find((pair: any) => pair.destination_path === 'f2/note.md')?.base;
    await f.core.adapter.write('f2/note.md', `${await readFile(join(f.dir, 'f2/note.md'), 'utf8')}#tag\n`);
    await f.plugin.recordLocalChangeHint(['f2/note.md']);
    // A protected conflict blocks the sync; the assertions read the outcome.
    await syncUntilIdle(f);
    expect(await readFile(join(f.dir, 'f2/note.md'), 'utf8')).toContain('#tag');
    return pairBase;
  }

  it('captures the note\'s path inside the folder with the folder, so moving the note into it again merges', async () => {
    const f = await movedInAndOut();
    expect((await f.provenance()).obligations).toEqual({});
    const local = (await f.plugin.readState()).local_main;
    expect(await moveInAgainAndTag(f)).toBe(local);
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
    expect(await f.canonical('f2/note.md')).toBe(tagged);
    await expect(f.canonical('note.md')).rejects.toThrow();
  });

  // Rule 2 controls: evidence the accepted capture does not own keeps the base.
  it.each([
    'an obligation at an older base on the note\'s path inside the folder',
    'another cohort\'s obligation inside the folder',
    'a reclassified folder obligation',
    'a live horizon on the folder'
  ] as const)('keeps the folder and the note\'s path inside it at their bases with %s', async (kind) => {
    const f = await movedInAndOut(async (fx, saved) => {
      const parent = (await git.readCommit({ fs: fx.core.fs, dir: fx.core.vaultDir, gitdir: fx.core.gitdir, oid: fx.m0 })).commit.parent[0];
      expect(parent).toBeTruthy();
      if (kind === 'an obligation at an older base on the note\'s path inside the folder') saved.obligations['f2/note.md'].base = parent;
      else if (kind === 'another cohort\'s obligation inside the folder') saved.obligations['f2/other.md'] = { base: parent, generation: 0, signature: 'uncaptured' };
      else if (kind === 'a reclassified folder obligation') saved.obligations.f2.generation += 1;
      else saved.horizons.push({ apply_id: 'apply_after_capture', base: fx.m0, touched: ['f2'], expiry: Date.now() + HORIZON_LIVE_MS });
    });
    const parent = (await git.readCommit({ fs: f.core.fs, dir: f.core.vaultDir, gitdir: f.core.gitdir, oid: f.m0 })).commit.parent[0];
    expect((await f.plugin.readState()).local_main).not.toBe(f.m0);
    const { obligations } = f.settled();
    expect(obligations['note.md']).toBeUndefined();
    expect(obligations.f2?.base).toBe(f.m0);
    expect(obligations['f2/note.md']?.base).toBe(kind === 'an obligation at an older base on the note\'s path inside the folder' ? parent : f.m0);
  });

  // Another device changes the note, or writes a file inside the folder,
  // after B: while P uploads (C then differs from P there) or after P was
  // applied. Moving the note into the folder ends in a merge or a protected
  // conflict that keeps the other device's change.
  it.each([
    ['the note', 'while the first sync uploads'],
    ['the note', 'after the first sync was applied'],
    ['the folder', 'while the first sync uploads'],
    ['the folder', 'after the first sync was applied']
  ] as const)('keeps another device\'s change to %s made %s', async (where, when) => {
    const remoteText = BASE.replace('last', 'remote last');
    const write = (fx: Awaited<ReturnType<typeof fixture>>) => where === 'the note'
      ? remoteWrite(fx, 'note.md', remoteText) : remoteWrite(fx, 'f2/other.md', 'remote other\n');
    const f = when === 'while the first sync uploads' ? await movedInAndOut(undefined, write) : await movedInAndOut();
    if (when === 'after the first sync was applied') await write(f);
    await moveInAgainAndTag(f);
    const conflicts = (await f.server.store.snapshot()).conflicts;
    const main = (await f.server.git.getRef(f.vaultId, 'refs/heads/main'))!;
    const read = (path: string) => f.server.git.readBlobAtPath(f.vaultId, main, path).then((bytes) => bytes.toString(), () => '');
    if (where === 'the note') {
      const texts = await Promise.all(['note.md', 'f2/note.md'].map(read));
      expect(texts.some((text) => text.includes('remote last'))).toBe(true);
      if (!conflicts.length) expect(texts[1]).toBe(`${BASE.replace('first', 'first typed').replace('last', 'remote last')}#tag\n`);
    } else {
      expect(await read('f2/other.md')).toBe('remote other\n');
      if (!conflicts.length) expect(await read('f2/note.md')).toBe(tagged);
    }
    if (conflicts.length) expect(conflicts.every((conflict) => conflict.status === 'open')).toBe(true);
  });
});

describe('provenance publication and rebuild seams', () => {
  it('R2 rebuild now preserves remote content', async () => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.adapter.write('note.md', LOCAL);
    expect((await f.core.rebuildFromServerMain()).status).toBe('Ahead');
    const q = await f.plugin.readQueue();
    expect(q.pending_proposal_base).toBe(f.m0);
    expect((await git.readCommit({ fs: f.core.fs, dir: f.core.vaultDir, gitdir: f.core.gitdir, oid: q.pending_commit! })).commit.parent).toEqual([c]);
    expect((await f.core.uploadQueuedCommit(q)).status).toBe('merged');
    expect(await f.canonical()).toBe(MERGED);
  });
  it.each(['intent', 'ref'])('R3 replacement recovers at %s seam', async (seam) => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    await f.core.queueStaleCohort(c, f.m0);
    const q = await f.plugin.readQueue();
    await f.core.adapter.write('.gitignore', 'excluded.md\n');
    const update = f.core.updateRef.bind(f.core);
    f.core.updateRef = async (ref: string, ...args: any[]) => {
      if (ref === 'refs/heads/local' && seam === 'intent')
        throw new Error('crash');
      const r = await update(ref, ...args);
      if (ref === 'refs/heads/local')
        throw new Error('crash');
      return r;
    };
    await expect(f.core.rebuildQueuedCommitForRootPolicy(q.pending_commit, await f.plugin.readState(), q)).rejects.toThrow('crash');
    f.core.updateRef = update;
    const n = await f.restart();
    const repaired = await n.plugin.readQueue();
    expect(repaired.pending_commit).not.toBe(q.pending_commit);
    expect(repaired.pending_proposal_base).toBe(f.m0);
    expect(await n.core.resolveRef('refs/heads/local')).toBe(repaired.pending_commit);
    expect((await n.core.uploadQueuedCommit(repaired)).status).toBe('merged');
    expect(await f.canonical()).toBe(MERGED);
  });
  it('R4 settles and unpins, next edit is fresh', async () => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    const capture = await f.core.localChangedPathsFromTree(await f.core.listTreeBlobOids(c), true);
    await f.core.classifyStaleSnapshot(c, capture.snapshot);
    await f.core.adapter.write('note.md', REMOTE);
    await markHorizonsExpired(f.core);
    expect(await f.core.queueStaleCohort(c, f.m0)).toBe(false);
    expect((await f.core.readStaleProvenance()).obligations).toEqual({});
    expect(await f.core.resolveRef(`refs/obts/stale-bases/${f.m0}`)).toBe(f.m0);
    await markHorizonsExpired(f.core);
    await f.core.queueStaleCohort(c, f.m0);
    expect(await f.core.resolveRef(`refs/obts/stale-bases/${f.m0}`)).toBeNull();
    await f.core.adapter.write('note.md', REMOTE.replace('remote', 'observed edit'));
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    expect(await f.canonical()).toBe(REMOTE.replace('remote', 'observed edit'));
  });
  it('R5 parser fails closed with recovery status', async () => {
    const f = await fixture();
    const corrupt = JSON.stringify({ version: 1, horizons: [], obligations: { 'note.md': null }, intent: null });
    await writeFile(join(f.dir, '.obts', 'stale-provenance.json'), corrupt);
    const n = await f.restart();
    expect((await n.plugin.readState()).last_error_code).toBe('stale_provenance_corrupt');
    await expect(n.core.readStaleProvenance()).rejects.toMatchObject({ code: 'stale_provenance_corrupt' });
    expect(await readFile(join(f.dir, '.obts', 'stale-provenance.json'), 'utf8')).toBe(corrupt);
  });
  it.each(['read-complete', 'temp-write', 'rename'])('R1 retirement preserves oldest base at %s', async (seam) => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    await markHorizonsExpired(f.core);
    await f.core.queueStaleCohort(c, f.m0);
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    let queued: Promise<void> | undefined;
    let injected = false;
    const inject = () => {
      injected = true;
      queued = f.core.adapter.write('note.md', LOCAL);
    };
    if (seam === 'read-complete') {
      let retiring = false;
      const finish = f.core.finishApplyProvenance.bind(f.core);
      f.core.finishApplyProvenance = async (...args: any[]) => {
        retiring = true;
        try {
          return await finish(...args);
        }
        finally {
          retiring = false;
        }
      };
      const read = f.core.readRecoveryFileSnapshot.bind(f.core);
      f.core.readRecoveryFileSnapshot = async (p: string, ...args: any[]) => {
        const result = await read(p, ...args);
        if (retiring && !injected && p === 'note.md' && result.fingerprint.sha256)
          inject();
        return result;
      };
    }
    else {
      const write = f.core.fsp.writeFile.bind(f.core.fsp);
      let retired = false;
      f.core.fsp.writeFile = async (p: string, b: any, ...args: any[]) => {
        if (p.includes('stale-provenance.json.tmp-')) {
          const s = JSON.parse(b.toString());
          if (!s.obligations['note.md'] && !s.intent && s.horizons.some((h: any) => h.base === f.m0)) {
            retired = true;
            if (seam === 'temp-write' && !injected)
              inject();
          }
        }
        return write(p, b, ...args);
      };
      if (seam === 'rename') {
        const rename = f.core.fsp.rename.bind(f.core.fsp);
        f.core.fsp.rename = async (a: string, b: string, ...args: any[]) => {
          if (retired && !injected && a.includes('stale-provenance.json.tmp-'))
            inject();
          return rename(a, b, ...args);
        };
      }
    }
    await f.core.pullAndApply(true);
    await queued;
    expect(injected).toBe(true);
    const state = await f.plugin.readState();
    await f.core.queueStaleCohort(state.local_main, state.server_device_ref);
    const q = await f.plugin.readQueue();
    expect(q.pending_proposal_base).toBe(f.m0);
    expect((await f.core.uploadQueuedCommit(q)).status).toBe('merged');
    expect(await f.canonical()).toBe(MERGED);
  });
  it('F1 second apply before horizon expiry keeps the older obligation base', async () => {
    const f = await fixture();
    await f.remote();
    await f.core.pullAndApply(true);
    const second = await f.remote(REMOTE.replace('unchanged middle', 'second remote middle'));
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    await f.core.queueStaleCohort(second, f.m0);
    expect((await f.plugin.readQueue()).pending_proposal_base).toBe(f.m0);
    const r = await f.core.uploadQueuedCommit(await f.plugin.readQueue());
    expect(['merged', 'conflicted']).toContain(r.status);
    expect(await f.canonical()).toContain('remote');
    expect(await f.canonical()).toContain('second remote middle');
  });
  it('F4 save admitted during no-op publication is not lost', async () => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    const capture = await f.core.localChangedPathsFromTree(await f.core.listTreeBlobOids(c), true);
    await f.core.classifyStaleSnapshot(c, capture.snapshot);
    await f.core.adapter.write('note.md', REMOTE);
    await markHorizonsExpired(f.core);
    const write = f.core.fsp.writeFile.bind(f.core.fsp);
    let queued: Promise<void> | undefined;
    f.core.fsp.writeFile = async (p: string, b: any, ...args: any[]) => {
      if (p.includes('stale-provenance.json.tmp-') && !queued) {
        const s = JSON.parse(b.toString());
        if (!s.obligations['note.md'] && s.horizons.some((h: any) => h.base === f.m0 && h.touched.includes('note.md')))
          queued = f.core.adapter.write('note.md', LOCAL);
      }
      return write(p, b, ...args);
    };
    await f.core.queueStaleCohort(c, f.m0);
    await queued;
    expect(queued).toBeDefined();
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    expect(await f.canonical()).toBe(MERGED);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(MERGED);
  });
  it('F0 two quick ordinary uploads continue same-line typing without conflict', async () => {
    const f = await fixture();
    for (const text of [LOCAL, LOCAL.replace('local', 'newer local')]) {
      await f.core.adapter.write('note.md', text);
      const p = await f.core.createLocalCommit('quick typing');
      const state = await f.plugin.readState();
      await f.core.writeQueue({ pending_commit: p, expected_device_ref: state.server_device_ref, status: 'queued_local', attempts: 0 });
      expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    }
    await f.core.adapter.write('note.md', LOCAL.replace('local', 'newest local'));
    await f.core.pullAndApply(true);
    for (let i = 0; i < 3; i++) {
      const r = await f.plugin.syncOnce();
      expect(r.status).not.toBe('Conflict resolution needed');
      if (r.status === 'Synced')
        break;
    }
    expect(await f.canonical()).toBe(LOCAL.replace('local', 'newest local'));
  });
  it('F0 accepted record does not poison same-vault re-pair', async () => {
    const f = await fixture();
    await f.core.adapter.write('note.md', LOCAL);
    const p = await f.core.createLocalCommit('before re-pair');
    await f.core.writeQueue({ pending_commit: p, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
    await f.core.uploadQueuedCommit(await f.plugin.readQueue());
    await f.core.unpairCurrentDevice();
    await f.pair(f.plugin);
    await f.core.adapter.write('note.md', LOCAL.replace('local', 'repaired typing'));
    for (let i = 0; i < 3; i++) {
      const r = await f.plugin.syncOnce();
      expect(r.status).not.toBe('Conflict resolution needed');
      if (r.status === 'Synced')
        break;
    }
    expect(await f.canonical()).toBe(LOCAL.replace('local', 'repaired typing'));
  });
  it.each(['a/b', 'a/bc', 'Case', 'Caf\u00E9'])('F6 exact path/prefix lookup on %s', async (prefix) => {
    const f = await fixture();
    await markHorizonsExpired(f.core);
    await f.core.adapter.mkdir('a');
    await f.core.adapter.mkdir('a/b');
    await f.core.adapter.mkdir('a/bc');
    await f.core.adapter.mkdir('Case');
    await f.core.adapter.mkdir('Caf\u00E9');
    for (const p of ['a/b/x.md', 'a/bc/x.md', 'Case/x.md', 'Caf\u00E9/x.md'])
      await f.core.adapter.write(p, 'base\n');
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    await markHorizonsExpired(f.core);
    const state = await f.plugin.readState();
    await f.core.mutateStaleProvenance(async (s: any) => {
      s.horizons.push({ apply_id: 'apply_index_12345678', base: state.local_main, touched: [prefix], expiry: Date.now() + 60000 });
    });
    for (const p of ['a/b/x.md', 'a/bc/x.md', 'Case/x.md', 'Caf\u00E9/x.md'])
      await f.core.adapter.write(p, 'local\n');
    const snap = (await f.core.localChangedPathsFromTree(await f.core.listTreeBlobOids(state.local_main), true)).snapshot;
    const stale = await f.core.classifyStaleSnapshot(state.local_main, snap);
    expect(stale).toEqual([prefix + '/x.md']);
  });
  it('F4 no-horizon live obligation: queued save at actual publication must retain M0', async () => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    const capture = await f.core.localChangedPathsFromTree(await f.core.listTreeBlobOids(c), true);
    await f.core.classifyStaleSnapshot(c, capture.snapshot);
    await f.core.mutateStaleProvenance(async (s: any) => {
      s.horizons = [];
    });
    await f.core.adapter.write('note.md', REMOTE);
    let queued: Promise<void> | undefined;
    let admittedBase: string | undefined;
    const write = f.core.fsp.writeFile.bind(f.core.fsp);
    f.core.fsp.writeFile = async (p: string, b: any, ...args: any[]) => {
      if (p.includes('stale-provenance.json.tmp-') && !queued) {
        const s = JSON.parse(b.toString());
        if (!s.obligations['note.md']) {
          admittedBase = (await f.core.readStaleProvenance()).obligations['note.md'].base;
          queued = f.core.adapter.write('note.md', LOCAL);
        }
      }
      return write(p, b, ...args);
    };
    await f.core.queueStaleCohort(c, f.m0);
    await queued;
    expect(admittedBase).toBe(f.m0);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(LOCAL);
    const r = await f.plugin.syncOnce();
    expect(r.status).toBe('Synced');
    expect(await f.canonical()).toBe(MERGED);
  });
  it('horizon expiry publication: old save after drain is the named boundary', async () => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await markHorizonsExpired(f.core);
    let queued: Promise<void> | undefined;
    const write = f.core.fsp.writeFile.bind(f.core.fsp);
    f.core.fsp.writeFile = async (p: string, b: any, ...args: any[]) => {
      if (p.includes('stale-provenance.json.tmp-') && !queued) {
        const s = JSON.parse(b.toString());
        if (!s.horizons.length && !Object.keys(s.obligations).length)
          queued = f.core.adapter.write('note.md', LOCAL);
      }
      return write(p, b, ...args);
    };
    await f.core.queueStaleCohort(c, f.m0);
    await queued;
    expect(queued).toBeDefined();
    const r = await f.plugin.syncOnce();
    expect(await f.canonical()).toBe(LOCAL);
  });
  it('F2 rebuild with valid queued stale P retains later disk generation', async () => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    await f.core.queueStaleCohort(c, f.m0);
    const q = await f.plugin.readQueue();
    const latest = LOCAL.replace('unchanged middle', 'later local middle');
    await f.core.adapter.write('note.md', latest);
    await f.core.recordLocalChangeHint(['note.md']);
    const rebuilt = await f.core.rebuildFromServerMain();
    expect(rebuilt.status).toBe('Ahead');
    expect(await f.plugin.readQueue()).toMatchObject({ pending_commit: q.pending_commit, pending_proposal_base: f.m0 });
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(latest);
    const saved = await f.core.readStaleProvenance();
    expect(saved.obligations['note.md'].base).toBe(f.m0);
    expect(saved.obligations['note.md'].generation).toBeGreaterThan(saved.intent.captures['note.md']);
    const bundles = await readdir(join(f.dir, '.obts', 'recovery'));
    const recovered = await Promise.all(bundles.map(async (b: string) => {
      try {
        return await readFile(join(f.dir, '.obts', 'recovery', b, 'files', 'note.md'), 'utf8');
      }
      catch {
        return null;
      }
    }));
    expect(recovered).toContain(latest);
    await f.core.uploadQueuedCommit(await f.plugin.readQueue());
    await f.core.pullAndApply(true);
    let status = '';
    for (let i = 0; i < 3; i++) {
      const r = await f.plugin.syncOnce();
      status = r.status;
      if (r.status === 'Synced')
        break;
    }
    expect(status).toBe('Synced');
    expect((await f.plugin.readQueue()).pending_commit).toBeNull();
    expect((await f.plugin.readState()).last_error_code).toBeNull();
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(MERGED.replace('unchanged middle', 'later local middle'));
    expect(await f.canonical()).toBe(MERGED.replace('unchanged middle', 'later local middle'));
  });
  it('F5 repair keeps deleted later disk generation with queued stale P', async () => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    await f.core.queueStaleCohort(c, f.m0);
    await f.core.adapter.remove('note.md');
    await f.core.fsp.writeFile(f.core.staleProvenancePath, JSON.stringify({ version: 2, horizons: [null], obligations: {}, intent: null }));
    const n = await f.restart();
    expect((await n.core.rebuildFromServerMain()).status).toBe('Ahead');
    await expect(readFile(join(f.dir, 'note.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const s = await n.core.readStaleProvenance();
    expect(s.obligations['note.md'].signature).toBe('absent');
    expect(s.obligations['note.md'].generation).toBeGreaterThan(s.intent.captures['note.md']);
  });
  it.each(['writeTargetFilesFromJournal', 'retainApplyProvenance', 'clearApplyState'])('F1 old save at result %s completion await remains M0', async (method) => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    await markHorizonsExpired(f.core);
    await f.core.queueStaleCohort(c, f.m0);
    await f.core.uploadQueuedCommit(await f.plugin.readQueue());
    let injected = false;
    let queued: Promise<void> | undefined;
    const original = f.core[method].bind(f.core);
    f.core[method] = async (...args: any[]) => {
      const result = await original(...args);
      if (!injected) {
        injected = true;
        queued = f.core.adapter.write('note.md', LOCAL);
      }
      return result;
    };
    await f.core.pullAndApply(true);
    await queued;
    expect(injected).toBe(true);
    const state = await f.plugin.readState();
    await f.core.queueStaleCohort(state.local_main, state.server_device_ref);
    const q = await f.plugin.readQueue();
    if (q.pending_commit) {
      expect(q.pending_proposal_base).toBe(f.m0);
      expect((await f.core.uploadQueuedCommit(q)).status).toBe('merged');
    }
    expect(await f.canonical()).toBe(MERGED);
  });
  it('F6 unchanged production index agrees with brute exact-prefix oracle', async () => {
    const source = await readFile('obsidian-plugin/src/main.cjs', 'utf8');
    const begin = source.indexOf('function indexPaths(entries) {');
    const end = source.indexOf('\nfunction changedPathsConflict', begin);
    expect(begin).toBeGreaterThan(0);
    const indexPaths = Function(source.slice(begin, end) + '\nreturn indexPaths;')();
    const paths = ['a', 'a/b', 'a/b/x', 'a/bc', 'a/bc/y', 'a/b2', 'A/B', 'A/b', 'Caf\u00E9', 'Caf\u00E9/x', 'Cafe\u0301/x', 'caf\u00E9/x', '\uD83D\uDE00/\u00E9', '\uD83D\uDE00/\u00E9/x', '\uD83D\uDE00/\u00E92/x'];
    const entries: [string, number][] = paths.flatMap((p, i): [string, number][] => [[p, 2 * i], [p, 2 * i + 1]]);
    const index = indexPaths(entries);
    for (const p of [...paths, 'a/b/z', 'a/bc/x', 'A', '\uD83D\uDE00', 'Caf', 'no/match']) {
      const brute = entries.filter(([q]) => q === p || q.startsWith(p + '/') || p.startsWith(q + '/')).map(([, v]) => v).sort((a, b) => Number(a) - Number(b));
      expect(index.overlap(p).sort((a: number, b: number) => a - b)).toEqual(brute);
      const descendants = entries.filter(([q]) => q.startsWith(p + '/')).map(([, v]) => v).sort((a, b) => Number(a) - Number(b));
      expect(index.descendants(p).map(([, v]: any) => v).sort((a: number, b: number) => a - b)).toEqual(descendants);
    }
  });
});


it('keeps the no-op handover pin through its own expiry and subsequent adapter drain', async () => {
  const f = await fixture();
  const c = await f.remote();
  await f.core.pullAndApply(true);
  await f.core.adapter.write('note.md', LOCAL);
  const capture = await f.core.localChangedPathsFromTree(await f.core.listTreeBlobOids(c), true);
  await f.core.classifyStaleSnapshot(c, capture.snapshot);
  await f.core.adapter.write('note.md', REMOTE);
  await markHorizonsExpired(f.core);
  const before = Date.now();
  expect(await f.core.queueStaleCohort(c, f.m0)).toBe(false);
  const saved = await f.provenance();
  expect(saved.obligations).toEqual({});
  expect(saved.horizons).toEqual([expect.objectContaining({ base: f.m0, touched: ['note.md'] })]);
  expect(saved.horizons[0].expiry).toBeGreaterThanOrEqual(before + 3000);
  expect(await f.core.resolveRef(`refs/obts/stale-bases/${f.m0}`)).toBe(f.m0);
  await markHorizonsExpired(f.core);
  // The drain parks on this thenable, so the case knows the cohort reached it rather than
  // waiting out a window.
  let release!: () => void;
  const drainGate = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const drainParked = new Promise<void>((resolve) => { entered = resolve; });
  f.core.adapter.promise = { then: (onFulfilled: (value: unknown) => unknown) => { entered(); return drainGate.then(onFulfilled); } };
  let completed = false;
  const settlement = f.core.queueStaleCohort(c, f.m0).then(() => { completed = true; });
  await drainParked;
  expect(completed).toBe(false);
  expect(await f.core.resolveRef(`refs/obts/stale-bases/${f.m0}`)).toBe(f.m0);
  release();
  await settlement;
  expect((await f.provenance()).horizons).toEqual([]);
  expect(await f.core.resolveRef(`refs/obts/stale-bases/${f.m0}`)).toBeNull();
});

it('publishes a covering old-base horizon when conflict ownership removes obligations', async () => {
  const f = await fixture();
  const c = await f.remote();
  await f.core.pullAndApply(true);
  await f.core.adapter.write('note.md', BASE.replace('first', 'overlapping local'));
  await f.core.queueStaleCohort(c, f.m0);
  const q = await f.plugin.readQueue();
  const write = f.core.fsp.writeFile.bind(f.core.fsp);
  let queued: Promise<void> | undefined;
  f.core.fsp.writeFile = async (path: string, bytes: any, ...args: any[]) => {
    if (path.includes('stale-provenance.json.tmp-') && !queued) {
      const saved = JSON.parse(bytes.toString());
      if (saved.intent?.outcome === 'conflicted' && !saved.obligations['note.md']) {
        expect(saved.horizons.some((h: any) => h.base === f.m0 && h.touched.includes('note.md'))).toBe(true);
        queued = f.core.adapter.write('note.md', LOCAL);
      }
    }
    return write(path, bytes, ...args);
  };
  expect((await f.core.uploadQueuedCommit(q)).status).toBe('conflicted');
  await queued;
  expect(queued).toBeDefined();
  expect(await f.canonical()).toBe(REMOTE);
  expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(LOCAL);
  expect(await f.core.resolveRef(`refs/obts/stale-bases/${f.m0}`)).toBe(f.m0);
});

describe('idle settlement of elapsed stale provenance', () => {
  const APPLIED = BASE.replace('last', 'remote last');
  const APPENDED = `${APPLIED}appended one\nappended two\n`;

  // An idle device must end elapsed horizons and retire settled obligations in
  // the background, not lazily inside the next edit's scan.
  async function idleTicks(f: Awaited<ReturnType<typeof fixture>>) {
    for (let round = 0; round < 3; round += 1) {
      await markHorizonsExpired(f.core);
      await f.plugin.maintenanceTick();
    }
  }

  it('proposes a later append on the applied main after an idle apply horizon elapses', async () => {
    const f = await fixture();
    await f.remote(APPLIED);
    await f.core.pullAndApply(true);
    // The first background check lands inside the horizon and records the scan.
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    expect((await f.provenance()).horizons).not.toEqual([]);
    await idleTicks(f);
    expect(await f.provenance()).toMatchObject({ horizons: [], obligations: {} });
    expect(await f.plugin.maintenanceTick()).toMatchObject({ sync_performed: false, scan_mode: 'none' });
    await f.core.adapter.write('note.md', APPENDED);
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    expect(await f.canonical()).toBe(APPENDED);
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
  });

  it('proposes an append after an applied conflict resolution on the resolved main', async () => {
    const f = await fixture();
    await f.remote(APPLIED);
    const original = f.core.stageRecoveryBundleFiles.bind(f.core);
    let injected = false;
    f.core.stageRecoveryBundleFiles = async (...args: any[]) => {
      if (!injected) {
        injected = true;
        await f.core.adapter.write('note.md', BASE.replace('last', 'device last'));
      }
      return original(...args);
    };
    await f.core.pullAndApply(true);
    expect((await f.plugin.syncOnce()).status).toBe('Conflict resolution needed');
    const conflict = (await f.server.store.snapshot()).conflicts.find((r) => r.status === 'open')!;
    expect(conflict.base_commit).toBe(f.m0);
    const review = await f.server.app.inject({ method: 'GET', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${conflict.conflict_id}` });
    const resolved = BASE.replace('last', 'remote last\ndevice last');
    expect((await f.server.app.inject({ method: 'POST', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${conflict.conflict_id}/resolve`,
      payload: { expected_main: review.json().conflict.expected_main, resolution_kind: 'manual', manual_files: { 'note.md': resolved } }
    })).statusCode).toBe(200);
    // Conflict review only polls; the poll applies the resolution.
    await f.plugin.pollRemoteEventsAndApply();
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(resolved);
    expect((await f.plugin.readState()).last_error_code).toBeNull();
    expect((await f.plugin.maintenanceTick()).sync_performed).toBe(true);
    expect((await f.provenance()).horizons).not.toEqual([]);
    await idleTicks(f);
    const appended = `${resolved}appended one\nappended two\n`;
    await f.core.adapter.write('note.md', appended);
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    expect(await f.canonical()).toBe(appended);
    expect((await f.server.store.snapshot()).conflicts.filter((r) => r.status === 'open')).toEqual([]);
  });

  it('still proposes an edit made inside the horizon against the authoring base', async () => {
    const f = await fixture();
    await f.remote(APPLIED);
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', BASE.replace('first', 'old buffer first'));
    await markHorizonsExpired(f.core);
    expect(await f.plugin.maintenanceTick()).toMatchObject({ sync_performed: true });
    expect(await f.canonical()).toBe(APPLIED.replace('first', 'old buffer first'));
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
  });

  it('does not wake for elapsed horizons while conflict review blocks sync', async () => {
    const f = await fixture();
    await f.remote();
    await f.core.pullAndApply(true);
    await f.core.recordScanCompleted(false);
    expect(await f.core.backgroundScanDecision()).toEqual({ required: false, mode: 'none' });
    // Clean file horizons now settle without a scan. Leave a stale save that
    // requires classification so this still checks conflict-review admission.
    await f.core.adapter.write('note.md', BASE.replace('first', 'stale buffer first'));
    await markHorizonsExpired(f.core);
    expect(await f.core.backgroundScanDecision()).toEqual({ required: true, mode: 'incremental' });
    await f.core.writeState({ ...(await f.plugin.readState()), last_error_code: 'conflict_review_required' });
    expect(await f.core.backgroundScanDecision()).toEqual({ required: false, mode: 'none' });
  });

  it('wakes the host background check just after the earliest pending horizon, once', async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    vi.stubGlobal('window', globalThis);
    try {
      const ArtifactPlugin = createRequire(import.meta.url)('../obsidian-plugin/src/main.cjs') as any;
      let settleAt: number | null = Date.now() + 3000;
      const host: any = Object.assign(Object.create(ArtifactPlugin.prototype), {
        unloaded: false, clientReady: true, staleSettleTimer: null, staleSettleAt: null,
        client: { staleProvenanceSettleAt: async () => settleAt },
        runBackgroundSync: vi.fn(async () => undefined)
      });
      host.scheduleStaleProvenanceSettle();
      await vi.advanceTimersByTimeAsync(0);
      settleAt = Date.now() + 5000;
      host.scheduleStaleProvenanceSettle();
      await vi.advanceTimersByTimeAsync(3000);
      expect(host.runBackgroundSync).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(250);
      expect(host.runBackgroundSync).toHaveBeenCalledTimes(1);
      settleAt = null;
      host.scheduleStaleProvenanceSettle();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(host.runBackgroundSync).toHaveBeenCalledTimes(1);
      settleAt = Date.now() + 1000;
      host.scheduleStaleProvenanceSettle();
      await vi.advanceTimersByTimeAsync(0);
      host.clearStaleSettleTimer();
      await vi.advanceTimersByTimeAsync(5000);
      expect(host.runBackgroundSync).toHaveBeenCalledTimes(1);
      const ended: any = Object.assign(Object.create(ArtifactPlugin.prototype), {
        app: { vault: { adapter: {} } }, clearOperationProgress: () => undefined, scheduleStaleProvenanceSettle: vi.fn()
      });
      ended.endSync();
      expect(ended.scheduleStaleProvenanceSettle).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('reports the earliest future horizon expiry for the host wake-up only', async () => {
    const f = await fixture();
    await expire(f.core);
    expect(await f.core.staleProvenanceSettleAt()).toBeNull();
    await f.remote();
    await f.core.pullAndApply(true);
    const [horizon] = (await f.provenance()).horizons;
    expect(await f.core.staleProvenanceSettleAt()).toBe(horizon.expiry);
    await markHorizonsExpired(f.core);
    expect(await f.core.staleProvenanceSettleAt()).toBeNull();
  });
});

it('does not interpret a locally excluded queued path as a later deletion during rebuild', async () => {
  const f = await fixture();
  const c = await f.remote();
  await f.core.pullAndApply(true);
  await f.core.adapter.write('note.md', LOCAL);
  await f.core.queueStaleCohort(c, f.m0);
  await f.core.adapter.write('.gitignore', 'untouched.md\n');
  expect((await f.core.rebuildFromServerMain()).status).toBe('Ahead');
  expect(await readFile(join(f.dir, 'untouched.md'), 'utf8')).toBe('unchanged\n');
});


describe('queued proposal-derived rebuild work', () => {
  it.each([true, false])('ordinary single-device queued typing remains conflict-free; rebuild=%s', async (rebuild) => {
    const f = await fixture();
    await expire(f.core);
    await f.core.queueStaleCohort(f.m0, f.m0);
    await f.core.adapter.write('note.md', LOCAL);
    const p = await f.core.createLocalCommit('first typed line');
    await f.core.writeQueue({ pending_commit: p, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
    const latest = LOCAL.replace('local', 'continued local');
    await f.core.adapter.write('note.md', latest);
    if (rebuild)
      await f.core.rebuildFromServerMain();
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(latest);
    let status = '';
    for (let i = 0; i < 4; i++) {
      status = (await f.plugin.syncOnce()).status;
      if (status === 'Synced' || (await f.plugin.readState()).last_error_code === 'conflict_review_required')
        break;
    }
    expect(status).toBe('Synced');
    expect(await f.canonical()).toBe(latest);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(latest);
  });
  it.each([true, false])('STALE P continued same-line typing; rebuild=%s conservatively keeps M0', async (rebuild) => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    await f.core.queueStaleCohort(c, f.m0);
    const p = (await f.plugin.readQueue()).pending_commit;
    const latest = LOCAL.replace('local', 'continued local');
    await f.core.adapter.write('note.md', latest);
    if (rebuild)
      await f.core.rebuildFromServerMain();
    let status = '';
    for (let i = 0; i < 4; i++) {
      status = (await f.plugin.syncOnce()).status;
      if ((await f.plugin.readState()).last_error_code === 'conflict_review_required' || status === 'Synced')
        break;
    }
    expect((await f.plugin.readState()).last_error_code).toBe('conflict_review_required');
    expect(await f.canonical()).toBe(MERGED);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(latest);
    expect((await f.core.readStaleProvenance()).horizons.some((h: any) => h.base === f.m0 && h.touched.includes('note.md'))).toBe(true);
  });
  it.each(['ordinary', 'stale'])('non-P path later typing remains conflict-free with %s P', async (kind) => {
    const f = await fixture();
    let parent = f.m0;
    if (kind === 'stale') {
      parent = await f.remote();
      await f.core.pullAndApply(true);
    }
    else {
      await expire(f.core);
      await f.core.queueStaleCohort(f.m0, f.m0);
    }
    await f.core.adapter.write('note.md', LOCAL);
    if (kind === 'stale')
      await f.core.queueStaleCohort(parent, f.m0);
    else {
      const p = await f.core.createLocalCommit('ordinary P');
      await f.core.writeQueue({ pending_commit: p, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
    }
    const q = await f.plugin.readQueue();
    const latest = 'continued untouched\n';
    await f.core.adapter.write('untouched.md', latest);
    await f.core.rebuildFromServerMain();
    expect((await f.plugin.readQueue()).pending_commit).toBe(q.pending_commit);
    expect((await f.core.readStaleProvenance()).obligations['untouched.md'].base).toBe(kind === 'stale' ? f.m0 : parent);
    expect(await readFile(join(f.dir, 'untouched.md'), 'utf8')).toBe(latest);
    let status = '';
    for (let i = 0; i < 4; i++) {
      status = (await f.plugin.syncOnce()).status;
      if (status === 'Synced')
        break;
    }
    expect(status).toBe('Synced');
    expect(await f.canonical('untouched.md')).toBe(latest);
    expect(await f.canonical()).toBe(kind === 'stale' ? MERGED : LOCAL);
    expect(await readFile(join(f.dir, 'untouched.md'), 'utf8')).toBe(latest);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(kind === 'stale' ? MERGED : LOCAL);
  });
  it.each([false, true])('proposed P-base obligation can be pinned before server knows P and uploaded after acceptance; rebuild=%s', async (rebuild) => {
    const f = await fixture();
    await expire(f.core);
    await f.core.queueStaleCohort(f.m0, f.m0);
    await f.core.adapter.write('note.md', LOCAL);
    const p = await f.core.createLocalCommit('ordinary P');
    await f.core.writeQueue({ pending_commit: p, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
    const latest = LOCAL.replace('local', 'continued local');
    await f.core.adapter.write('note.md', latest);
    expect(await f.server.git.commitExists(f.vaultId, p)).toBe(false);
    if (rebuild)
      await f.core.rebuildFromServerMain();
    await f.core.mutateStaleProvenance(async (s: any) => {
      s.obligations['note.md'] = { base: p, generation: 1, signature: 'uncaptured' };
    });
    expect(await f.core.resolveRef(`refs/obts/stale-bases/${p}`)).toBe(p);
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    await f.core.pullAndApply(true);
    let q = await f.plugin.readQueue();
    if (!q.pending_commit) {
      const s = await f.plugin.readState();
      await f.core.queueStaleCohort(s.local_main, s.server_device_ref);
      q = await f.plugin.readQueue();
    }
    expect(q.pending_proposal_base).toBe(p);
    const c = (await f.plugin.readState()).local_main;
    expect(await f.core.isAncestor(p, c)).toBe(true);
    expect((await f.core.uploadQueuedCommit(q)).status).toBe('merged');
    await f.core.pullAndApply(true);
    expect(await f.canonical()).toBe(latest);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(latest);
  });
});

// Recovery And Rebuild: the rebuild writes no path whose visible bytes or
// absence equal the queued commit P's, so the user's own text stays in the note
// and an edit made right after the rebuild derives from it.
describe('rebuild keeps the bytes of a queued upload', () => {
  async function queuedOwnUpload() {
    const f = await fixture();
    await expire(f.core);
    await f.core.adapter.write('note.md', LOCAL);
    const p = await f.core.createLocalCommit('ordinary typed proposal');
    await f.core.writeQueue({ pending_commit: p, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
    return { ...f, p };
  }
  async function syncUntilSynced(f: Awaited<ReturnType<typeof fixture>>) {
    let status = '';
    for (let i = 0; i < 4 && status !== 'Synced'; i++) status = (await f.plugin.syncOnce()).status;
    expect(status).toBe('Synced');
  }

  it.each([false, true])('keeps the queued text visible and merges a same-line edit made after the rebuild without conflict; other note changed=%s', async (otherNote) => {
    const f = await queuedOwnUpload();
    // Another device changing a different note leaves one writer on note.md.
    if (otherNote) await f.remote(BASE, { 'untouched.md': 'other note changed elsewhere\n' });
    expect(await f.core.rebuildFromServerMain()).toMatchObject({ status: 'Ahead', preservedPendingCommit: f.p });
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(LOCAL);
    // Rule 2 control: a note the user did not touch takes the server's bytes.
    expect(await readFile(join(f.dir, 'untouched.md'), 'utf8')).toBe(otherNote ? 'other note changed elsewhere\n' : 'unchanged\n');
    const saved = await f.core.readStaleProvenance();
    expect(saved.obligations['note.md'].base).toBe(f.p);
    expect(saved.horizons.some((h: any) => h.touched.includes('note.md'))).toBe(false);
    const continued = LOCAL.replace('local', 'continued local');
    await f.core.adapter.write('note.md', continued);
    await syncUntilSynced(f);
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
    expect(await f.canonical()).toBe(continued);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(continued);
    expect(await f.canonical('untouched.md')).toBe(otherNote ? 'other note changed elsewhere\n' : 'unchanged\n');
  });

  it('uploads the kept queued text to main and settles its hold', async () => {
    const f = await queuedOwnUpload();
    await f.remote(BASE, { 'untouched.md': 'other note changed elsewhere\n' });
    await f.core.rebuildFromServerMain();
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(LOCAL);
    await syncUntilSynced(f);
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
    expect(await f.canonical()).toBe(LOCAL);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(LOCAL);
    // The hold retires through the ordinary handover once the bytes match main.
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    await markHorizonsExpired(f.core);
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    expect(await f.core.readStaleProvenance()).toMatchObject({ obligations: {}, horizons: [], held_proposals: [] });
    expect(await f.canonical()).toBe(LOCAL);
  });

  it('keeps a queued deletion absent through the rebuild and deletes it on main', async () => {
    const f = await fixture();
    await expire(f.core);
    await f.core.adapter.remove('untouched.md');
    const p = await f.core.createLocalCommit('ordinary deletion');
    await f.core.writeQueue({ pending_commit: p, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
    await f.core.rebuildFromServerMain();
    await expect(readFile(join(f.dir, 'untouched.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    await syncUntilSynced(f);
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
    await expect(readFile(join(f.dir, 'untouched.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(f.canonical('untouched.md')).rejects.toBeTruthy();
  });

  // Rule 2 control: another device's change to the same note is still merged
  // or kept in a protected conflict, never silently dropped.
  it.each(['other line', 'same line'] as const)('keeps another device\'s change to the same note on the %s', async (kind) => {
    const f = await queuedOwnUpload();
    const remote = kind === 'other line' ? REMOTE : BASE.replace('last', 'remote last');
    await f.remote(remote);
    await f.core.rebuildFromServerMain();
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(LOCAL);
    for (let i = 0; i < 4; i++) {
      if ((await f.plugin.syncOnce()).status === 'Synced') break;
      if ((await f.plugin.readState()).last_error_code === 'conflict_review_required') break;
    }
    if (kind === 'other line') {
      expect((await f.server.store.snapshot()).conflicts).toEqual([]);
      expect(await f.canonical()).toBe(MERGED);
      expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(MERGED);
    } else {
      expect((await f.plugin.readState()).last_error_code).toBe('conflict_review_required');
      expect(await f.canonical()).toBe(remote);
      expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(LOCAL);
    }
  });

  // A keep_server resolution of the conflicted upload keeps the server's bytes
  // on its paths (OBTS-SYNC-ACK-001): a file the rebuild kept and the user did
  // not touch again takes them, as it would without the rebuild.
  describe('when another device changed the same line', () => {
    const remoteLine = BASE.replace('last', 'remote last');
    async function conflictedAfterRebuild(editAfterRebuild: string | null) {
      const f = await queuedOwnUpload();
      await f.remote(remoteLine);
      await f.core.rebuildFromServerMain();
      expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(LOCAL);
      if (editAfterRebuild !== null) await f.core.adapter.write('note.md', editAfterRebuild);
      for (let i = 0; i < 4; i++) {
        if ((await f.plugin.syncOnce()).status === 'Synced') break;
        if ((await f.plugin.readState()).last_error_code === 'conflict_review_required') break;
      }
      expect((await f.plugin.readState()).last_error_code).toBe('conflict_review_required');
      expect(await f.canonical()).toBe(remoteLine);
      return f;
    }
    async function resolve(f: Awaited<ReturnType<typeof conflictedAfterRebuild>>, kind: 'keep_server' | 'use_device') {
      const open = (await f.server.store.snapshot()).conflicts.filter((row) => row.status === 'open');
      expect(open).toHaveLength(1);
      const conflictId = open[0]!.conflict_id;
      const review = await f.server.app.inject({ method: 'GET', headers: f.headers,
        url: `/api/v1/vaults/${f.vaultId}/conflicts/${conflictId}` });
      expect((await f.server.app.inject({ method: 'POST', headers: f.headers,
        url: `/api/v1/vaults/${f.vaultId}/conflicts/${conflictId}/resolve`,
        payload: { expected_main: review.json().conflict.expected_main, resolution_kind: kind } })).statusCode).toBe(200);
      await f.plugin.pollRemoteEventsAndApply();
    }
    async function settle(f: Awaited<ReturnType<typeof conflictedAfterRebuild>>) {
      let status = '';
      for (let i = 0; i < 4 && status !== 'Synced'; i++) {
        status = await f.plugin.syncOnce().then((result: any) => result.status, (error: any) => `error ${error.code}`);
        if ((await f.plugin.readState()).last_error_code === 'conflict_review_required') break;
      }
      return status;
    }

    it('keep_server: the kept note takes the server line and no second conflict is raised', async () => {
      const f = await conflictedAfterRebuild(null);
      await resolve(f, 'keep_server');
      expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(remoteLine);
      expect(await settle(f)).toBe('Synced');
      expect(await f.canonical()).toBe(remoteLine);
      expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(remoteLine);
      expect((await f.server.store.snapshot()).conflicts.map((row) => row.status)).toEqual(['resolved']);
      expect((await f.plugin.readState()).last_error_code).toBeNull();
    });

    it('keep_server: a note edited again after the rebuild stays local work and keeps the other device\'s line', async () => {
      const edited = LOCAL.replace('first', 'edited first');
      const f = await conflictedAfterRebuild(edited);
      await resolve(f, 'keep_server');
      expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(edited);
      // The edit derives from the conflicted upload, not from the server's
      // line, so it is proposed again as one protected conflict.
      expect(await settle(f)).toBe('error conflict_review_required');
      expect((await f.server.store.snapshot()).conflicts.map((row) => row.status)).toEqual(['resolved', 'open']);
      expect(await f.canonical()).toBe(remoteLine);
      expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(edited);
    });

    it('use_device: the kept note keeps the upload\'s bytes, main takes them and no second conflict is raised', async () => {
      const f = await conflictedAfterRebuild(null);
      await resolve(f, 'use_device');
      expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(LOCAL);
      expect(await settle(f)).toBe('Synced');
      expect(await f.canonical()).toBe(LOCAL);
      expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(LOCAL);
      expect((await f.server.store.snapshot()).conflicts.map((row) => row.status)).toEqual(['resolved']);
    });
  });


  // With nothing queued, the device's own accepted head, not the lagging
  // local_main, is what its visible bytes derive from.
  it('rebuilds between the acceptance of an own upload and its apply without claiming the pre-upload main', async () => {
    const f = await queuedOwnUpload();
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    expect(await f.plugin.readState()).toMatchObject({ local_head: f.p, local_main: f.m0 });
    const typed = LOCAL.replace('local', 'typed local');
    await f.core.adapter.write('note.md', typed);
    await f.core.rebuildFromServerMain();
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(typed);
    expect((await f.core.readStaleProvenance()).obligations['note.md'].base).toBe(f.p);
    const continued = typed.replace('first', 'continued first');
    await f.core.adapter.write('note.md', continued);
    await syncUntilSynced(f);
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
    expect(await f.canonical()).toBe(continued);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(continued);
  });
});

describe('apply clean check against the tracked base', () => {
  // OBTS-SYNC-ACK-001: on a path that still derives from the device's own
  // accepted commit P, the file is unedited only if it equals P's entry.
  async function queuedOwnCommit(bytes: string) {
    const f = await fixture();
    await f.core.adapter.write('note.md', bytes);
    const p = await f.core.createLocalCommit('own edit');
    await f.core.writeQueue({ pending_commit: p, pending_proposal_base: null, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
    await f.core.writeState({ ...await f.plugin.readState(), local_head: p });
    return { ...f, p };
  }
  async function syncUntilSettled(plugin: any) {
    for (let attempt = 0; attempt < 4; attempt += 1) if ((await plugin.syncOnce()).status === 'Synced') break;
  }

  // Counterexample D of the exact-base model, through a rebuild that keeps a
  // queued upload's divergent bytes but resets local_main: the user deleted
  // what the queued upload P had captured, so the file again equals
  // local_main's version. Before R2 the apply took that file as clean and
  // wrote P's text back.
  it('one writer: a deletion of a queued upload\'s text, kept by a rebuild, is not written back by the apply and reaches main', async () => {
    const f = await fixture();
    const typed = BASE.replace('unchanged middle', 'unchanged middle typed');
    await f.core.adapter.write('note.md', typed);
    const p = await f.core.createLocalCommit('typed before rebuild');
    await f.core.writeQueue({ pending_commit: p, pending_proposal_base: null, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
    await f.core.writeState({ ...await f.plugin.readState(), local_head: p });
    await f.core.adapter.write('note.md', BASE);
    await f.remote(BASE, { 'untouched.md': 'remote unrelated\n' });
    expect((await f.core.rebuildFromServerMain()).preservedPendingCommit).toBe(p);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(BASE);
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    expect(await f.canonical()).toBe(typed);
    await f.core.pullAndApply(true);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(BASE);
    for (let attempt = 0; attempt < 4; attempt += 1) if ((await f.plugin.syncOnce()).status === 'Synced') break;
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(BASE);
    expect(await f.canonical()).toBe(BASE);
    expect(await f.canonical('untouched.md')).toBe('remote unrelated\n');
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
  });

  // Same rule without a rebuild: P is accepted and another device then changes
  // a different line of the note, so the apply must write the note. The file
  // equals local_main's version only because the user deleted P's text.
  it('one writer\'s deletion of its accepted text survives another device\'s later change to the same note', async () => {
    const typed = BASE.replace('unchanged middle', 'unchanged middle typed');
    const f = await queuedOwnCommit(typed);
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    await f.core.adapter.write('note.md', BASE);
    await f.remote(typed.replace('first', 'remote'));
    await f.core.pullAndApply(true);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(BASE);
    // The deletion derives from P, not from the target that carries the other
    // device's line: claiming the target would overwrite that line.
    expect((await f.plugin.readQueue()).pending_proposal_base).toBe(f.p);
    await syncUntilSettled(f.plugin);
    expect(await f.canonical()).toBe(REMOTE);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(REMOTE);
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
  });

  // Control: the rebuild keeps the queued upload's bytes (Recovery And
  // Rebuild) and holds the note as P-derived work, and the client restarts
  // before the upload. The file still equals P's entry, so the apply writes
  // P's accepted text and nothing is proposed again.
  it('keeps a queued upload\'s text through a rebuild and a restart, and writes its accepted text (control)', async () => {
    const typed = BASE.replace('unchanged middle', 'unchanged middle typed');
    const f = await queuedOwnCommit(typed);
    await f.remote(BASE, { 'untouched.md': 'remote unrelated\n' });
    expect((await f.core.rebuildFromServerMain()).preservedPendingCommit).toBe(f.p);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(typed);
    expect(await readFile(join(f.dir, 'untouched.md'), 'utf8')).toBe('remote unrelated\n');
    const restarted = await f.restart();
    expect((await restarted.core.uploadQueuedCommit(await restarted.plugin.readQueue())).status).toBe('merged');
    await restarted.core.pullAndApply(true);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(typed);
    await syncUntilSettled(restarted.plugin);
    expect(await f.canonical()).toBe(typed);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(typed);
    expect(await f.canonical('untouched.md')).toBe('remote unrelated\n');
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
  });

  // Control: the file still holds P's accepted bytes, so another device's
  // later change to it, and to a note outside P, is applied.
  it('applies another device\'s change to a file that still holds the accepted own bytes (control)', async () => {
    const f = await queuedOwnCommit(LOCAL);
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    await f.remote(MERGED, { 'untouched.md': 'remote unrelated\n' });
    await f.core.pullAndApply(true);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(MERGED);
    expect(await readFile(join(f.dir, 'untouched.md'), 'utf8')).toBe('remote unrelated\n');
    await syncUntilSettled(f.plugin);
    expect(await f.canonical()).toBe(MERGED);
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
  });

  // Control: the user kept typing after P's capture, so the file is edited and
  // the apply defers it; the next upload merges with another device's change.
  it('defers a file edited after the accepted own commit and merges another device\'s change (control)', async () => {
    const f = await queuedOwnCommit(LOCAL);
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    const continued = LOCAL.replace('unchanged middle', 'unchanged middle continued');
    await f.core.adapter.write('note.md', continued);
    await f.remote(MERGED);
    await f.core.pullAndApply(true);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(continued);
    await syncUntilSettled(f.plugin);
    const merged = MERGED.replace('unchanged middle', 'unchanged middle continued');
    expect(await f.canonical()).toBe(merged);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(merged);
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
  });

  // Control: a conflicted own commit is not accepted, even though the
  // keep_server resolution makes it an ancestor of the target. The user then
  // deleted its text, so the file equals local_main's version: the apply writes
  // the bytes the server kept instead of proposing the file on top of them.
  it('writes the bytes keep_server kept over a conflicted own commit whose text the user deleted (control)', async () => {
    const typed = BASE.replace('unchanged middle', 'unchanged middle typed');
    const kept = BASE.replace('unchanged middle', 'unchanged middle remote');
    const f = await queuedOwnCommit(typed);
    await f.remote(kept);
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('conflicted');
    await f.core.adapter.write('note.md', BASE);
    const conflict = (await f.server.store.snapshot()).conflicts.find((row) => row.status === 'open')!;
    const review = await f.server.app.inject({ method: 'GET', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${conflict.conflict_id}` });
    await f.server.app.inject({ method: 'POST', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${conflict.conflict_id}/resolve`,
      payload: { expected_main: review.json().conflict.expected_main, resolution_kind: 'keep_server' } });
    await f.plugin.pollRemoteEventsAndApply();
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(kept);
    await syncUntilSettled(f.plugin);
    expect(await f.canonical()).toBe(kept);
    expect((await f.server.store.snapshot()).conflicts.filter((row) => row.status === 'open')).toEqual([]);
  });
});

describe('continued authoring after an acknowledged proposal', () => {
  // The acknowledged target settled the device's own bytes there, so a
  // continuation derives from P, not from P's older recorded proposal base.
  async function acceptedCarriedCohort() {
    const f = await fixture();
    await f.core.adapter.write('note.md', LOCAL);
    await f.core.mutateStaleProvenance(async (saved: any) => {
      saved.obligations['note.md'] = { base: f.m0, generation: 0, signature: 'uncaptured' };
    });
    expect(await f.core.queueStaleCohort(f.m0, f.m0)).toBe(true);
    const p = (await f.plugin.readQueue()).pending_commit!;
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    const target = (await f.server.git.getRef(f.vaultId, 'refs/heads/main'))!;
    const saved = await f.core.readStaleProvenance();
    expect(saved.accepted_proposal).toEqual({ commit: p, base: f.m0 });
    expect(saved.intent.captures['note.md']).toBe(saved.obligations['note.md'].generation);
    return { ...f, p, target };
  }

  it('settles a cohort path the target carries exactly as P', async () => {
    const f = await acceptedCarriedCohort();
    await f.core.preApplyAuthoringBase(await f.plugin.readState(), f.target);
    const saved = await f.core.readStaleProvenance();
    expect(saved.obligations).toEqual({});
    expect(saved.horizons.filter((h: any) => h.touched.includes('note.md'))).toEqual([]);
  });

  // R1: whatever re-based the path after P's capture cancels the settlement.
  it.each(['a live horizon', 'a reclassified obligation'] as const)('keeps the recorded base of a carried cohort path re-based after the capture by %s', async (kind) => {
    const f = await acceptedCarriedCohort();
    await f.core.mutateStaleProvenance(async (saved: any) => {
      if (kind === 'a live horizon') saved.horizons.push({ apply_id: 'apply_after_capture', base: f.m0, touched: ['note.md'], expiry: Date.now() + HORIZON_LIVE_MS });
      else saved.obligations['note.md'].generation += 1;
    });
    await f.core.preApplyAuthoringBase(await f.plugin.readState(), f.target);
    const saved = await f.core.readStaleProvenance();
    expect(saved.obligations['note.md'].base).toBe(f.m0);
    expect(saved.horizons.filter((h: any) => h.touched.includes('note.md')).every((h: any) => !h.held_bases?.['note.md'])).toBe(true);
  });

  // Counterexample C of the exact-base model: an OBTS apply wrote another
  // device's change, a second local program edited the file and was captured
  // as P, then an editor still showing the pre-apply note saved over it. P is
  // accepted unchanged, but the file no longer derives from P.
  it('keeps another device\'s and a second writer\'s text when a stale editor saves after the capture of an accepted cohort', async () => {
    const f = await fixture();
    await f.remote();
    await f.core.pullAndApply(true);
    await f.core.mutateStaleProvenance(async (saved: any) => {
      for (const h of saved.horizons) if (h.touched.includes('note.md')) h.expiry = Date.now() + HORIZON_LIVE_MS;
    });
    const secondWriter = REMOTE.replace('last', 'second writer');
    await f.core.adapter.write('note.md', secondWriter);
    const applied = await f.plugin.readState();
    expect(await f.core.queueStaleCohort(applied.local_main, applied.server_device_ref)).toBe(true);
    const q = await f.plugin.readQueue();
    expect(q.pending_proposal_base).toBe(f.m0);
    const staleSave = BASE.replace('unchanged middle', 'typed in a stale view');
    await f.core.adapter.write('note.md', staleSave);
    expect((await f.core.uploadQueuedCommit(q)).status).toBe('merged');
    expect(await f.canonical()).toBe(secondWriter);
    const accepted = await f.plugin.readState();
    const pulled = await f.core.pull(accepted.vault_id, accepted.device_id, await f.core.readDeviceToken(), accepted.local_main, 'latest', 0);
    await f.core.importPack(pulled.packfile);
    expect(await f.core.preApplyAuthoringBase(accepted, pulled.manifest.target_main)).toBe(q.pending_commit);
    expect((await f.provenance()).obligations['note.md']?.base).toBe(f.m0);

    await f.core.pullAndApply(true);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(staleSave);
    const state = await f.plugin.readState();
    await f.core.queueStaleCohort(state.local_main, state.server_device_ref);
    const next = await f.plugin.readQueue();
    expect(next.pending_proposal_base).toBe(f.m0);
    const result = await f.core.uploadQueuedCommit(next);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(staleSave);
    if (result.status === 'merged') {
      expect(await f.canonical()).toBe('remote\n\ntyped in a stale view\n\nsecond writer\n');
    } else {
      expect(result.status).toBe('conflicted');
      expect(await f.canonical()).toBe(secondWriter);
    }
  });

  it('settles the carried cohort of an accepted stale proposal so continued typing goes up without an explicit base', async () => {
    const f = await fixture();
    await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', MERGED);
    await expire(f.core);
    const q = await f.plugin.readQueue();
    expect(q.pending_proposal_base).toBe(f.m0);
    const continued = MERGED.replace('local', 'local continued');
    const real = (f.server.sync as any).mergeDeviceCommit.bind(f.server.sync);
    let typed = false;
    vi.spyOn(f.server.sync as any, 'mergeDeviceCommit').mockImplementation(async (...args: any[]) => {
      if (!typed) {
        typed = true;
        await f.core.adapter.write('note.md', continued);
        await f.plugin.recordLocalChangeHint(['note.md']);
      }
      return real(...args);
    });
    expect((await f.core.uploadQueuedCommit(q)).status).toBe('merged');
    expect(typed).toBe(true);
    const modes: string[] = [];
    const noteMode = f.core.noteSyncTimingApplyMode.bind(f.core);
    f.core.noteSyncTimingApplyMode = (mode: string) => { modes.push(mode); return noteMode(mode); };
    await f.core.pullAndApply(true);
    expect(modes).toEqual(['ref_only']);
    expect((await f.provenance()).obligations).toEqual({});
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(continued);

    const uploaded: any[] = [];
    const upload = f.core.uploadQueuedCommit.bind(f.core);
    f.core.uploadQueuedCommit = async (queue: any, ...rest: any[]) => { uploaded.push(queue); return upload(queue, ...rest); };
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    expect(uploaded.length).toBeGreaterThan(0);
    expect(uploaded.every((queue) => !queue.pending_proposal_base)).toBe(true);
    expect(await f.canonical()).toBe(continued);
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
  });

  // OBTS-SYNC-RENAME-001: a rename recorded while a stale cohort P uploads is
  // lowered to P's recorded base by P's own obligation on the source. Once the
  // pre-apply settlement ends that doubt, the pair advances to P; otherwise P's
  // own edit would conflict with the same-line typing in the renamed note.
  async function renameDuringStaleUpload() {
    const f = await fixture();
    await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', MERGED);
    await expire(f.core);
    const q = await f.plugin.readQueue();
    expect(q.pending_proposal_base).toBe(f.m0);
    const continued = MERGED.replace('local', 'local continued');
    const real = (f.server.sync as any).mergeDeviceCommit.bind(f.server.sync);
    let renamed = false;
    vi.spyOn(f.server.sync as any, 'mergeDeviceCommit').mockImplementation(async (...args: any[]) => {
      if (!renamed) {
        renamed = true;
        await f.core.adapter.rename('note.md', 'renamed.md');
        await f.core.recordLocalRenameHint('note.md', 'renamed.md');
        await f.core.adapter.write('renamed.md', continued);
        await f.plugin.recordLocalChangeHint(['renamed.md']);
      }
      return real(...args);
    });
    expect((await f.core.uploadQueuedCommit(q)).status).toBe('merged');
    expect(renamed).toBe(true);
    // Lowered at record time to P's recorded base by P's own obligation on note.md.
    expect((await f.provenance()).rename_pairs[0].base).toBe(f.m0);
    return { ...f, q, continued };
  }

  async function preApplyLatest(f: Awaited<ReturnType<typeof fixture>>) {
    const state = await f.plugin.readState();
    const pulled = await f.core.pull(state.vault_id, state.device_id, await f.core.readDeviceToken(), state.local_main, 'latest', 0);
    await f.core.importPack(pulled.packfile);
    return await f.core.preApplyAuthoringBase(state, pulled.manifest.target_main);
  }

  it('one writer: a rename during the upload of a stale cohort plus same-line typing merges at the accepted cohort', async () => {
    const f = await renameDuringStaleUpload();
    const { q, continued } = f;
    await f.core.pullAndApply(true);
    // The apply's tail queues the rename cohort; it should claim P.
    expect((await f.plugin.readQueue()).pending_proposal_base).toBe(q.pending_commit);
    for (let attempt = 0; attempt < 4 && !(await f.plugin.readState()).last_error_code; attempt += 1) {
      if ((await f.plugin.syncOnce()).status === 'Synced') break;
    }
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
    expect(await f.canonical('renamed.md')).toBe(continued);
    await expect(f.canonical()).rejects.toThrow();
  });

  // R1 for the lowered pair: an endpoint re-based after P's capture is not
  // settled, so the pair keeps P's recorded base.
  it.each(['a live horizon', 'a reclassified obligation'] as const)('keeps the recorded pair base of a rename during a stale upload when the source has %s', async (kind) => {
    const f = await renameDuringStaleUpload();
    await f.core.mutateStaleProvenance(async (saved: any) => {
      if (kind === 'a live horizon') saved.horizons.push({ apply_id: 'apply_after_capture', base: f.m0, touched: ['note.md'], expiry: Date.now() + HORIZON_LIVE_MS });
      else saved.obligations['note.md'].generation += 1;
    });
    expect(await preApplyLatest(f)).toBe(f.q.pending_commit);
    const saved = await f.provenance();
    expect(saved.rename_pairs[0].base).toBe(f.m0);
    expect(saved.obligations['note.md'].base).toBe(f.m0);
  });

  it('keeps another device\'s source edit made after a stale upload that carried a rename', async () => {
    const f = await renameDuringStaleUpload();
    const other = MERGED.replace('unchanged middle', 'other device middle');
    await f.remote(other);
    expect(await preApplyLatest(f)).toBe(f.q.pending_commit);
    // C no longer carries P's source bytes: nothing settles, the pair keeps P's recorded base.
    expect((await f.provenance()).rename_pairs[0].base).toBe(f.m0);
    await f.core.pullAndApply(true);
    let result: any = null;
    for (let attempt = 0; attempt < 4 && !['Synced', 'Conflict resolution needed'].includes(result?.status); attempt += 1) {
      result = await f.plugin.syncOnce();
    }
    expect(await readFile(join(f.dir, 'renamed.md'), 'utf8')).toBe(f.continued);
    if (result.status === 'Synced') {
      expect(await f.canonical('renamed.md')).toContain('other device middle');
      expect(await f.canonical('renamed.md')).toContain('local continued');
    } else {
      expect(result.status).toBe('Conflict resolution needed');
      expect((await f.server.store.snapshot()).conflicts.length).toBeGreaterThan(0);
      expect(await f.canonical()).toBe(other);
    }
  });

  it('keeps the recorded base where the target merged another device\'s change into the cohort path', async () => {
    const f = await fixture();
    await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    await expire(f.core);
    const q = await f.plugin.readQueue();
    const typedText = LOCAL.replace('local', 'local typed');
    const real = (f.server.sync as any).mergeDeviceCommit.bind(f.server.sync);
    let typed = false;
    vi.spyOn(f.server.sync as any, 'mergeDeviceCommit').mockImplementation(async (...args: any[]) => {
      if (!typed) {
        typed = true;
        await f.core.adapter.write('note.md', typedText);
        await f.plugin.recordLocalChangeHint(['note.md']);
      }
      return real(...args);
    });
    expect((await f.core.uploadQueuedCommit(q)).status).toBe('merged');
    expect(await f.canonical()).toBe(MERGED);
    const state = await f.plugin.readState();
    const pulled = await f.core.pull(state.vault_id, state.device_id, await f.core.readDeviceToken(), state.local_main, 'latest', 0);
    await f.core.importPack(pulled.packfile);
    expect(await f.core.preApplyAuthoringBase(state, pulled.manifest.target_main)).toBe(q.pending_commit);
    expect((await f.provenance()).obligations['note.md'].base).toBe(f.m0);
    await f.core.pullAndApply(true);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(typedText);
    let result: any = null;
    for (let attempt = 0; attempt < 4 && !['Synced', 'Conflict resolution needed'].includes(result?.status); attempt += 1) {
      result = await f.plugin.syncOnce();
    }
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(typedText);
    if (result.status === 'Synced') expect(await f.canonical()).toContain('remote');
    else expect(await f.canonical()).toBe(MERGED);
  });

  it('still proposes a stale editor buffer at the pre-apply base when the apply of P writes its path', async () => {
    const f = await fixture();
    await f.remote();
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', MERGED);
    await expire(f.core);
    const q = await f.plugin.readQueue();
    expect(q.pending_proposal_base).toBe(f.m0);
    const p = q.pending_commit;
    expect((await f.core.uploadQueuedCommit(q)).status).toBe('merged');
    await f.remote(MERGED, { 'untouched.md': 'second remote untouched\n' });
    const staleBuffer = 'unchanged\ntyped in a stale view\n';
    openEditor(f, 'untouched.md', () => staleBuffer);
    await f.core.pullAndApply(true);
    // The post-apply flush writes the stale view back inside the horizon.
    await f.core.flushEditorBuffersToDisk();
    expect(await readFile(join(f.dir, 'untouched.md'), 'utf8')).toBe(staleBuffer);
    expect((await f.provenance()).obligations['note.md']).toBeUndefined();
    const state = await f.plugin.readState();
    expect(await f.core.queueStaleCohort(state.local_main, state.server_device_ref)).toBe(true);
    const next = await f.plugin.readQueue();
    expect(next.pending_proposal_base).toBe(p);
    const result = await f.core.uploadQueuedCommit(next);
    expect(await readFile(join(f.dir, 'untouched.md'), 'utf8')).toBe(staleBuffer);
    if (result.status === 'merged') {
      expect(await f.canonical('untouched.md')).toContain('second remote untouched');
      expect(await f.canonical('untouched.md')).toContain('typed in a stale view');
    } else {
      expect(result.status).toBe('conflicted');
      expect(await f.canonical('untouched.md')).toBe('second remote untouched\n');
    }
  });

  it('keeps the recorded base when older independent evidence overlaps a cohort path', async () => {
    const f = await fixture();
    await f.core.adapter.write('later.md', 'later authoring commit\n');
    const p = await f.core.createLocalCommit('later authoring commit');
    expect(p).not.toBeNull();
    const older = (saved: any) => f.core.staleCohortPathHasOlderEvidence(saved, 'dir/note.md', p, f.m0);
    const saved = (overrides: any) => ({ obligations: {}, horizons: [], held_proposals: [], rename_pairs: [], intent: null, ...overrides });
    expect(await older(saved({}))).toBe(false);
    // P's own obligation or horizon at its recorded base is the cohort path itself.
    expect(await older(saved({ obligations: { 'dir/note.md': { base: f.m0 } } }))).toBe(false);
    expect(await older(saved({ horizons: [{ touched: ['dir/note.md'], base: f.m0 }] }))).toBe(false);
    // An overlapping path, a pending pair, a held fallback, or another commit's
    // frozen capture each own older authoring history for the same path.
    expect(await older(saved({ obligations: { dir: { base: f.m0 } } }))).toBe(true);
    expect(await older(saved({ horizons: [{ touched: ['dir'], base: f.m0 }] }))).toBe(true);
    expect(await older(saved({ rename_pairs: [{ source_path: 'dir/note.md', destination_path: 'dir/other.md' }] }))).toBe(true);
    // A pending pair whose base lies between P's recorded base and P is not.
    expect(await older(saved({ rename_pairs: [{ source_path: 'dir/note.md', destination_path: 'dir/other.md', base: f.m0 }] }))).toBe(false);
    expect(await older(saved({ rename_pairs: [{ source_path: 'dir/note.md', destination_path: 'dir/other.md', base: p }] }))).toBe(false);
    const sibling = await siblingCommit(f.core, f.m0);
    expect(await older(saved({ rename_pairs: [{ source_path: 'dir/note.md', destination_path: 'dir/other.md', base: sibling }] }))).toBe(true);
    expect(await older(saved({ held_proposals: [{ commit: f.m0, fallbacks: { 'dir/note.md': f.m0 } }] }))).toBe(true);
    expect(await older(saved({ intent: { commit: f.m0, captures: { 'dir/note.md': 1 }, rename_pairs: [] } }))).toBe(true);
    expect(await older(saved({ intent: { commit: f.m0, captures: {}, rename_pairs: [{ source_path: 'dir/note.md', destination_path: 'dir/other.md' }] } }))).toBe(true);
  });

  // A rename recorded while P uploads names the pre-P main. It may rebase onto P
  // only while both P and the acknowledged target still carry its endpoints.
  it.each([true, false])('rebases a rename recorded during a stale upload onto P; endpoints-carried=%s', async (carried) => {
    const f = await fixture();
    const c = await f.remote(REMOTE, carried ? {} : { 'untouched.md': 'remote replacement\n' });
    await f.core.pullAndApply(true);
    await f.core.adapter.write('note.md', LOCAL);
    await f.core.queueStaleCohort(c, f.m0);
    const q = await f.plugin.readQueue();
    const p = q.pending_commit!;
    const pair = async () => {
      const saved: any = await f.core.readStaleProvenance();
      return [...saved.rename_pairs, ...(saved.intent?.rename_pairs || [])]
        .find((candidate: any) => candidate.source_path === 'untouched.md');
    };
    const real = (f.server.sync as any).mergeDeviceCommit.bind(f.server.sync);
    let renamed = false;
    vi.spyOn(f.server.sync as any, 'mergeDeviceCommit').mockImplementation(async (...args: any[]) => {
      if (!renamed) {
        renamed = true;
        await f.core.adapter.rename('untouched.md', 'other.md');
        await f.core.recordLocalRenameHint('untouched.md', 'other.md');
      }
      return real(...args);
    });
    expect((await f.core.uploadQueuedCommit(q)).status).toBe('merged');
    const recorded = (await pair()).base;
    await f.core.pullAndApply(true);
    // OBTS-SYNC-OWN-001: a carried pair advanced to P claims local_main, P's
    // unchanged integration, when its cohort is queued.
    expect((await pair()).base).toBe(carried ? (await f.plugin.readState()).local_main : recorded);
    if (carried) {
      expect(recorded).toBe(c);
      for (let attempt = 0; attempt < 4 && !(await f.plugin.readState()).last_error_code; attempt += 1) {
        if ((await f.plugin.syncOnce()).status === 'Synced') break;
      }
      expect((await f.server.store.snapshot()).conflicts).toEqual([]);
      expect(await readFile(join(f.dir, 'other.md'), 'utf8')).toBe('unchanged\n');
      await expect(readFile(join(f.dir, 'untouched.md'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await f.canonical('other.md')).toBe('unchanged\n');
    } else {
      // The target's endpoint differs from P, so the rename keeps its own base.
      expect(await f.canonical('untouched.md')).toBe('remote replacement\n');
    }
  });
});

async function ordinaryHeldFixture() {
  const f = await fixture();
  await expire(f.core);
  await f.core.adapter.write('note.md', LOCAL);
  const p = await f.core.createLocalCommit('ordinary typed proposal');
  await f.core.writeQueue({ pending_commit: p, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
  const latest = LOCAL.replace('local', 'continued local');
  await f.core.adapter.write('note.md', latest);
  return { ...f, p, latest };
}
async function syncHeldExactly(f: Awaited<ReturnType<typeof ordinaryHeldFixture>>, plugin = f.plugin) {
  let status = '';
  for (let i = 0; i < 4 && status !== 'Synced'; i++)
    status = (await plugin.syncOnce()).status;
  expect(status).toBe('Synced');
  expect(await f.canonical()).toBe(f.latest);
  expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(f.latest);
}
it.each(['held-rebuild', 'accepted-record', 'accepted-clear'] as const)('keeps held-P identity across SIGKILL at %s', async (seam) => {
  const f = await ordinaryHeldFixture();
  if (seam !== 'held-rebuild')
    await f.core.rebuildFromServerMain();
  const child = fork('tests/fixtures/stale-proposal-child.mjs', [f.dir, f.url, seam], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  try {
    expect(await awaitChildSeam(child, 'Held publication seam')).toMatchObject({ seam });
    const killed = new Promise((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
    child.kill('SIGKILL');
    expect(await killed).toBe('SIGKILL');
  }
  finally {
    if (child.exitCode === null)
      child.kill('SIGKILL');
  }
  const next = await f.restart();
  expect((await next.core.readStaleProvenance()).held_proposals[0]).toMatchObject({ commit: f.p, recorded_main: f.m0, fallbacks: { 'note.md': f.m0 } });
  expect(await next.core.resolveRef(`refs/obts/stale-bases/${f.p}`)).toBe(f.p);
  await syncHeldExactly(f, next.plugin);
});
it('falls back held work to the recorded pre-rebuild base when P conflicts', async () => {
  const f = await ordinaryHeldFixture();
  const remote = LOCAL.replace('local', 'remote same line');
  await f.remote(remote);
  await f.core.rebuildFromServerMain();
  expect((await f.core.readStaleProvenance()).held_proposals[0].fallbacks['note.md']).toBe(f.m0);
  expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('conflicted');
  expect((await f.core.readStaleProvenance()).obligations['note.md'].base).toBe(f.m0);
  expect(await f.canonical()).toBe(remote);
  expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(f.latest);
});
it.each(['replacement-intent', 'replacement-ref'] as const)('carries held P through root-policy %s and restart', async (seam) => {
  const f = await ordinaryHeldFixture();
  await f.core.rebuildFromServerMain();
  await f.core.adapter.write('.gitignore', 'excluded.md\n');
  const child = fork('tests/fixtures/stale-proposal-child.mjs', [f.dir, f.url, seam], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  try {
    expect(await awaitChildSeam(child, 'Held replacement seam')).toMatchObject({ seam });
    const killed = new Promise((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
    child.kill('SIGKILL');
    expect(await killed).toBe('SIGKILL');
  }
  finally {
    if (child.exitCode === null)
      child.kill('SIGKILL');
  }
  const next = await f.restart();
  const q = await next.plugin.readQueue();
  expect(q.pending_commit).not.toBe(f.p);
  expect(q.pending_proposal_base).toBeNull();
  expect((await next.core.readStaleProvenance()).held_proposals[0]).toMatchObject({ commit: q.pending_commit, fallbacks: { 'note.md': f.m0 } });
  await syncHeldExactly(f, next.plugin);
});
it.each(['obligation', 'horizon'] as const)('keeps an earlier independent %s older than held P', async (kind) => {
  const f = await ordinaryHeldFixture();
  await f.core.mutateStaleProvenance(async (saved: any) => {
    if (kind === 'obligation')
      saved.obligations['note.md'] = { base: f.m0, generation: 1, signature: 'uncaptured' };
    else
      saved.horizons.push({ apply_id: 'apply_earlier_independent', base: f.m0, touched: ['note.md'], expiry: Date.now() + 60000 });
  });
  await f.core.rebuildFromServerMain();
  expect((await f.core.readStaleProvenance()).obligations['note.md'].base).toBe(f.m0);
  await f.core.uploadQueuedCommit(await f.plugin.readQueue());
  await f.core.pullAndApply(true);
  expect((await f.plugin.readQueue()).pending_proposal_base).toBe(f.m0);
  expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('conflicted');
  expect(await f.canonical()).toBe(LOCAL);
  expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(f.latest);
});
it('keeps held deletion and a directory replacement visible through acceptance', async () => {
  const f = await ordinaryHeldFixture();
  await f.core.adapter.remove('note.md');
  await f.core.adapter.mkdir('note.md');
  await f.core.adapter.write('note.md/child.md', 'continued child\n');
  await f.core.rebuildFromServerMain();
  const held = (await f.core.readStaleProvenance()).held_proposals[0];
  expect(held.fallbacks).toEqual({ 'note.md': f.m0, 'note.md/child.md': f.m0 });
  expect(await readFile(join(f.dir, 'note.md/child.md'), 'utf8')).toBe('continued child\n');
  let status = '';
  for (let i = 0; i < 4 && status !== 'Synced'; i++)
    status = (await f.plugin.syncOnce()).status;
  expect(status).toBe('Synced');
  expect(await f.canonical('note.md/child.md')).toBe('continued child\n');
  expect((await f.core.listTreeBlobOids((await f.plugin.readState()).local_main)).has('note.md')).toBe(false);
  expect(await readFile(join(f.dir, 'note.md/child.md'), 'utf8')).toBe('continued child\n');
});
it('holds continued work when rebuild discovers P already accepted', async () => {
  const f = await ordinaryHeldFixture();
  await f.core.uploadQueuedCommit(await f.plugin.readQueue());
  await f.core.writeQueue({ pending_commit: f.p, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
  await f.core.rebuildFromServerMain();
  await syncHeldExactly(f);
});
it.each([null, {}, { commit: 'bad' }])('fails closed on malformed held evidence %j', async (held) => {
  const f = await ordinaryHeldFixture();
  await f.core.rebuildFromServerMain();
  const saved = await f.core.readStaleProvenance();
  saved.held_proposals = [held];
  await writeFile(join(f.dir, '.obts', 'stale-provenance.json'), JSON.stringify(saved));
  await expect(f.core.readStaleProvenance()).rejects.toMatchObject({ code: 'stale_provenance_corrupt' });
});
// Recovery And Rebuild: the note still holds P's bytes, so the rebuild keeps
// them and holds the note as P-derived work instead of resetting it.
it.each(['replacement-intent', 'replacement-ref'] as const)('recovers root-policy replacement after a rebuild that kept the queued text at %s', async (seam) => {
  const f = await ordinaryHeldFixture();
  await f.core.adapter.write('note.md', LOCAL);
  await f.core.rebuildFromServerMain();
  expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(LOCAL);
  expect((await f.core.readStaleProvenance()).held_proposals.map((h: any) => [h.commit, Object.keys(h.fallbacks)]))
    .toEqual([[f.p, ['note.md']]]);
  await f.core.adapter.write('.gitignore', 'excluded.md\n');
  const child = fork('tests/fixtures/stale-proposal-child.mjs', [f.dir, f.url, seam], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  try {
    expect(await awaitChildSeam(child, 'Reset replacement seam')).toMatchObject({ seam });
    const killed = new Promise((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
    child.kill('SIGKILL');
    expect(await killed).toBe('SIGKILL');
  }
  finally {
    if (child.exitCode === null)
      child.kill('SIGKILL');
  }
  const next = await f.restart();
  expect((await next.plugin.readQueue()).pending_commit).not.toBe(f.p);
  await syncHeldExactly({ ...f, latest: LOCAL }, next.plugin);
});
it('reconstructs ordinary held P from immutable queue evidence during corrupt-evidence repair', async () => {
  const f = await ordinaryHeldFixture();
  await writeFile(join(f.dir, '.obts', 'stale-provenance.json'), '{broken');
  const next = await f.restart();
  await next.core.rebuildFromServerMain();
  expect((await next.core.readStaleProvenance()).held_proposals[0].commit).toBe(f.p);
  expect((await next.core.readStaleProvenance()).obligations['note.md'].base).toBe(f.p);
  await syncHeldExactly(f, next.plugin);
});
it('preserves unproven empty-directory intents at a conservative fallback base', async () => {
  const f = await ordinaryHeldFixture();
  await f.core.adapter.mkdir('empty');
  await f.core.reconcileDirectoryState(await f.core.scanSyncableFiles(), (await f.core.listLocalVaultInventory('')).directories);
  const before = (await f.core.readDirectoryState()).pending_intents.filter((i: any) => i.path === 'empty');
  expect(before).toHaveLength(1);
  await f.core.rebuildFromServerMain();
  expect((await f.core.readStaleProvenance()).held_proposals[0].footprint).not.toContain('empty');
  expect((await f.core.readDirectoryState()).pending_intents.filter((i: any) => i.path === 'empty')).toEqual(before);
  await syncHeldExactly(f);
  expect((await f.core.listLocalVaultInventory('')).directories).toContain('empty');
  expect((await f.core.readDirectoryState()).pending_intents.filter((i: any) => i.path === 'empty')).toEqual([]);
});
it('retains the directory fallback when remote adds a descendant before rebuild', async () => {
  const f = await fixture();
  await f.core.adapter.mkdir('empty');
  expect((await f.plugin.syncOnce()).status).toBe('Synced');
  await expire(f.core);
  const recordedMain = (await f.plugin.readState()).local_main;
  await f.core.adapter.write('note.md', LOCAL);
  const p = await f.core.createLocalCommit('ordinary P before directory removal');
  await f.core.writeQueue({ pending_commit: p, expected_device_ref: (await f.plugin.readState()).server_device_ref, status: 'queued_local', attempts: 0 });
  await f.core.adapter.rmdir('empty', true);
  await f.core.reconcileDirectoryState(await f.core.scanSyncableFiles(), (await f.core.listLocalVaultInventory('')).directories);
  const intent = (await f.core.readDirectoryState()).pending_intents.find((i: any) => i.path === 'empty');
  expect(intent.op).toBe('delete');
  expect(intent.base_main).toBe(recordedMain);
  await f.remote(BASE, { 'empty/remote.md': 'remote descendant\n' });
  await f.core.rebuildFromServerMain();
  expect((await f.core.readStaleProvenance()).obligations.empty.base).toBe(recordedMain);
  expect((await f.core.readStaleProvenance()).held_proposals.some((h: any) => Object.hasOwn(h.fallbacks, 'empty'))).toBe(false);
  const result = await f.core.uploadQueuedCommit(await f.plugin.readQueue());
  expect(result.status).toBe('merged');
  // Existing stale-descendant tombstone policy retains independently authored bytes.
  expect(await f.canonical('empty/remote.md')).toBe('remote descendant\n');
  expect(await f.canonical()).toBe(LOCAL);
});

it('falls back when held P has no matching durable queue or accepted owner', async () => {
  const f = await ordinaryHeldFixture();
  await f.core.rebuildFromServerMain();
  await f.core.writeQueue({ pending_commit: null, expected_device_ref: f.m0, status: 'queued_local', attempts: 0, changed_paths: ['note.md'] });
  const remote = LOCAL.replace('local', 'independent remote');
  await f.remote(remote);
  let status = '';
  for (let i = 0; i < 4; i++) {
    status = (await f.plugin.syncOnce()).status;
    if ((await f.plugin.readState()).last_error_code === 'conflict_review_required') break;
  }
  expect((await f.plugin.readState()).last_error_code).toBe('conflict_review_required');
  expect(status).not.toBe('Synced');
  expect(await f.canonical()).toBe(remote);
  expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(f.latest);
});

it.each(['recorded_main', 'terminal_main', 'queued_replacement'] as const)('rejects missing or inconsistent held %s evidence', async (kind) => {
  const f = await ordinaryHeldFixture(); await f.core.rebuildFromServerMain();
  const saved = await f.core.readStaleProvenance();
  if (kind === 'recorded_main') delete saved.held_proposals[0].recorded_main;
  else if (kind === 'terminal_main') saved.held_proposals[0].outcome = 'merged';
  else delete saved.queued_replacement;
  await writeFile(join(f.dir, '.obts', 'stale-provenance.json'), JSON.stringify(saved));
  await expect(f.core.readStaleProvenance()).rejects.toMatchObject({ code: 'stale_provenance_corrupt' });
});

// F5 must classify from the original protected refs, before publishing repair pins.
// OBTS-SYNC-STALE-001 touched footprint: the pull manifest echoes the device's
// own accepted folder change as directory intents for folders that are already
// on disk. The apply changes nothing there, so a note edited below them during
// the pull is ordinary work on the accepted commit, not a stale cohort.
describe('an edit during the pull of the device\'s own accepted folder change', () => {
  const NOTE = 'w/n.md';
  async function ownFolderFixture() {
    const f = await fixture();
    await f.core.adapter.mkdir('w');
    await f.core.adapter.write(NOTE, BASE);
    await f.plugin.recordLocalChangeHint([NOTE]);
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    return f;
  }
  function editAfterPull(f: Awaited<ReturnType<typeof fixture>>, edit: () => Promise<void>) {
    const pull = f.core.pull.bind(f.core);
    let fired = false;
    f.core.pull = async (...args: any[]) => {
      const result = await pull(...args);
      if (!fired) {
        fired = true;
        await edit();
      }
      return result;
    };
    return () => fired;
  }
  async function syncUntilSettled(f: Awaited<ReturnType<typeof fixture>>) {
    let status = '';
    for (let attempt = 0; attempt < 6 && !['Synced', 'Conflict resolution needed'].includes(status); attempt += 1) {
      status = (await f.plugin.syncOnce()).status;
    }
    return status;
  }

  it('proposes the edit and the next one on top of the own accepted commit without a conflict', async () => {
    const f = await ownFolderFixture();
    await f.core.adapter.mkdir('w/f1');
    await f.plugin.recordLocalChangeHint(['w/f1']);
    const tagged = `${BASE}#tag\n`;
    const fired = editAfterPull(f, async () => {
      await f.core.adapter.write(NOTE, tagged);
      await f.plugin.recordLocalChangeHint([NOTE]);
    });
    const uploaded: any[] = [];
    const upload = f.core.uploadQueuedCommit.bind(f.core);
    f.core.uploadQueuedCommit = async (queue: any, ...rest: any[]) => { uploaded.push(queue); return upload(queue, ...rest); };
    await f.plugin.syncOnce();
    expect(fired()).toBe(true);
    const saved = await f.provenance();
    expect(saved.obligations[NOTE]).toBeUndefined();
    expect(saved.horizons.filter((h: any) => h.touched.some((p: string) => p === 'w' || p === NOTE))).toEqual([]);
    // Same region as the edit made during the pull: an older base would conflict.
    const typed = `${tagged}typed after the tag\n`;
    await f.core.adapter.write(NOTE, typed);
    await f.plugin.recordLocalChangeHint([NOTE]);
    expect(await syncUntilSettled(f)).toBe('Synced');
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
    expect(uploaded.length).toBeGreaterThan(1);
    expect(uploaded.every((queue) => !queue.pending_proposal_base)).toBe(true);
    expect(await f.canonical(NOTE)).toBe(typed);
    expect(await readFile(join(f.dir, NOTE), 'utf8')).toBe(typed);
  });

  // Control (rule 2): when the apply writes another device's change into the
  // note, an edit during the pull is still a stale cohort at the pre-apply base,
  // and the other device's text ends in a merge or a protected conflict.
  it('still proposes an edit during the pull at the pre-apply base when the apply writes another device\'s change into the note', async () => {
    const f = await ownFolderFixture();
    const m1 = (await f.plugin.readState()).local_main!;
    const prior = (await f.server.git.getRef(f.vaultId, 'refs/heads/main'))!;
    const tree = await f.server.git.createTreeFromCommitWithChanges({ vaultId: f.vaultId, sourceCommit: prior,
      writes: new Map([[NOTE, Buffer.from(REMOTE)], ['w/g/other.md', Buffer.from('other\n')]]), deletes: [] });
    const c = await f.server.git.createMainCommitFromTree({ vaultId: f.vaultId, tree, parentMain: prior, subject: 'remote fixture', body: '', actor: 'fixture' });
    await f.server.git.updateRef(f.vaultId, 'refs/heads/main', c, prior);
    await f.server.store.mutate((db) => { db.vaults.find((v) => v.vault_id === f.vaultId)!.current_main = c; });
    const typed = LOCAL;
    const fired = editAfterPull(f, async () => {
      await f.core.adapter.write(NOTE, typed);
      await f.plugin.recordLocalChangeHint([NOTE]);
    });
    await f.core.pullAndApply(true);
    expect(fired()).toBe(true);
    expect(await readFile(join(f.dir, NOTE), 'utf8')).toBe(typed);
    const q = await f.plugin.readQueue();
    expect(q.pending_proposal_base).toBe(m1);
    const result = await f.core.uploadQueuedCommit(q);
    if (result.status === 'merged') expect(await f.canonical(NOTE)).toBe(MERGED);
    else {
      expect(result.status).toBe('conflicted');
      expect(await f.canonical(NOTE)).toBe(REMOTE);
    }
  });
});

describe('corrupt held-P provenance repair', () => {
  it.each([false, true])('keeps an independent older obligation conservative; corrupt=%s', async (corrupt) => {
    const f = await ordinaryHeldFixture();
    await f.core.queueStaleCohort(f.m0, f.m0);
    await f.core.mutateStaleProvenance(async (saved: any) => {
      saved.obligations['note.md'] = { base: f.m0, generation: 1, signature: 'uncaptured' };
    });
    expect(await f.core.resolveRef(`refs/obts/stale-bases/${f.m0}`)).toBe(f.m0);
    if (corrupt) await writeFile(join(f.dir, '.obts', 'stale-provenance.json'), '{broken');
    const next = await f.restart();
    await next.core.rebuildFromServerMain();
    const saved = await next.core.readStaleProvenance();
    expect(saved.obligations['note.md'].base).toBe(f.m0);
    expect(saved.held_proposals[0].fallbacks['note.md']).toBe(f.m0);
    await next.core.uploadQueuedCommit(await next.plugin.readQueue());
    await next.core.pullAndApply(true);
    const queue = await next.plugin.readQueue();
    expect(queue.pending_proposal_base).toBe(f.m0);
    expect((await next.core.uploadQueuedCommit(queue)).status).toBe('conflicted');
    expect(await f.canonical()).toBe(LOCAL);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(f.latest);
  });

  it('never advances the recorded fallback after remote rebuild then corruption', async () => {
    const f = await ordinaryHeldFixture();
    const remote = LOCAL.replace('local', 'independent remote');
    const c = await f.remote(remote);
    await f.core.rebuildFromServerMain();
    expect((await f.core.readStaleProvenance()).held_proposals[0].fallbacks['note.md']).toBe(f.m0);
    expect((await f.plugin.readState()).local_main).toBe(c);
    expect(await f.core.resolveRef(`refs/obts/stale-bases/${f.m0}`)).toBe(f.m0);
    await writeFile(join(f.dir, '.obts', 'stale-provenance.json'), '{broken');
    const next = await f.restart();
    await next.core.rebuildFromServerMain();
    expect((await next.core.readStaleProvenance()).held_proposals[0].fallbacks['note.md']).toBe(f.m0);
    expect((await next.core.uploadQueuedCommit(await next.plugin.readQueue())).status).toBe('conflicted');
    expect((await next.core.readStaleProvenance()).obligations['note.md'].base).toBe(f.m0);
    expect(await f.canonical()).toBe(remote);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(f.latest);
  });

  it('applies an original older pin from another path to every repair path', async () => {
    const f = await ordinaryHeldFixture();
    await f.core.queueStaleCohort(f.m0, f.m0);
    await f.core.mutateStaleProvenance(async (saved: any) => {
      saved.obligations['untouched.md'] = { base: f.m0, generation: 1, signature: 'uncaptured' };
    });
    expect(await f.core.resolveRef(`refs/obts/stale-bases/${f.m0}`)).toBe(f.m0);
    await writeFile(join(f.dir, '.obts', 'stale-provenance.json'), '{broken');
    const next = await f.restart();
    await next.core.rebuildFromServerMain();
    expect((await next.core.readStaleProvenance()).obligations['note.md'].base).toBe(f.m0);
    for (let i = 0; i < 4; i++) {
      await next.plugin.syncOnce();
      if ((await next.plugin.readState()).last_error_code === 'conflict_review_required') break;
    }
    expect((await next.plugin.readState()).last_error_code).toBe('conflict_review_required');
    expect(await f.canonical()).toBe(LOCAL);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(f.latest);
    expect(await f.canonical('untouched.md')).toBe('unchanged\n');
    expect(await readFile(join(f.dir, 'untouched.md'), 'utf8')).toBe('unchanged\n');
  });

  // Recovery And Rebuild: a queued change to the root `.gitignore` is kept
  // like any other path. The kept root file still equals the successor's
  // pinned policy, so no replacement is needed and the successor uploads.
  it('keeps M0 after root-policy succession then corruption, keeps the queued root policy and uploads the successor', async () => {
    const f = await ordinaryHeldFixture();
    await f.core.queueStaleCohort(f.m0, f.m0);
    await f.core.mutateStaleProvenance(async (saved: any) => {
      saved.obligations['note.md'] = { base: f.m0, generation: 1, signature: 'uncaptured' };
    });
    await f.core.rebuildFromServerMain();
    await f.core.adapter.write('.gitignore', 'excluded.md\n');
    const replacement = await f.core.rebuildQueuedCommitForRootPolicy(f.p, await f.plugin.readState(), await f.plugin.readQueue());
    expect(replacement.queue.pending_commit).not.toBe(f.p);
    const successor = replacement.queue.pending_commit;
    expect((await f.core.readBlob(successor, '.gitignore')).toString()).toBe('excluded.md\n');
    expect(await readFile(join(f.dir, '.gitignore'), 'utf8')).toBe((await f.core.readBlob(successor, '.gitignore')).toString());
    await writeFile(join(f.dir, '.obts', 'stale-provenance.json'), '{broken');
    const next = await f.restart();
    await next.core.rebuildFromServerMain();
    expect((await next.core.readStaleProvenance()).obligations['note.md'].base).toBe(f.m0);
    expect(await readFile(join(f.dir, '.gitignore'), 'utf8')).toBe('excluded.md\n');
    expect((await next.plugin.readQueue()).pending_commit).toBe(successor);
    expect(await f.canonical()).toBe(BASE);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(f.latest);
    // The root file matches the successor's pinned policy: nothing to replace.
    const beforeRef = await next.core.resolveRef('refs/heads/local');
    const beforeQueue = await next.plugin.readQueue();
    const beforeEvidence = await next.core.readStaleProvenance();
    expect(await next.core.queuedCommitRootPolicyIsStale(successor)).toBe(false);
    expect(await next.core.rebuildQueuedCommitForRootPolicy(successor, await next.plugin.readState(), beforeQueue)).toBeNull();
    expect(await next.core.resolveRef('refs/heads/local')).toBe(beforeRef);
    expect(await next.plugin.readQueue()).toEqual(beforeQueue);
    expect(await next.core.readStaleProvenance()).toEqual(beforeEvidence);
    // The next sync uploads the successor with its root policy; the continued
    // same-line work then keeps the older M0 and surfaces a protected conflict.
    for (let i = 0; i < 4; i++) {
      const status = await next.plugin.syncOnce().then((result: any) => result.status, (error: any) => error.code);
      if (status === 'Synced' || (await next.plugin.readState()).last_error_code === 'conflict_review_required') break;
    }
    expect(await f.canonical('.gitignore')).toBe('excluded.md\n');
    expect(await f.canonical()).toBe(LOCAL);
    expect((await next.plugin.readState()).server_device_ref).not.toBe(f.p);
    expect(await next.core.isAncestor(successor, (await next.plugin.readState()).local_main)).toBe(true);
    expect((await next.plugin.readQueue()).pending_proposal_base).toBe(f.m0);
    expect((await next.plugin.readState()).last_error_code).toBe('conflict_review_required');
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(f.latest);
    expect(await readFile(join(f.dir, '.gitignore'), 'utf8')).toBe('excluded.md\n');
  });
});

it('fails closed rather than selecting a newer held base from incomparable original pins', async () => {
  const f = await ordinaryHeldFixture();
  const parsed = (await git.readCommit({ fs: f.core.fs, dir: f.dir, gitdir: f.core.gitdir, oid: f.p })).commit;
  const sibling = await git.writeCommit({ fs: f.core.fs, dir: f.dir, gitdir: f.core.gitdir,
    commit: { ...parsed, message: 'independent protected branch\n' } });
  expect(await f.core.isAncestor(sibling, f.p)).toBe(false);
  expect(await f.core.isAncestor(f.p, sibling)).toBe(false);
  await git.writeRef({ fs: f.core.fs, dir: f.dir, gitdir: f.core.gitdir,
    ref: `refs/obts/stale-bases/${sibling}`, value: sibling, force: true });
  await writeFile(join(f.dir, '.obts', 'stale-provenance.json'), '{broken');
  const next = await f.restart();
  const beforeQueue = await next.plugin.readQueue();
  const beforeRef = await next.core.resolveRef('refs/heads/local');
  await expect(next.core.rebuildFromServerMain()).rejects.toMatchObject({ code: 'stale_intent_mismatch' });
  expect(await next.plugin.readQueue()).toEqual(beforeQueue);
  expect(await next.core.resolveRef('refs/heads/local')).toBe(beforeRef);
  expect(await next.core.resolveRef(`refs/obts/stale-bases/${sibling}`)).toBe(sibling);
  expect(await readFile(join(f.dir, '.obts', 'stale-provenance.json'), 'utf8')).toBe('{broken');
  expect(await f.canonical()).toBe(BASE);
  expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(f.latest);
});

describe('local ref after an applied stale-cohort conflict resolution', () => {
  const APPLIED = BASE.replace('last', 'remote last');
  const DEVICE = BASE.replace('last', 'device last');
  const RESOLVED = BASE.replace('last', 'remote last\ndevice last');

  async function openStaleConflict() {
    const f = await fixture();
    await f.remote(APPLIED);
    const original = f.core.stageRecoveryBundleFiles.bind(f.core);
    let injected = false;
    f.core.stageRecoveryBundleFiles = async (...args: any[]) => {
      if (!injected) {
        injected = true;
        await f.core.adapter.write('note.md', DEVICE);
      }
      return original(...args);
    };
    await f.core.pullAndApply(true);
    expect((await f.plugin.syncOnce()).status).toBe('Conflict resolution needed');
    return f;
  }

  async function resolveOpenConflict(f: Awaited<ReturnType<typeof fixture>>, manual: string) {
    const conflict = (await f.server.store.snapshot()).conflicts.find((r) => r.status === 'open')!;
    const review = await f.server.app.inject({ method: 'GET', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${conflict.conflict_id}` });
    expect((await f.server.app.inject({ method: 'POST', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${conflict.conflict_id}/resolve`,
      payload: { expected_main: review.json().conflict.expected_main, resolution_kind: 'manual', manual_files: { 'note.md': manual } }
    })).statusCode).toBe(200);
    return conflict;
  }

  async function localRefAndHead(f: Awaited<ReturnType<typeof fixture>>) {
    return { ref: await f.core.resolveRef('refs/heads/local'), head: (await f.plugin.readState()).local_head };
  }

  it('keeps the ref on the resolution when the conflicted note changed again during review', async () => {
    const f = await openStaleConflict();
    await resolveOpenConflict(f, RESOLVED);
    await f.plugin.pollRemoteEventsAndApply();
    // An append inside the horizon is a stale cohort, which conflicts again.
    await f.core.adapter.write('note.md', `${RESOLVED}appended\n`);
    expect((await f.plugin.syncOnce()).status).toBe('Conflict resolution needed');
    const edited = `${RESOLVED}appended\nedited during review\n`;
    await f.core.adapter.write('note.md', edited);
    const reviewed = await resolveOpenConflict(f, `${RESOLVED}appended resolved\n`);
    await f.plugin.pollRemoteEventsAndApply();

    const { ref, head } = await localRefAndHead(f);
    expect(ref).not.toBe(reviewed.device_commit);
    expect(ref).toBe(head);
    // The edit made during review is proposed on the resolution and conflicts with it.
    await expect(f.plugin.syncOnce()).rejects.toMatchObject({ code: 'conflict_review_required' });
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(edited);
    expect(await f.canonical()).toBe(`${RESOLVED}appended resolved\n`);
    const open = (await f.server.store.snapshot()).conflicts.filter((r) => r.status === 'open');
    expect(open).toHaveLength(1);
    const proposal = open[0]!.device_commit;
    expect(proposal).not.toBe(reviewed.device_commit);
    expect(await f.core.isAncestor(head, proposal)).toBe(true);
    expect((await f.server.git.readBlobAtPath(f.vaultId, proposal, 'note.md')).toString()).toBe(edited);
  });

  // Earlier clients restored the settled conflicted proposal onto the local ref
  // while local_head stayed on the applied resolution.
  function emulateLegacyProposalRestore(core: any) {
    const original = core.queueStaleCohort.bind(core);
    core.queueStaleCohort = async (...args: any[]) => {
      const queue = await core.readQueue();
      if (queue.status !== 'conflicted' || !queue.pending_commit || !queue.pending_proposal_base) return original(...args);
      core.queueStaleCohort = original;
      await core.updateRef('refs/heads/local', queue.pending_commit, null, true);
      await core.writeState({ ...await core.readState(), local_head: queue.pending_commit });
      return true;
    };
  }

  async function legacySplitDevice() {
    const f = await openStaleConflict();
    await resolveOpenConflict(f, RESOLVED);
    await f.plugin.pollRemoteEventsAndApply();
    const proposed = `${RESOLVED}appended\n`;
    await f.core.adapter.write('note.md', proposed);
    expect((await f.plugin.syncOnce()).status).toBe('Conflict resolution needed');
    const edited = `${proposed}edited during review\n`;
    await f.core.adapter.write('note.md', edited);
    const resolution = `${RESOLVED}appended resolved\n`;
    const reviewed = await resolveOpenConflict(f, resolution);
    emulateLegacyProposalRestore(f.core);
    await f.plugin.pollRemoteEventsAndApply();
    const { ref, head } = await localRefAndHead(f);
    expect(ref).toBe(reviewed.device_commit);
    expect(head).not.toBe(ref);
    expect(await f.core.isAncestor(ref, head)).toBe(true);
    expect((await f.provenance()).obligations['note.md']).toBeDefined();
    return { f, proposed, edited, resolution, reviewed, head: head! };
  }

  it('fast-forwards a rewound local ref when no changed path shows its bytes', async () => {
    const { f, edited, resolution, head } = await legacySplitDevice();
    expect((await f.plugin.syncOnce()).status).toBe('Conflict resolution needed');
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(edited);
    expect(await f.canonical()).toBe(resolution);
    const after = await localRefAndHead(f);
    expect(after.ref).toBe(after.head);
    expect(await f.core.isAncestor(head, after.head)).toBe(true);
    const open = (await f.server.store.snapshot()).conflicts.filter((r) => r.status === 'open');
    expect(open).toHaveLength(1);
    const proposal = open[0]!.device_commit;
    expect(await f.core.isAncestor(head, proposal)).toBe(true);
    expect((await f.server.git.readBlobAtPath(f.vaultId, proposal, 'note.md')).toString()).toBe(edited);
  });

  it('keeps a rewound local ref blocked while a changed path still shows its bytes', async () => {
    const { f, proposed, resolution, reviewed, head } = await legacySplitDevice();
    await f.core.adapter.write('note.md', proposed);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(f.plugin.syncOnce()).rejects.toMatchObject({
        code: 'local_ref_changed',
        details: { ref: 'refs/heads/local', expected: head, actual: reviewed.device_commit }
      });
    }
    expect(await localRefAndHead(f)).toEqual({ ref: reviewed.device_commit, head });
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(proposed);
    expect(await f.canonical()).toBe(resolution);
    expect((await f.provenance()).obligations['note.md']).toBeDefined();
    expect((await f.server.store.snapshot()).conflicts.filter((r) => r.status === 'open')).toEqual([]);
  });
});

// Issue #59: an ordinary (unbased) proposal P conflicts, the user keeps typing
// on the conflicted note, and the conflict resolves keep_server. The typing is
// P-derived, so it stays P-based: it merges or conflicts, never replaces C's lines.
describe('continued typing behind an ordinary conflicted proposal resolved keep_server', () => {
  const SERVER_LINES = '- other one\n- other two\n';
  const TYPED = '- typed during review\n';
  it.each([
    // Separate hunks against P: the typing merges on top of the kept lines.
    { shape: 'a separate hunk', path: 'note.md', other: BASE.replace('last', `last\n${SERVER_LINES}`),
      device: BASE.replace('last', 'last\n- device draft\n'), merged: `${BASE.replace('last', `last\n${SERVER_LINES}`)}${TYPED}` },
    // Same insertion point against P (the reported daily-note loss): review.
    { shape: 'the same insertion point', path: 'day.md', other: `# Day\n${SERVER_LINES}`, device: '# Day\n', merged: null }
  ])('proposes held typing on P, never as a C-based replacement, for $shape', async ({ path, other, device, merged }) => {
    const f = await fixture();
    if (path === 'note.md') await f.remote(other);
    else await f.remote(BASE, { [path]: other });
    await f.core.adapter.write(path, device);
    let result: any = await f.plugin.syncOnce();
    for (let attempt = 0; result.status !== 'Conflict resolution needed' && attempt < 2; attempt += 1) result = await f.plugin.syncOnce();
    expect(result.status).toBe('Conflict resolution needed');
    const p = (await f.plugin.readQueue()).pending_commit;
    expect((await f.plugin.readQueue()).pending_proposal_base).toBeNull();
    const held = `${device}${TYPED}`;
    await f.core.adapter.write(path, held);
    const conflict = (await f.server.store.snapshot()).conflicts.find((r) => r.status === 'open')!;
    expect(conflict.device_commit).toBe(p);
    const review = await f.server.app.inject({ method: 'GET', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${conflict.conflict_id}` });
    expect((await f.server.app.inject({ method: 'POST', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${conflict.conflict_id}/resolve`,
      payload: { expected_main: review.json().conflict.expected_main, resolution_kind: 'keep_server' } })).statusCode).toBe(200);
    expect(await f.canonical(path)).toBe(other);
    await f.plugin.pollRemoteEventsAndApply();
    const open = () => f.server.store.snapshot().then((s) => s.conflicts.filter((r) => r.status === 'open'));
    if (merged) {
      expect((await f.plugin.syncOnce()).status).toBe('Synced');
      expect(await f.canonical(path)).toBe(merged);
      expect(await readFile(join(f.dir, path), 'utf8')).toBe(merged);
      expect(await open()).toEqual([]);
      return;
    }
    await expect(f.plugin.syncOnce()).rejects.toMatchObject({ code: 'conflict_review_required' });
    expect(await readFile(join(f.dir, path), 'utf8')).toBe(held);
    expect(await f.canonical(path)).toBe(other);
    const [review2] = await open();
    expect(await open()).toHaveLength(1);
    expect(review2!.base_commit).toBe(p);
    expect((await f.server.git.readBlobAtPath(f.vaultId, review2!.device_commit, path)).toString()).toBe(held);
  });
});

describe('split rename after stale conflict resolution', () => {
  const REMOTE_EDIT = BASE.replace('last', 'remote last');
  const DEVICE_EDIT = BASE.replace('last', 'device last');

  it.each([
    { choice: 'keep_server' as const, restart: false },
    { choice: 'keep_server' as const, restart: true },
    { choice: 'use_device' as const, restart: false },
    { choice: 'use_device' as const, restart: true }
  ])('characterizes $choice after the split rename (restart=$restart)', async ({ choice, restart }) => {
    const f = await fixture();
    await f.remote(REMOTE_EDIT);
    const stage = f.core.stageRecoveryBundleFiles.bind(f.core);
    let injected = false;
    f.core.stageRecoveryBundleFiles = async (...args: any[]) => {
      if (!injected) {
        injected = true;
        await f.core.adapter.write('note.md', DEVICE_EDIT);
      }
      return stage(...args);
    };
    await f.core.pullAndApply(true);
    expect((await f.plugin.syncOnce()).status).toBe('Conflict resolution needed');
    const first = (await f.server.store.snapshot()).conflicts.find((r) => r.status === 'open')!;
    expect(first.base_commit).toBe(f.m0);
    const firstReview = await f.server.app.inject({ method: 'GET', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${first.conflict_id}` });
    expect((await f.server.app.inject({ method: 'POST', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${first.conflict_id}/resolve`,
      payload: { expected_main: firstReview.json().conflict.expected_main, resolution_kind: 'use_device' }
    })).statusCode).toBe(200);
    await f.plugin.pollRemoteEventsAndApply();
    const resolved = await f.canonical();
    expect(resolved).toBe(DEVICE_EDIT);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(DEVICE_EDIT);

    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.core.recordLocalChangeHint(['note.md', 'renamed.md']);
    expect(await readdir(f.dir)).toContain('renamed.md');
    expect(await readdir(f.dir)).not.toContain('note.md');
    expect(await readFile(join(f.dir, 'renamed.md'), 'utf8')).toBe(resolved);
    expect((await f.provenance()).obligations['note.md']).toMatchObject({ base: f.m0 });

    const secondResult = await f.plugin.syncOnce();
    expect(secondResult.status).toBe('Conflict resolution needed');
    const q = await f.plugin.readQueue();
    expect(q.changed_paths).toContain('note.md');
    expect(q.changed_paths).toContain('renamed.md');
    const d = await git.readCommit({ fs: f.core.fs, dir: f.core.vaultDir, gitdir: f.core.gitdir, oid: q.pending_commit! });
    expect(d.commit.parent).toEqual([await f.server.git.getRef(f.vaultId, 'refs/heads/main')]);
    expect(q.pending_proposal_base).toBe(f.m0);
    expect((await f.core.listTreeBlobOids(q.pending_commit!)).has('note.md')).toBe(false);
    expect((await f.core.listTreeBlobOids(q.pending_commit!)).has('renamed.md')).toBe(false);
    const second = (await f.server.store.snapshot()).conflicts.filter((r) => r.status === 'open');
    expect(second).toHaveLength(1);
    expect(second[0]!.base_commit).toBe(f.m0);
    expect(second[0]!.conflict_kind).toBe('content');
    expect(await readdir(f.dir)).not.toContain('note.md');
    expect(await readdir(f.dir)).toContain('renamed.md');
    expect(await f.canonical()).toBe(DEVICE_EDIT);
    const beforeResolutionMain = await f.server.git.getRef(f.vaultId, 'refs/heads/main');
    expect(beforeResolutionMain).not.toBeNull();
    const beforeResolutionPaths = await f.server.git.listTreePaths(f.vaultId, beforeResolutionMain!);
    expect(beforeResolutionPaths).toContain('note.md');
    expect(beforeResolutionPaths).not.toContain('renamed.md');

    let active = f.plugin;
    if (restart) active = (await f.restart()).plugin;
    const review = await f.server.app.inject({ method: 'GET', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${second[0]!.conflict_id}` });
    expect(review.json().path_conflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'delete_edit', base_path: 'note.md', server_path: 'note.md', device_path: null })
    ]));
    expect((await f.server.app.inject({ method: 'POST', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${second[0]!.conflict_id}/resolve`,
      payload: { expected_main: review.json().conflict.expected_main, resolution_kind: choice }
    })).statusCode).toBe(200);
    const resolvedServerMain = await f.server.git.getRef(f.vaultId, 'refs/heads/main');
    expect(resolvedServerMain).not.toBeNull();
    const immediatelyResolvedPaths = await f.server.git.listTreePaths(f.vaultId, resolvedServerMain!);
    expect(immediatelyResolvedPaths.includes('note.md')).toBe(choice === 'keep_server');
    expect(immediatelyResolvedPaths).not.toContain('renamed.md');
    await active.pollRemoteEventsAndApply();
    const afterApply = {
      old: await readFile(join(f.dir, 'note.md'), 'utf8').catch(() => null),
      renamed: await readFile(join(f.dir, 'renamed.md'), 'utf8').catch(() => null),
      entries: (await readdir(f.dir)).filter((name) => name === 'note.md' || name === 'renamed.md').sort()
    };
    const afterDrain = await active.syncOnce();
    expect(afterDrain.status).toBe('Synced');
    const finalFiles = {
      old: await readFile(join(f.dir, 'note.md'), 'utf8').catch(() => null),
      renamed: await readFile(join(f.dir, 'renamed.md'), 'utf8').catch(() => null),
      entries: (await readdir(f.dir)).filter((name) => name === 'note.md' || name === 'renamed.md').sort()
    };
    const expectedOld = choice === 'keep_server' ? resolved : null;
    expect(afterApply).toEqual({
      old: expectedOld,
      renamed: resolved,
      entries: choice === 'keep_server' ? ['note.md', 'renamed.md'] : ['renamed.md']
    });
    expect(finalFiles).toEqual(afterApply);
    const finalMain = await f.server.git.getRef(f.vaultId, 'refs/heads/main');
    expect(finalMain).not.toBeNull();
    const finalPaths = await f.server.git.listTreePaths(f.vaultId, finalMain!);
    expect(finalPaths.includes('note.md')).toBe(choice === 'keep_server');
    expect(finalPaths).toContain('renamed.md');
    if (choice === 'keep_server') expect(await f.canonical()).toBe(resolved);
    expect(await f.canonical('renamed.md')).toBe(resolved);
    expect((await f.server.store.snapshot()).conflicts.filter((r) => r.status === 'open')).toEqual([]);
    expect((await active.readState()).last_error_code).toBeNull();
  });
});

describe('durable atomic rename proposals after stale conflict resolution', () => {
  it.each(['base', 'generation', 'events'] as const)('fails closed when durable v4 rename evidence omits %s', async (field) => {
    const f = await fixture();
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.plugin.client.recordLocalRenameHint('note.md', 'renamed.md');
    const path = join(f.dir, '.obts', 'stale-provenance.json');
    const saved = JSON.parse(await readFile(path, 'utf8'));
    delete saved.rename_pairs[0][field];
    await writeFile(path, JSON.stringify(saved));
    await expect(f.core.readStaleProvenance()).rejects.toMatchObject({ code: 'stale_provenance_corrupt' });
  });

  it.each(['omitted pairs', 'empty pairs', 'different base'] as const)('blocks a paired frozen intent with %s in its queue', async (corruption) => {
    const f = await fixture();
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.plugin.client.recordLocalRenameHint('note.md', 'renamed.md');
    const state = await f.plugin.readState();
    expect(await f.core.queueStaleCohort(state.local_main, state.server_device_ref)).toBe(true);
    const queue = await f.plugin.readQueue();
    const push = vi.spyOn(f.server.sync, 'pushDeviceCommit');
    const invalidQueue = corruption === 'different base'
      ? { ...queue, pending_proposal_base: queue.pending_commit }
      : { ...queue, pending_rename_pairs: corruption === 'empty pairs' ? [] : undefined };
    await expect(f.core.uploadQueuedCommit(invalidQueue)).rejects.toMatchObject({ code: 'stale_intent_mismatch' });
    expect(push).not.toHaveBeenCalled();
  });

  it('flushes the registered rename watcher serially and retries after durable provenance failure', async () => {
    const f = await fixture();
    await f.core.adapter.rename('note.md', 'renamed.md');
    const callbacks = new Map<string, (file: any, oldPath?: string) => void>();
    const watcher = Object.create(pluginMain.prototype);
    Object.assign(watcher, {
      app: { vault: { on: (name: string, callback: (file: any, oldPath?: string) => void) => {
        callbacks.set(name, callback); return { name };
      } } },
      client: f.core, clientReady: false, unloaded: false, layoutStarted: false,
      pendingWatcherPaths: new Set(), pendingWatcherRenames: [], watcherFlush: Promise.resolve(),
      initialVaultPaths: new Set(), newCanvasPaths: new Set(), pendingUidPaths: new Set(),
      registerEvent: () => undefined, operationAvailability: () => 'unavailable', observeRetiredOperation: () => undefined,
      reportDeviceError: () => undefined, schedulePluginUpdate: () => undefined
    });
    watcher.startAfterLayoutReady();
    const mutate = f.core.mutateStaleProvenance.bind(f.core);
    let attempts = 0;
    f.core.mutateStaleProvenance = async (...args: any[]) => {
      attempts += 1;
      if (attempts === 1) throw new Error('durable write interrupted');
      return await mutate(args[0]);
    };
    callbacks.get('rename')!({ path: 'renamed.md' }, 'note.md');
    await watcher.flushWatcherHints();
    expect(attempts).toBe(2);
    expect((await f.provenance()).rename_pairs).toMatchObject([
      { source_path: 'note.md', destination_path: 'renamed.md', base: f.m0 }
    ]);
    expect(watcher.pendingWatcherRenames).toEqual([]);
  });

  it('falls back to a full inventory when the watcher keeps failing to record a rename', async () => {
    const f = await fixture();
    await f.core.adapter.rename('note.md', 'renamed.md');
    const watcher = Object.create(pluginMain.prototype);
    Object.assign(watcher, {
      client: f.core, pendingWatcherPaths: new Set(), watcherFlush: Promise.resolve(), reportDeviceError: () => undefined,
      pendingWatcherRenames: [{ source_path: 'note.md', destination_path: 'renamed.md' }]
    });
    f.core.recordLocalRenameHint = async () => { throw new Error('durable write interrupted'); };
    for (let attempt = 1; attempt < 3; attempt += 1) await expect(watcher.flushWatcherHints()).rejects.toThrow('durable write interrupted');
    const requestedBefore = f.core.inventoryRequestedSeq;
    await watcher.flushWatcherHints();
    expect(watcher.pendingWatcherRenames).toEqual([]);
    expect(f.core.inventoryRequestedSeq).toBeGreaterThan(requestedBefore);
    expect((await f.plugin.readQueue()).changed_paths).toEqual(expect.arrayContaining(['note.md', 'renamed.md']));
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    expect(await f.canonical('renamed.md')).toBe(BASE);
    await expect(f.canonical('note.md')).rejects.toThrow();
  });

  it('syncs a tracked directory rename as delete plus add without latching across restart', async () => {
    const f = await fixture();
    await f.core.adapter.mkdir('folder');
    await f.core.adapter.write('folder/note.md', 'tracked child\n');
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    await f.core.adapter.rename('folder', 'renamed');
    await f.plugin.client.recordLocalRenameHint('folder', 'renamed');
    await f.plugin.client.recordLocalRenameHint('folder/note.md', 'renamed/note.md');
    expect((await f.plugin.readState()).last_error_code).toBeNull();
    const restarted = await f.restart();
    let result = await restarted.plugin.syncOnce();
    for (let attempt = 0; result.status !== 'Synced' && attempt < 3; attempt += 1) result = await restarted.plugin.syncOnce();
    expect(result.status).toBe('Synced');
    expect(await f.canonical('renamed/note.md')).toBe('tracked child\n');
    await expect(f.canonical('folder/note.md')).rejects.toThrow();
    expect((await restarted.core.readStaleProvenance()).rename_pairs).toEqual([]);
  });

  it('degrades overlapping rename history into ordinary changes that sync after restart', async () => {
    const f = await fixture();
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.plugin.client.recordLocalRenameHint('note.md', 'renamed.md');
    await f.core.adapter.rename('renamed.md', 'final.md');
    await f.plugin.client.recordLocalRenameHint('note.md', 'final.md');
    expect((await f.plugin.readState()).last_error_code).toBeNull();
    const saved = await f.provenance();
    expect(saved.rename_pairs).toEqual([]);
    expect(saved.obligations).toMatchObject({ 'note.md': { base: f.m0 }, 'renamed.md': { base: f.m0 } });
    const restarted = await f.restart();
    let result = await restarted.plugin.syncOnce();
    for (let attempt = 0; result.status !== 'Synced' && attempt < 3; attempt += 1) result = await restarted.plugin.syncOnce();
    expect(result.status).toBe('Synced');
    expect(await f.canonical('final.md')).toBe(BASE);
    await expect(f.canonical('note.md')).rejects.toThrow();
    await expect(f.canonical('renamed.md')).rejects.toThrow();
  });

  it('settles a rename-back without a pair or a latch', async () => {
    const f = await fixture();
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.plugin.client.recordLocalRenameHint('note.md', 'renamed.md');
    await f.core.adapter.rename('renamed.md', 'note.md');
    await f.plugin.client.recordLocalRenameHint('renamed.md', 'note.md');
    expect((await f.provenance()).rename_pairs).toEqual([]);
    expect((await f.plugin.readState()).last_error_code).toBeNull();
    let result = await f.plugin.syncOnce();
    for (let attempt = 0; result.status !== 'Synced' && attempt < 3; attempt += 1) result = await f.plugin.syncOnce();
    expect(result.status).toBe('Synced');
    expect(await f.canonical('note.md')).toBe(BASE);
    await expect(f.canonical('renamed.md')).rejects.toThrow();
  });

  it('clears a rename latch persisted by an older release and syncs the move on restart', async () => {
    const f = await fixture();
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.core.writeState(Object.assign({}, await f.plugin.readState(), {
      status_label: 'Out of sync', last_error_code: 'rename_preservation_required',
      last_error_details: { source_path: 'note.md', destination_path: 'renamed.md' }
    }));
    const restarted = await f.restart();
    expect(await restarted.plugin.readState()).toMatchObject({ last_error_code: null, last_error_details: null });
    expect((await restarted.plugin.readQueue()).status).toBe('queued_local');
    let result = await restarted.plugin.syncOnce();
    for (let attempt = 0; result.status !== 'Synced' && attempt < 3; attempt += 1) result = await restarted.plugin.syncOnce();
    expect(result.status).toBe('Synced');
    expect(await f.canonical('renamed.md')).toBe(BASE);
    await expect(f.canonical('note.md')).rejects.toThrow();
  });

  it('explains rename codes in plain language without changing other explanations', () => {
    const explain = pluginMain.localSyncFailureExplanation;
    expect(explain('rename_preservation_required')).toContain('reload the obts plugin');
    expect(explain('rename_lineage_ambiguous')).toContain('reload the obts plugin');
    expect(explain('rename_endpoint_ignored', { source_path: 'a.md', destination_path: 'b.md' }))
      .toContain('the move a.md -> b.md');
    expect(explain('unknown_failure_code')).toBe('Sync has not completed (unknown_failure_code). Check connectivity and sync diagnostics; keep local state intact and retry only after the cause is understood.');
  });

  it('normalizes an untracked note rename into an ordinary add', async () => {
    const f = await fixture();
    await f.core.adapter.write('Untitled.md', 'new note\n');
    await f.core.adapter.rename('Untitled.md', 'Title.md');
    await f.plugin.client.recordLocalRenameHint('Untitled.md', 'Title.md');
    expect((await f.provenance()).rename_pairs).toEqual([]);
    expect((await f.plugin.readQueue()).pending_commit).toBeNull();
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    expect(await f.canonical('Title.md')).toBe('new note\n');
    await expect(f.canonical('Untitled.md')).rejects.toThrow();
  });

  it('collapses a pre-freeze chain and replays the final watcher event idempotently', async () => {
    const f = await fixture();
    await f.core.adapter.rename('note.md', 'middle.md');
    await f.plugin.client.recordLocalRenameHint('note.md', 'middle.md');
    await f.core.adapter.rename('middle.md', 'final.md');
    await f.plugin.client.recordLocalRenameHint('middle.md', 'final.md');
    await f.plugin.client.recordLocalRenameHint('middle.md', 'final.md');
    expect((await f.provenance()).rename_pairs).toEqual([
      { source_path: 'note.md', destination_path: 'final.md', generation: 1, base: f.m0,
        events: [{ source_path: 'note.md', destination_path: 'middle.md' }, { source_path: 'middle.md', destination_path: 'final.md' }] }
    ]);
  });

  const REMOTE_EDIT = BASE.replace('last', 'remote last');
  const DEVICE_EDIT = BASE.replace('last', 'device last');

  it.each(['edit', 'rename'] as const)('retains a destination %s after pair freeze and syncs from the accepted proposal base', async (successorKind) => {
    const f = await fixture();
    await f.remote(REMOTE_EDIT);
    const stage = f.core.stageRecoveryBundleFiles.bind(f.core);
    let injected = false;
    f.core.stageRecoveryBundleFiles = async (...args: any[]) => {
      if (!injected) { injected = true; await f.core.adapter.write('note.md', DEVICE_EDIT); }
      return stage(...args);
    };
    await f.core.pullAndApply(true);
    await f.plugin.syncOnce();
    const conflict = (await f.server.store.snapshot()).conflicts.find((r) => r.status === 'open')!;
    const review = await f.server.app.inject({ method: 'GET', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${conflict.conflict_id}` });
    await f.server.app.inject({ method: 'POST', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${conflict.conflict_id}/resolve`,
      payload: { expected_main: review.json().conflict.expected_main, resolution_kind: 'use_device' } });
    await f.plugin.pollRemoteEventsAndApply();
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.plugin.client.recordLocalRenameHint('note.md', 'renamed.md');
    const originalPush = f.server.sync.pushDeviceCommit.bind(f.server.sync);
    let changedAfterFreeze = false;
    let pairedTarget: string | null = null;
    f.server.sync.pushDeviceCommit = async (...args: any[]) => {
      if (!changedAfterFreeze) {
        changedAfterFreeze = true;
        pairedTarget = args[1].target_commit;
        if (successorKind === 'edit') {
          await f.core.adapter.write('renamed.md', 'successor edit\n');
          await f.plugin.client.recordLocalChangeHint(['renamed.md']);
        } else {
          await f.core.adapter.rename('renamed.md', 'final.md');
          await f.plugin.client.recordLocalRenameHint('renamed.md', 'final.md');
        }
      }
      return await (originalPush as (...values: any[]) => Promise<any>)(...args);
    };
    let result = await f.plugin.syncOnce();
    for (let attempt = 0; result.status !== 'Synced' && attempt < 3; attempt += 1) result = await f.plugin.syncOnce();
    expect(result.status).toBe('Synced');
    const finalPath = successorKind === 'edit' ? 'renamed.md' : 'final.md';
    expect(await f.canonical(finalPath)).toBe(successorKind === 'edit' ? 'successor edit\n' : DEVICE_EDIT);
    expect(await readFile(join(f.dir, finalPath), 'utf8')).toBe(successorKind === 'edit' ? 'successor edit\n' : DEVICE_EDIT);
    if (successorKind === 'rename') {
      await expect(f.canonical('renamed.md')).rejects.toThrow();
      await expect(readFile(join(f.dir, 'renamed.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    }
    const state = await f.plugin.readState();
    const deviceCommit = await f.server.git.getRef(f.vaultId, state.device_ref!);
    const operations = (await f.server.store.exportOperationHistory(f.vaultId)).filter((row) =>
      row.operation_type === 'device_push' && row.device_id === state.device_id && row.target_commit === deviceCommit);
    // A settled acceptance ends the path's obligation, so the successor may be an ordinary proposal built on the
    // target that carries the accepted proposal; it never claims a base older than that proposal.
    expect([null, pairedTarget]).toContain(operations.at(-1)?.proposal_base);
    expect(await f.server.git.isAncestor(f.vaultId, pairedTarget!, deviceCommit!)).toBe(true);
  });

  it('retains and unblocks a successor rename only after use_device installs its predecessor', async () => {
    const f = await fixture();
    await f.core.adapter.write('note.md', DEVICE_EDIT);
    await f.plugin.client.recordLocalChangeHint(['note.md']);
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.plugin.client.recordLocalRenameHint('note.md', 'renamed.md');
    const beforeCapture = await f.plugin.readState();
    expect(await f.core.queueStaleCohort(beforeCapture.local_main, beforeCapture.server_device_ref)).toBe(true);
    const pairedQueue = await f.plugin.readQueue();
    const pairedCommit = pairedQueue.pending_commit!;
    await f.remote(REMOTE_EDIT, { 'renamed.md': 'competing destination\n' });
    expect((await f.core.uploadQueuedCommit(pairedQueue)).status).toBe('conflicted');
    const predecessor = (await f.server.store.snapshot()).conflicts.find((row) => row.status === 'open')!;
    expect(predecessor).toBeDefined();
    await f.core.adapter.rename('renamed.md', 'final.md');
    await f.plugin.client.recordLocalRenameHint('renamed.md', 'final.md');
    expect((await f.provenance()).rename_pairs[0]).toMatchObject({ blocked_commit: expect.any(String) });
    await expect(f.plugin.syncOnce()).rejects.toMatchObject({ code: 'conflict_review_required' });
    const review = await f.server.app.inject({ method: 'GET', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${predecessor.conflict_id}` });
    await f.server.app.inject({ method: 'POST', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${predecessor.conflict_id}/resolve`,
      payload: { expected_main: review.json().conflict.expected_main, resolution_kind: 'use_device' } });
    await f.plugin.pollRemoteEventsAndApply();
    let result = await f.plugin.syncOnce();
    for (let attempt = 0; result.status !== 'Synced' && attempt < 3; attempt += 1) result = await f.plugin.syncOnce();
    expect(result.status).toBe('Synced');
    expect(await f.canonical('final.md')).toBe(DEVICE_EDIT);
    await expect(f.canonical('note.md')).rejects.toThrow();
    await expect(f.canonical('renamed.md')).rejects.toThrow();
    expect((await f.server.store.snapshot()).conflicts.filter((row) => row.status === 'open')).toEqual([]);
    expect(predecessor.device_commit).toBe(pairedCommit);
  });

  it('degrades a blocked successor after keep_server resolves its predecessor, without losing the moved bytes', async () => {
    const f = await fixture();
    await f.core.adapter.write('note.md', DEVICE_EDIT);
    await f.plugin.client.recordLocalChangeHint(['note.md']);
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.plugin.client.recordLocalRenameHint('note.md', 'renamed.md');
    const beforeCapture = await f.plugin.readState();
    expect(await f.core.queueStaleCohort(beforeCapture.local_main, beforeCapture.server_device_ref)).toBe(true);
    const queue = await f.plugin.readQueue();
    await f.remote(REMOTE_EDIT, { 'renamed.md': 'competing destination\n' });
    const originalPush = f.server.sync.pushDeviceCommit.bind(f.server.sync);
    let createdSuccessor = false;
    f.server.sync.pushDeviceCommit = async (...args: any[]) => {
      const result = await (originalPush as (...values: any[]) => Promise<any>)(...args);
      if (!createdSuccessor) {
        createdSuccessor = true;
        await f.core.adapter.rename('renamed.md', 'final.md');
        await f.plugin.client.recordLocalRenameHint('renamed.md', 'final.md');
      }
      return result;
    };
    expect((await f.core.uploadQueuedCommit(queue)).status).toBe('conflicted');
    expect((await f.provenance()).rename_pairs[0]).toMatchObject({
      source_path: 'renamed.md', destination_path: 'final.md', blocked_commit: queue.pending_commit
    });
    const predecessor = (await f.server.store.snapshot()).conflicts.find((row) => row.status === 'open')!;
    const review = await f.server.app.inject({ method: 'GET', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${predecessor.conflict_id}` });
    await f.server.app.inject({ method: 'POST', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${predecessor.conflict_id}/resolve`,
      payload: { expected_main: review.json().conflict.expected_main, resolution_kind: 'keep_server' } });
    await f.plugin.pollRemoteEventsAndApply();
    let result = await f.plugin.syncOnce();
    for (let attempt = 0; result.status !== 'Synced' && attempt < 3; attempt += 1) result = await f.plugin.syncOnce();
    expect(result.status).toBe('Synced');
    expect((await f.provenance()).rename_pairs).toEqual([]);
    expect((await f.plugin.readState()).last_error_code).toBeNull();
    expect((await f.server.store.snapshot()).conflicts.filter((row) => row.status === 'open')).toEqual([]);
    // keep_server retained the predecessor source and competing destination; the
    // successor move still lands as an ordinary add, so no device bytes are lost.
    expect(await f.canonical('final.md')).toBe(DEVICE_EDIT);
    expect(await f.canonical('renamed.md')).toBe('competing destination\n');
    expect(await f.canonical('note.md')).toBe(REMOTE_EDIT);
    expect(await readFile(join(f.dir, 'final.md'), 'utf8')).toBe(DEVICE_EDIT);
  });

  it('syncs a recreated rename source as an ordinary edit plus add', async () => {
    const f = await fixture();
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.plugin.client.recordLocalRenameHint('note.md', 'renamed.md');
    await f.core.adapter.write('note.md', 'recreated source\n');
    await f.plugin.client.recordLocalChangeHint(['note.md']);
    let result = await f.plugin.syncOnce();
    for (let attempt = 0; result.status !== 'Synced' && attempt < 3; attempt += 1) result = await f.plugin.syncOnce();
    expect(result.status).toBe('Synced');
    expect(await f.canonical('note.md')).toBe('recreated source\n');
    expect(await f.canonical('renamed.md')).toBe(BASE);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe('recreated source\n');
    expect(await readFile(join(f.dir, 'renamed.md'), 'utf8')).toBe(BASE);
    expect((await f.provenance()).rename_pairs).toEqual([]);
  });

  it('retries a frozen rename after a root-policy exclusion is undone', async () => {
    const f = await fixture();
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.plugin.client.recordLocalRenameHint('note.md', 'renamed.md');
    const state = await f.plugin.readState();
    expect(await f.core.queueStaleCohort(state.local_main, state.server_device_ref)).toBe(true);
    const queue = await f.plugin.readQueue();
    await f.core.adapter.write('.gitignore', 'renamed.md\n');
    expect((await f.core.readRootIgnorePolicy()).policy.ignores('renamed.md')).toBe(true);
    expect(await f.core.queuedCommitRootPolicyIsStale(queue.pending_commit)).toBe(true);
    await expect(f.core.rebuildQueuedCommitForRootPolicy(queue.pending_commit, await f.plugin.readState(), queue))
      .rejects.toMatchObject({ code: 'rename_endpoint_ignored' });
    expect(await f.plugin.readQueue()).toMatchObject({
      pending_commit: queue.pending_commit,
      pending_rename_pairs: [{ source_path: 'note.md', destination_path: 'renamed.md' }],
      pending_capture_id: queue.pending_capture_id
    });
    await expect(f.core.uploadQueuedCommit(queue)).rejects.toMatchObject({ code: 'rename_endpoint_ignored' });
    expect(await f.plugin.readState()).toMatchObject({
      last_error_code: 'rename_endpoint_ignored',
      last_error_details: { source_path: 'note.md', destination_path: 'renamed.md' }
    });
    await f.core.adapter.remove('.gitignore');
    let result = await f.plugin.syncOnce();
    for (let attempt = 0; result.status !== 'Synced' && attempt < 3; attempt += 1) result = await f.plugin.syncOnce();
    expect(result.status).toBe('Synced');
    expect(await f.canonical('renamed.md')).toBe(BASE);
    await expect(f.canonical('note.md')).rejects.toThrow();
  });

  it('recovers a stranded paired commit before queue publication and strips internal metadata from the wire pair', async () => {
    const f = await fixture();
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.plugin.client.recordLocalRenameHint('note.md', 'renamed.md');
    const state = await f.plugin.readState();
    const updateQueue = f.core.updateQueue.bind(f.core);
    f.core.updateQueue = async (...args: any[]) => {
      if ((await f.core.readStaleProvenance()).intent?.rename_pairs?.length) throw new Error('queue publication interrupted');
      return await updateQueue(...args);
    };
    await expect(f.core.queueStaleCohort(state.local_main, state.server_device_ref)).rejects.toThrow('queue publication interrupted');
    const stranded = await f.provenance();
    expect(stranded.intent.commit).toMatch(/^[0-9a-f]{40}$/u);
    expect(stranded.rename_pairs).toEqual([]);
    const restarted = await f.restart();
    const queue = await restarted.plugin.readQueue();
    expect(queue.pending_rename_pairs).toEqual([{ source_path: 'note.md', destination_path: 'renamed.md' }]);
    expect(Object.keys(queue.pending_rename_pairs![0]!).sort()).toEqual(['destination_path', 'source_path']);
    expect(queue.pending_capture_id).toBe(stranded.intent.capture_id);
    let result = await restarted.plugin.syncOnce();
    for (let attempt = 0; result.status !== 'Synced' && attempt < 3; attempt += 1) result = await restarted.plugin.syncOnce();
    expect(result.status).toBe('Synced');
    expect(await f.canonical('renamed.md')).toBe(BASE);
    await expect(f.canonical('note.md')).rejects.toThrow();
  });

  it('recovers a paired terminal chunk result after checkpoint-retirement failure and restart', async () => {
    const f = await fixture();
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.plugin.client.recordLocalRenameHint('note.md', 'renamed.md');
    const state = await f.plugin.readState();
    expect(await f.core.queueStaleCohort(state.local_main, state.server_device_ref)).toBe(true);
    const queue = await f.plugin.readQueue();
    const remove = f.core.fsp.rm.bind(f.core.fsp);
    let failed = false;
    f.core.fsp.rm = async (path: string, ...args: any[]) => {
      if (path === f.core.uploadTransferPath && !failed) { failed = true; throw new Error('paired terminal retirement failure'); }
      return remove(path, ...args);
    };
    await expect(f.core.uploadQueuedCommit(queue)).rejects.toThrow('paired terminal retirement failure');
    f.core.fsp.rm = remove;
    const checkpoint = await f.core.readUploadCheckpoint();
    expect(checkpoint.rename_pairs).toEqual([{ source_path: 'note.md', destination_path: 'renamed.md' }]);
    expect(checkpoint.capture_id).toBe(queue.pending_capture_id);
    const checkpointPath = f.core.uploadTransferPath;
    const originalCheckpoint = await f.core.fsp.readFile(checkpointPath);
    const altered = JSON.parse(originalCheckpoint.toString('utf8'));
    altered.rename_pairs = [{ source_path: 'note.md', destination_path: 'other.md' }];
    altered.transfer_request.rename_pairs = altered.rename_pairs;
    altered.attempt_id = `xfer_${createHash('sha256').update(Buffer.from(stableJson(altered.transfer_request))).digest('hex').slice(0, 32)}`;
    await f.core.fsp.writeFile(checkpointPath, JSON.stringify(altered));
    await expect(f.core.uploadQueuedCommit(queue)).rejects.toMatchObject({ code: 'upload_checkpoint_recovery_required' });
    await f.core.fsp.writeFile(checkpointPath, originalCheckpoint);
    const restarted = await f.restart();
    let result = await restarted.plugin.syncOnce();
    for (let attempt = 0; result.status !== 'Synced' && attempt < 3; attempt += 1) result = await restarted.plugin.syncOnce();
    expect(result.status).toBe('Synced');
    expect(await f.canonical('renamed.md')).toBe(BASE);
    await expect(f.canonical('note.md')).rejects.toThrow();
    expect((await f.server.store.snapshot()).conflicts.filter((row) => row.status === 'open')).toEqual([]);
  });

  it('blocks an explicit rename before upload when the server lacks the capability', async () => {
    const f = await fixture();
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.plugin.client.recordLocalRenameHint('note.md', 'renamed.md');
    const capabilities = f.core.syncCapabilities.bind(f.core);
    f.core.syncCapabilities = async () => {
      const current = await capabilities();
      return { ...current, capabilities: current.capabilities.filter((item: string) => item !== 'rename-pairs-v1') };
    };
    const push = vi.spyOn(f.server.sync, 'pushDeviceCommit');
    await expect(f.plugin.syncOnce()).rejects.toMatchObject({ code: 'server_update_required' });
    expect(push).not.toHaveBeenCalled();
    expect(await readFile(join(f.dir, 'renamed.md'), 'utf8')).toBe(BASE);
    await expect(readFile(join(f.dir, 'note.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await f.plugin.readQueue()).pending_rename_pairs).toEqual([
      { source_path: 'note.md', destination_path: 'renamed.md' }
    ]);
    expect((await f.provenance()).intent.rename_pairs).toHaveLength(1);
  });

  it.each([
    { transport: 'multipart' as const, restart: false },
    { transport: 'chunks' as const, restart: true }
  ])('uploads one explicit paired proposal over $transport (restart=$restart)', async ({ transport, restart }) => {
    const f = await fixture();
    await f.remote(REMOTE_EDIT);
    const stage = f.core.stageRecoveryBundleFiles.bind(f.core);
    let injected = false;
    f.core.stageRecoveryBundleFiles = async (...args: any[]) => {
      if (!injected) {
        injected = true;
        await f.core.adapter.write('note.md', DEVICE_EDIT);
      }
      return stage(...args);
    };
    await f.core.pullAndApply(true);
    expect((await f.plugin.syncOnce()).status).toBe('Conflict resolution needed');
    const conflict = (await f.server.store.snapshot()).conflicts.find((r) => r.status === 'open')!;
    const review = await f.server.app.inject({ method: 'GET', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${conflict.conflict_id}` });
    expect((await f.server.app.inject({ method: 'POST', headers: f.headers,
      url: `/api/v1/vaults/${f.vaultId}/conflicts/${conflict.conflict_id}/resolve`,
      payload: { expected_main: review.json().conflict.expected_main, resolution_kind: 'use_device' }
    })).statusCode).toBe(200);
    await f.plugin.pollRemoteEventsAndApply();
    const resolved = await f.canonical();
    expect(resolved).toBe(DEVICE_EDIT);

    await f.core.adapter.rename('note.md', 'renamed.md');
    let watcherPair: any;
    pluginMain.queueRenameWatcherEvent({ queueSyncFromWatcher: (_paths: string[], pair: unknown) => { watcherPair = pair; } },
      { path: 'renamed.md' }, 'note.md');
    expect(watcherPair).toEqual({ source_path: 'note.md', destination_path: 'renamed.md' });
    await f.plugin.client.recordLocalRenameHint(watcherPair.source_path, watcherPair.destination_path);
    const saved = await f.provenance();
    expect(saved.rename_pairs).toEqual([{
      source_path: 'note.md', destination_path: 'renamed.md', generation: 0, base: f.m0,
      events: [{ source_path: 'note.md', destination_path: 'renamed.md' }]
    }]);
    let active = f.plugin;
    if (restart) active = (await f.restart()).plugin;
    const activeCore = active.client as any;
    if (transport === 'multipart') {
      const capabilities = activeCore.syncCapabilities.bind(activeCore);
      activeCore.syncCapabilities = async () => {
        const current = await capabilities();
        return { ...current, capabilities: current.capabilities.filter((item: string) => item !== 'git-object-pack-chunks-v1') };
      };
    }
    let syncResult = await active.syncOnce();
    for (let attempt = 0; syncResult.status !== 'Synced' && attempt < 3; attempt += 1) {
      syncResult = await active.syncOnce();
    }
    expect(syncResult.status).toBe('Synced');
    const queue = await active.readQueue();
    expect(queue.pending_rename_pairs || []).toEqual([]);
    await expect(f.canonical('note.md')).rejects.toThrow();
    expect(await f.canonical('renamed.md')).toBe(DEVICE_EDIT);
    const state = await active.readState();
    const deviceCommit = await f.server.git.getRef(f.vaultId, state.device_ref!);
    const operation = (await f.server.store.exportOperationHistory(f.vaultId)).find((row) =>
      row.operation_type === 'device_push' && row.device_id === state.device_id && row.target_commit === deviceCommit)!;
    expect(operation.prepared_manifest?.proposal_base).toBe(f.m0);
    expect(operation.prepared_manifest?.rename_pairs).toEqual([{ source_path: 'note.md', destination_path: 'renamed.md' }]);
    const proposedPaths = await f.server.git.listTreePaths(f.vaultId, deviceCommit!);
    expect(proposedPaths).not.toContain('note.md');
    expect(proposedPaths).toContain('renamed.md');
    expect((await f.server.store.snapshot()).conflicts.filter((row) => row.status === 'open')).toEqual([]);
    expect((await f.plugin.readState()).last_error_code).toBeNull();
  });
});

// OBTS-SYNC-ACK-001: an own accepted commit P stays the clean reference of its
// paths across a catch-up pass whose target (another device's earlier commit,
// retained from a pull) does not contain P.
describe('own accepted commit carried across a catch-up pass', () => {
  const OWN = 'own text\n';
  async function ownAcceptedDuringCatchup(during: 'delete' | 'rename' | 'edit' | 'none', remoteOnOwnAfter = false, staleEditor = false) {
    const f = await fixture();
    const otherDir = join(f.root, 'other');
    await mkdir(otherDir);
    const other = new ObtsPluginClient(otherDir, { serverUrl: f.url, deviceName: 'stale-other' });
    await f.pair(other);
    await other.syncOnce({ fullAudit: true });
    // P adds own.md; its upload fails once, so P stays queued.
    await writeFile(join(f.dir, 'own.md'), OWN);
    await f.core.recordLocalChangeHint(['own.md']);
    const upload = f.core.uploadQueuedCommit.bind(f.core);
    f.core.uploadQueuedCommit = async () => { throw Object.assign(new Error('offline'), { code: 'network_error' }); };
    await f.plugin.syncOnce().catch(() => undefined);
    f.core.uploadQueuedCommit = upload;
    const p = (await f.core.readQueue()).pending_commit;
    expect(p).toBeTruthy();
    // Another device's commit arrives; the poll pulls it but keeps it for later, behind queued P.
    await writeFile(join(otherDir, 'note.md'), REMOTE);
    await other.syncOnce({ fullAudit: true });
    const remoteCommit = (await f.server.git.getRef(f.vaultId, 'refs/heads/main'))!;
    await f.core.pollRemoteEventsAndApply({ deltaApply: true });
    expect((await f.plugin.readState()).local_main).toBe(f.m0);
    if (remoteOnOwnAfter) {
      // The other device edits P's file once P is merged.
      const merge = f.server.sync as any;
      const original = merge.mergeDeviceCommit.bind(merge);
      merge.mergeDeviceCommit = async (...args: any[]) => {
        const result = await original(...args);
        merge.mergeDeviceCommit = original;
        await f.remote(REMOTE, { 'own.md': 'other device line\nown text\n' });
        return result;
      };
    }
    // An editor still showing note.md's pre-apply bytes with a typed line saves
    // when the first pass, which writes the other device's change there, ends,
    // and then closes, so it does not keep saving the same stale buffer.
    let view: string | null = null;
    if (staleEditor) openEditor(f, 'note.md', () => view ?? BASE);
    const targets: string[] = [];
    const apply = f.core.applyTargetMain.bind(f.core);
    f.core.applyTargetMain = async (...args: any[]) => {
      targets.push(args[0]);
      if (staleEditor && args[0] === remoteCommit) view = LOCAL;
      const applied = await apply(...args);
      // The editor saved its stale buffer at the end of that pass; then it closes.
      if (staleEditor && args[0] === remoteCommit) f.core.plugin.app.workspace = { getLeavesOfType: () => [] };
      if (args[0] === remoteCommit) {
        if (during === 'delete') await f.core.adapter.remove('own.md');
        if (during === 'rename') {
          await f.core.adapter.rename('own.md', 'renamed.md');
          await f.core.recordLocalRenameHint('own.md', 'renamed.md');
        }
        if (during === 'edit') await f.core.adapter.write('own.md', 'own text\nuser line\n');
        if (during !== 'none') await f.core.recordLocalChangeHint(['own.md']);
      }
      return applied;
    };
    await f.plugin.syncOnce();
    f.core.applyTargetMain = apply;
    // The catch-up applied the retained commit first, then the target carrying P.
    expect(targets[0]).toBe(remoteCommit);
    expect(targets.length).toBeGreaterThan(1);
    return { f, p };
  }
  async function settle(f: Awaited<ReturnType<typeof fixture>>) {
    for (let round = 0; round < 3; round += 1) {
      await markHorizonsExpired(f.core);
      await f.plugin.syncOnce();
    }
    const main = (await f.server.git.getRef(f.vaultId, 'refs/heads/main'))!;
    expect((await f.plugin.readState()).local_main).toBe(main);
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
    return new Set(await f.server.git.listTreePaths(f.vaultId, main));
  }

  it.each(['delete', 'rename'] as const)('keeps P\'s file %sd during the catch-up and syncs it without a conflict', async (during) => {
    const { f } = await ownAcceptedDuringCatchup(during);
    const local = await readdir(f.dir);
    expect(local).not.toContain('own.md');
    const server = await settle(f);
    expect(server.has('own.md')).toBe(false);
    expect((await readdir(f.dir)).includes('own.md')).toBe(false);
    if (during === 'rename') {
      expect(server.has('renamed.md')).toBe(true);
      expect(await f.canonical('renamed.md')).toBe(OWN);
    }
    expect(await f.canonical()).toBe(REMOTE);
  }, 120_000);

  it('keeps an edit typed into P\'s file during the catch-up', async () => {
    const { f } = await ownAcceptedDuringCatchup('edit');
    expect(await readFile(join(f.dir, 'own.md'), 'utf8')).toBe('own text\nuser line\n');
    await settle(f);
    expect(await f.canonical('own.md')).toBe('own text\nuser line\n');
  }, 120_000);

  it('takes another device\'s later change to P\'s file when the user left it alone', async () => {
    const { f } = await ownAcceptedDuringCatchup('none', true);
    await settle(f);
    expect(await readFile(join(f.dir, 'own.md'), 'utf8')).toBe('other device line\nown text\n');
    expect(await f.canonical('own.md')).toBe('other device line\nown text\n');
  }, 120_000);

  it('still proposes a stale editor save over the first pass\'s write at the pre-apply base', async () => {
    const { f, p } = await ownAcceptedDuringCatchup('none', false, true);
    for (let round = 0; round < 3; round += 1) {
      await markHorizonsExpired(f.core);
      await f.plugin.syncOnce().catch(() => undefined);
    }
    const conflicts = (await f.server.store.snapshot()).conflicts;
    const canonical = await f.canonical();
    // The other device's line is never dropped: merged with the typed line, or kept in a protected conflict.
    expect(canonical).toContain('remote');
    if (conflicts.length === 0) expect(canonical).toBe(MERGED);
    else expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toContain('local');
    expect(await f.canonical('own.md')).toBe(OWN);
    expect(p).toBeTruthy();
  }, 120_000);

  it('merges a user edit with another device\'s later change to P\'s file, or protects both', async () => {
    const { f } = await ownAcceptedDuringCatchup('edit', true);
    expect(await readFile(join(f.dir, 'own.md'), 'utf8')).toBe('own text\nuser line\n');
    for (let round = 0; round < 3; round += 1) {
      await markHorizonsExpired(f.core);
      await f.plugin.syncOnce().catch(() => undefined);
    }
    const conflicts = (await f.server.store.snapshot()).conflicts;
    const canonical = await f.canonical('own.md');
    if (conflicts.length === 0) {
      expect(canonical).toContain('other device line');
      expect(canonical).toContain('user line');
    } else {
      // A protected conflict keeps both texts reviewable; the device keeps the user's bytes.
      expect(canonical).toContain('other device line');
      expect(await readFile(join(f.dir, 'own.md'), 'utf8')).toContain('user line');
    }
  }, 120_000);
});

// OBTS-SYNC-ACK-001, catch-up: the same carried own commit seen from a note the
// user keeps editing. The last catch-up step must not hold the note at the base
// from before the device's own accepted upload.
describe('a catch-up step that carries the device\'s own accepted commit', () => {
  const CONTINUED = LOCAL.replace('local', 'local and typed on');
  // The device's own commit P is queued while a pull checkpoint for an older
  // target C1 is retained; the server then merges P onto C1. The next pull is
  // a catch-up: first C1, which lacks P (M0 stays the pre-upload local_main),
  // then a target that contains P.
  async function retainedCatchupFixture(c1Note: string) {
    const f = await fixture();
    const c1 = await f.remote(c1Note, { 'other.md': 'other\n' });
    await f.core.adapter.write('note.md', LOCAL);
    const p = await f.core.createLocalCommit('own edit');
    await f.core.writeQueue({ pending_commit: p, expected_device_ref: f.m0, status: 'queued_local', attempts: 0 });
    expect(await f.core.pullAndApply(true)).toBe(false);
    expect((await f.plugin.readState()).local_main).toBe(f.m0);
    expect((await f.core.uploadQueuedCommit(await f.plugin.readQueue())).status).toBe('merged');
    // Same line as P's change: with M0 as base the server would see P as concurrent.
    await f.core.adapter.write('note.md', CONTINUED);
    await f.plugin.recordLocalChangeHint(['note.md']);
    const targets: string[] = [];
    const apply = f.core.applyTargetMain.bind(f.core);
    f.core.applyTargetMain = async (target: string, ...rest: any[]) => { targets.push(target); return apply(target, ...rest); };
    return { f, p, c1, targets };
  }
  async function syncUntilSettled(f: Awaited<ReturnType<typeof fixture>>) {
    let status = '';
    for (let attempt = 0; attempt < 6 && !['Synced', 'Conflict resolution needed'].includes(status); attempt += 1) {
      status = (await f.plugin.syncOnce()).status;
    }
    return status;
  }

  it('one writer: leaves no base older than P on the note and merges the continued edits', async () => {
    const { f, p, c1, targets } = await retainedCatchupFixture(BASE);
    expect(await f.core.pullAndApply(true)).toBe(true);
    expect(targets[0]).toBe(c1);
    expect(targets.length).toBeGreaterThan(1);
    expect(await f.core.isAncestor(p, targets.at(-1))).toBe(true);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(CONTINUED);
    // No base older than P may stay on the note: no obligation at all, or one at P.
    const held = (await f.provenance()).obligations['note.md']?.base;
    expect(held === undefined || held === p).toBe(true);
    expect(await syncUntilSettled(f)).toBe('Synced');
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
    expect(await f.canonical()).toBe(CONTINUED);
    // The next edit settles on top of the accepted cohort, still without a conflict.
    const again = CONTINUED.replace('typed on', 'typed on again');
    await f.core.adapter.write('note.md', again);
    await f.plugin.recordLocalChangeHint(['note.md']);
    expect(await syncUntilSettled(f)).toBe('Synced');
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
    expect(await f.canonical()).toBe(again);
    expect(await f.canonical('other.md')).toBe('other\n');
  });

  // Control (rule 2): another device changed the note in C1, so the target's
  // entry is not P's; the note keeps M0 and the other device's text ends in a
  // merge or a protected conflict.
  it('keeps the catch-up M0 where the target merged another device\'s change into the note', async () => {
    const { f } = await retainedCatchupFixture(REMOTE);
    expect(await f.core.pullAndApply(true)).toBe(true);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(CONTINUED);
    expect((await f.provenance()).obligations['note.md']?.base).toBe(f.m0);
    const status = await syncUntilSettled(f);
    if (status === 'Synced') expect(await f.canonical()).toBe(CONTINUED.replace('first', 'remote'));
    else {
      expect(status).toBe('Conflict resolution needed');
      expect(await f.canonical()).toBe(MERGED);
    }
  });

  // Control (rule 2): an earlier catch-up step left a horizon on the note, as a
  // write would, after which an editor may save bytes derived from that write.
  // The note keeps M0 and P's accepted text is not silently replaced.
  it('keeps the catch-up M0 when an earlier step left a horizon on the note', async () => {
    const { f, p, targets } = await retainedCatchupFixture(BASE);
    const apply = f.core.applyTargetMain;
    f.core.applyTargetMain = async (target: string, ...rest: any[]) => {
      if (targets.length === 1) await f.core.mutateStaleProvenance(async (saved: any) => {
        saved.horizons.push({ apply_id: `apply_${Date.now()}_0123456789abcdef`, base: f.m0, touched: ['note.md'], expiry: Date.now() + HORIZON_LIVE_MS });
      });
      return apply(target, ...rest);
    };
    expect(await f.core.pullAndApply(true)).toBe(true);
    expect(targets.length).toBeGreaterThan(1);
    const saved = await f.provenance();
    expect(saved.obligations['note.md']?.base).toBe(f.m0);
    expect(saved.horizons.some((h: any) => Object.values(h.held_bases || {}).includes(p))).toBe(false);
    await markHorizonsExpired(f.core);
    const status = await syncUntilSettled(f);
    if (status === 'Synced') expect(await f.canonical()).toBe(CONTINUED);
    else {
      expect(status).toBe('Conflict resolution needed');
      expect(await f.canonical()).toBe(LOCAL);
    }
  });
});

// OBTS-PER-OWN-001: the last plugin write into each path and the capture
// record of each own commit, read by OBTS-SYNC-OWN-001.
describe('last plugin write and own capture records', () => {
  const rawProvenance = async (dir: string) => JSON.parse(await readFile(join(dir, '.obts', 'stale-provenance.json'), 'utf8'));

  it('records the target of an apply before its write is visible', async () => {
    let dir = '';
    let atWrite: any;
    vi.spyOn(NodeDataAdapter.prototype, 'writeBinary').mockImplementation(async function (this: NodeDataAdapter, path, bytes) {
      if (dir && path === 'note.md' && Buffer.from(bytes).toString() === REMOTE && !atWrite) atWrite = await rawProvenance(dir);
      return nativeWrite.call(this, path, bytes);
    });
    const f = await fixture();
    const c = await f.remote();
    dir = f.dir;
    await f.core.pullAndApply(true);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(REMOTE);
    expect(atWrite.last_writes['note.md']).toBe(c);
    expect(f.core.lastPluginWrites(await f.provenance(), 'note.md')).toEqual([c]);
  });

  it('keeps the record across a crash and restart, and startup recovery folds a journal the record missed', async () => {
    const f = await fixture();
    const c = await f.remote();
    f.core.clearApplyState = async () => { throw new Error('crash after C written'); };
    await expect(f.core.pullAndApply(true)).rejects.toThrow('crash after C');
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(REMOTE);
    expect((await f.provenance()).last_writes['note.md']).toBe(c);
    // A crash between the journal and its first fold: the record lacks the write.
    await f.core.mutateStaleProvenance(async (saved: any) => { saved.last_writes = {}; saved.last_write_epoch = f.m0; });
    expect(f.core.lastPluginWrites(await f.provenance(), 'note.md')).toEqual([f.m0]);
    const next = await f.restart();
    await next.plugin.syncOnce();
    expect(next.core.lastPluginWrites(await next.core.readStaleProvenance(), 'note.md')).toEqual([c]);
  });

  // OBTS-PER-OWN-001 bound: a fold that leaves more than 256 entries prunes
  // the entries the oldest held base contains, and they read as the epoch.
  it.each([[300, true], [200, false]] as const)('prunes the last-write record when a fold leaves more than 256 entries (%i old entries: prunes=%s)', async (entries, prunes) => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.mutateStaleProvenance(async (saved: any) => {
      saved.last_writes = Object.fromEntries(Array.from({ length: entries }, (_unused, i) => [`old/n${i}.md`, f.m0]));
      saved.last_write_epoch = f.m0;
      saved.own_captures = [];
    });
    await f.core.pullAndApply(true);
    const saved = await f.provenance();
    expect(saved.last_writes['note.md']).toBe(c);
    expect(saved.last_write_epoch).toBe(f.m0);
    expect(Object.keys(saved.last_writes).length).toBe(prunes ? 1 : entries + 1);
    // A dropped entry reads as the epoch, which contains its commit.
    expect(f.core.lastPluginWrites(saved, 'old/n5.md')).toEqual([f.m0]);
  });

  it('carries the last write to both endpoints of a rename', async () => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.mutateStaleProvenance(async (saved: any) => { saved.last_writes = { 'note.md': c }; saved.last_write_epoch = f.m0; });
    await f.core.adapter.rename('note.md', 'moved.md');
    await f.core.recordLocalRenameHint('note.md', 'moved.md');
    const saved = await f.provenance();
    expect(saved.last_writes['note.md']).toBe(c);
    expect(saved.last_writes['moved.md']).toBe(c);
    expect(f.core.lastPluginWrites(saved, 'moved.md')).toEqual([c]);
  });

  it('reads a path with no entry as the epoch, set to local_main when the record is first created', async () => {
    const f = await fixture();
    const localMain = (await f.plugin.readState()).local_main;
    await writeFile(join(f.dir, '.obts', 'stale-provenance.json'), JSON.stringify({ version: 4, horizons: [], obligations: {}, intent: null,
      accepted_proposal: null, held_proposals: [], queued_replacement: null, rename_pairs: [] }));
    const upgraded = await f.provenance();
    expect(upgraded.last_write_epoch).toBe(null);
    expect(f.core.lastPluginWrites(upgraded, 'untouched.md')).toBe(null);
    await f.core.mutateStaleProvenance(async () => undefined);
    const saved = await f.provenance();
    expect(saved).toMatchObject({ version: 5, last_write_epoch: localMain, last_writes: {} });
    expect(f.core.lastPluginWrites(saved, 'untouched.md')).toEqual([localMain]);
  });

  it('records an own commit captured without a live write horizon', async () => {
    const f = await fixture();
    await writeFile(join(f.dir, 'note.md'), LOCAL);
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    const commit = (await f.plugin.readState()).server_device_ref;
    const saved = await f.provenance();
    expect(saved.own_captures.find((entry: any) => entry.commit === commit)).toEqual({ commit, capture_parent: f.m0, horizon_paths: [] });
  });

  it('records an own commit captured while a write horizon touched its path', async () => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.mutateStaleProvenance(async (saved: any) => { for (const h of saved.horizons) h.expiry = Date.now() + HORIZON_LIVE_MS; });
    await f.core.adapter.write('note.md', LOCAL);
    await f.core.queueStaleCohort(c, f.m0);
    const queue = await f.plugin.readQueue();
    expect(queue.pending_proposal_base).toBe(f.m0);
    const saved = await f.provenance();
    expect(saved.own_captures.find((entry: any) => entry.commit === queue.pending_commit))
      .toEqual({ commit: queue.pending_commit, capture_parent: c, horizon_paths: ['note.md'] });
  });
});

// OBTS-SYNC-OWN-001: a proposal whose explicit base is older than local_main
// claims local_main when only the device's own accepted uploads changed its
// paths since that base and no plugin write or stale editor could have put
// other bytes there; anything unproven keeps the base.
describe('own-lineage base claim', () => {
  const FIRST = BASE.replace('last', 'own first edit');
  const SECOND = BASE.replace('last', 'own first edit, typed on');
  const THIRD = BASE.replace('last', 'own first edit, typed on again');
  async function syncUntilSettled(f: Awaited<ReturnType<typeof fixture>>) {
    let status = '';
    for (let attempt = 0; attempt < 6 && !['Synced', 'Conflict resolution needed'].includes(status); attempt += 1) {
      status = (await f.plugin.syncOnce()).status;
    }
    return status;
  }
  async function queueCohort(f: Awaited<ReturnType<typeof fixture>>) {
    const state = await f.plugin.readState();
    await f.core.queueStaleCohort(state.local_main, state.server_device_ref);
    return await f.plugin.readQueue();
  }
  // The device's own upload U reaches main as a fast-forward; bookkeeping then
  // holds the note at the pre-upload base, as the open sequences left it.
  async function ownUploadUnderOldBookkeeping() {
    const f = await fixture();
    await f.core.adapter.write('note.md', FIRST);
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    const u = (await f.plugin.readState()).local_main;
    expect(u).not.toBe(f.m0);
    expect(await f.canonical()).toBe(FIRST);
    await f.core.mutateStaleProvenance(async (saved: any) => {
      saved.obligations['note.md'] = { base: f.m0, generation: 0, signature: 'uncaptured' };
    });
    await f.core.adapter.write('note.md', SECOND);
    await f.plugin.recordLocalChangeHint(['note.md']);
    return { f, u };
  }
  async function expectOrdinaryNextProposal(f: Awaited<ReturnType<typeof fixture>>, path: string) {
    expect((await f.provenance()).obligations[path]).toBeUndefined();
    await f.core.adapter.write(path, THIRD);
    await f.plugin.recordLocalChangeHint([path]);
    expect(await queueCohort(f)).toMatchObject({ pending_commit: null });
    expect(await syncUntilSettled(f)).toBe('Synced');
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
    expect(await f.canonical(path)).toBe(THIRD);
  }

  it('one writer: an own fast-forward in range lets the proposal claim local_main, and the next proposal is ordinary', async () => {
    const { f, u } = await ownUploadUnderOldBookkeeping();
    const q = await queueCohort(f);
    expect(q.pending_proposal_base).toBe(u);
    expect((await f.provenance()).obligations['note.md'].base).toBe(u);
    expect(await syncUntilSettled(f)).toBe('Synced');
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
    expect(await f.canonical()).toBe(SECOND);
    await expectOrdinaryNextProposal(f, 'note.md');
  });

  it('one writer: an own server merge in range lets a rename pair claim local_main, and the next proposal is ordinary', async () => {
    const f = await fixture();
    await f.remote(BASE, { 'other.md': 'other\n' });
    await f.core.adapter.write('note.md', FIRST);
    expect(await syncUntilSettled(f)).toBe('Synced');
    const merge = (await f.plugin.readState()).local_main;
    const parsed = (await git.readCommit({ fs: f.core.fs, dir: f.core.vaultDir, gitdir: f.core.gitdir, oid: merge! })).commit;
    expect(parsed.parent).toHaveLength(2);
    expect(await f.canonical()).toBe(FIRST);
    // A rename recorded while the upload was in flight keeps the pre-upload base.
    await f.core.adapter.rename('note.md', 'moved.md');
    await f.core.mutateStaleProvenance(async (saved: any) => {
      saved.rename_pairs.push({ source_path: 'note.md', destination_path: 'moved.md', base: f.m0, generation: 0,
        events: [{ source_path: 'note.md', destination_path: 'moved.md' }] });
    });
    await f.core.adapter.write('moved.md', SECOND);
    await f.plugin.recordLocalChangeHint(['note.md', 'moved.md']);
    const q = await queueCohort(f);
    expect(q.pending_proposal_base).toBe(merge);
    expect(q.pending_rename_pairs).toEqual([{ source_path: 'note.md', destination_path: 'moved.md' }]);
    expect(await syncUntilSettled(f)).toBe('Synced');
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
    expect(await f.canonical('moved.md')).toBe(SECOND);
    await expect(f.canonical('note.md')).rejects.toThrow();
    await expectOrdinaryNextProposal(f, 'moved.md');
  });

  // Control (rule 2): another device's change to the note lies between the
  // base and local_main, so the proposal keeps the base and merges.
  it('keeps the base when another device\'s commit in range changed the path', async () => {
    const f = await fixture();
    await f.core.adapter.write('note.md', FIRST);
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    const u = (await f.plugin.readState()).local_main;
    const c = await f.remote(FIRST.replace('first', 'remote'));
    await f.core.adapter.write('note.md', SECOND);
    await f.core.pullAndApply(true);
    expect((await f.plugin.readState()).local_main).toBe(c);
    await markHorizonsExpired(f.core);
    const q = await queueCohort(f);
    expect(q.pending_proposal_base).toBe(u);
    expect(await syncUntilSettled(f)).toBe('Synced');
    expect(await f.canonical()).toBe(SECOND.replace('first', 'remote'));
  });

  // Control (rule 2): the capture record proves nothing about an own commit it
  // does not list, so the proposal keeps the base and ends in a protected conflict.
  it('keeps the base when the capture record does not cover an own commit in range', async () => {
    const { f } = await ownUploadUnderOldBookkeeping();
    await f.core.mutateStaleProvenance(async (saved: any) => { saved.own_captures = []; });
    expect((await queueCohort(f)).pending_proposal_base).toBe(f.m0);
    expect(await syncUntilSettled(f)).toBe('Conflict resolution needed');
    expect(await f.canonical()).toBe(FIRST);
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(SECOND);
  });

  // Control (rule 2): an own upload captured while a horizon of a plugin write
  // touched the path may hold bytes an editor saved from before that write.
  it('keeps the base when an own upload in range was captured under a live write horizon', async () => {
    const { f } = await ownUploadUnderOldBookkeeping();
    await f.core.mutateStaleProvenance(async (saved: any) => { for (const c of saved.own_captures) c.horizon_paths = ['note.md']; });
    expect((await queueCohort(f)).pending_proposal_base).toBe(f.m0);
  });

  // Control (rule 2): a plugin write into the path that the own upload's
  // capture parent does not contain (a catch-up pass, a kept-main write-back).
  it('keeps the base when the last plugin write into the path came after an own upload\'s capture parent', async () => {
    const { f, u } = await ownUploadUnderOldBookkeeping();
    await f.core.mutateStaleProvenance(async (saved: any) => { saved.last_writes['note.md'] = u; });
    expect((await queueCohort(f)).pending_proposal_base).toBe(f.m0);
  });

  // Control (rule 2): a live horizon of a plugin write on the path.
  // OBTS-PER-OWN-001: a capture record waits in memory until the next
  // provenance mutation writes it.
  async function holdCaptureInMemory(f: Awaited<ReturnType<typeof fixture>>, commit: string) {
    let capture: any;
    await f.core.mutateStaleProvenance(async (saved: any) => {
      capture = saved.own_captures.find((entry: any) => entry.commit === commit);
      saved.own_captures = saved.own_captures.filter((entry: any) => entry.commit !== commit);
    });
    expect(capture).toBeTruthy();
    f.core.pendingOwnCaptures = [capture];
    return capture;
  }

  it('stores a capture record with the next provenance mutation, not when the commit is made', async () => {
    const f = await fixture();
    await f.core.adapter.write('note.md', FIRST);
    const commit = await f.core.createLocalCommit('own edit');
    expect((await f.provenance()).own_captures.some((entry: any) => entry.commit === commit)).toBe(false);
    expect(f.core.pendingOwnCaptures.map((entry: any) => entry.commit)).toEqual([commit]);
    await f.core.mutateStaleProvenance(async () => undefined);
    expect((await f.provenance()).own_captures.find((entry: any) => entry.commit === commit))
      .toEqual({ commit, capture_parent: f.m0, horizon_paths: [] });
    expect(f.core.pendingOwnCaptures).toEqual([]);
  });

  it('claims on a capture record still waiting in memory', async () => {
    const { f, u } = await ownUploadUnderOldBookkeeping();
    await holdCaptureInMemory(f, u!);
    const saved = await f.provenance();
    expect(saved.own_captures.some((entry: any) => entry.commit === u)).toBe(false);
    expect(await f.core.ownLineageClaim(saved, u, f.m0, ['note.md'])).toBe(u);
    const q = await queueCohort(f);
    expect(q.pending_proposal_base).toBe(u);
    expect((await f.provenance()).own_captures.some((entry: any) => entry.commit === u)).toBe(true);
  });

  it('keeps the base when a restart lost a capture record that was still waiting in memory', async () => {
    const { f, u } = await ownUploadUnderOldBookkeeping();
    await holdCaptureInMemory(f, u!);
    // A crash or restart drops the client's memory.
    const next = await f.restart();
    expect(next.core.pendingOwnCaptures).toEqual([]);
    const state = await next.plugin.readState();
    await next.core.queueStaleCohort(state.local_main, state.server_device_ref);
    expect((await next.plugin.readQueue()).pending_proposal_base).toBe(f.m0);
  });

  it('keeps the base while a horizon of a plugin write touches the path', async () => {
    const { f, u } = await ownUploadUnderOldBookkeeping();
    await f.core.mutateStaleProvenance(async (saved: any) => {
      saved.horizons.push({ apply_id: `apply_${Date.now()}_0123456789abcdef`, base: u, touched: ['note.md'], expiry: Date.now() + HORIZON_LIVE_MS });
    });
    expect((await queueCohort(f)).pending_proposal_base).toBe(f.m0);
  });

  // The decision runs only for a proposal with an explicit base older than
  // local_main; this measures what it adds to queueing one such proposal.
  it('reports the file-system calls the decision adds to one explicit-base proposal', async () => {
    const methods = ['readBinary', 'readBinaryRange', 'writeBinary', 'writeBinaryExclusive', 'stat', 'list', 'mkdir',
      'remove', 'rmdir', 'rename', 'syncFile', 'syncDirectory', 'exists', 'read', 'write'];
    const count = async (decide: boolean) => {
      const { f, u } = await ownUploadUnderOldBookkeeping();
      await markHorizonsExpired(f.core);
      if (!decide) f.core.ownLineageClaim = async () => null;
      const proto = NodeDataAdapter.prototype as any;
      const originals: Array<[string, any]> = methods.filter((m) => typeof proto[m] === 'function').map((m) => [m, proto[m]]);
      let calls = 0;
      for (const [m, original] of originals) proto[m] = async function (this: unknown, ...args: unknown[]) { calls += 1; return await original.apply(this, args); };
      try {
        expect((await queueCohort(f)).pending_proposal_base).toBe(decide ? u : f.m0);
      } finally {
        for (const [m, original] of originals) proto[m] = original;
      }
      return calls;
    };
    const withDecision = await count(true);
    const without = await count(false);
    console.log(`own-lineage decision: one explicit-base proposal queues with ${withDecision} adapter calls (claim), ${without} without the decision`);
    expect(withDecision - without).toBeLessThanOrEqual(DECISION_COST_BOUND);
  });

  // A live plugin-write horizon that appears on the path after the first read
  // but before the intent is published: the claim is decided again there.
  async function injectWriteHorizonBeforeIntent(f: Awaited<ReturnType<typeof fixture>>, u: string) {
    const create = f.core.createStaleCohortCommit.bind(f.core);
    const seen: any[] = [];
    f.core.createStaleCohortCommit = async (...args: any[]) => {
      seen.push(args[7]);
      await f.core.mutateStaleProvenance(async (saved: any) => {
        saved.horizons.push({ apply_id: `apply_${Date.now()}_0123456789abcdef`, base: u, touched: ['note.md'], expiry: Date.now() + HORIZON_LIVE_MS });
      });
      return create(...args);
    };
    return seen;
  }

  it('keeps the base and moves no record when a write horizon appears on the path before the intent is published', async () => {
    const { f, u } = await ownUploadUnderOldBookkeeping();
    const seen = await injectWriteHorizonBeforeIntent(f, u!);
    const q = await queueCohort(f);
    // The first read had decided to claim; the publication kept B.
    expect(seen).toEqual([{ to: u, paths: ['note.md'], confirmed: false }]);
    expect(q.pending_proposal_base).toBe(f.m0);
    const saved = await f.provenance();
    expect(saved.intent.base).toBe(f.m0);
    expect(saved.obligations['note.md'].base).toBe(f.m0);
  });

  // A proposal that keeps B queues what the code without the decision queues:
  // the same tree, message, base, pairs and queue fields, the same intent, and
  // the same obligations, pairs and horizon bases.
  it.each(['the capture record misses the own commit', 'a write horizon appears before the intent'] as const)(
    'queues the same proposal and records as without the decision when it keeps the base: %s', async (kind) => {
      const run = async (decide: boolean) => {
        const { f, u } = await ownUploadUnderOldBookkeeping();
        if (kind === 'the capture record misses the own commit') {
          await f.core.mutateStaleProvenance(async (saved: any) => { saved.own_captures = []; });
        } else await injectWriteHorizonBeforeIntent(f, u!);
        if (!decide) f.core.ownLineageClaim = async () => null;
        // The horizons the earlier syncs left (touching no path) elapse after
        // 3 s; whether classification drops them depends on host speed, so
        // both runs drop them before it.
        await markHorizonsExpired(f.core);
        const q = await queueCohort(f);
        const commit = (await git.readCommit({ fs: f.core.fs, dir: f.core.vaultDir, gitdir: f.core.gitdir, oid: q.pending_commit! })).commit;
        const saved = await f.provenance();
        const ids = (text: string) => text.replaceAll(f.m0, 'M0').replaceAll(u!, 'U');
        return ids(JSON.stringify({
          tree: commit.tree, parent: commit.parent, message: commit.message,
          queue: { base: q.pending_proposal_base, pairs: q.pending_rename_pairs, expected: q.expected_device_ref, changed: q.changed_paths, status: q.status },
          intent: { ...saved.intent, capture_id: null, commit: null },
          obligations: saved.obligations, rename_pairs: saved.rename_pairs,
          horizons: saved.horizons.map((h: any) => ({ base: h.base, touched: h.touched, held: h.held_bases ?? null }))
            .sort((a: any, b: any) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
        }));
      };
      const withDecision = await run(true);
      expect(withDecision).toContain('"base":"M0"');
      expect(withDecision).toBe(await run(false));
    });
});

describe('own-lineage base claim with a stale editor and a second local writer', () => {
  // Control (rule 2), trace K's shape: an apply writes the note, a second local
  // program adds a line, the device's own upload is captured while the apply's
  // horizon still lives, then an editor still holding the pre-apply bytes saves
  // over the file. The second writer's line stays in main, by a merge or a
  // protected conflict.
  it('keeps the second writer\'s text after a stale editor save over an upload captured under a live write horizon', async () => {
    const f = await fixture();
    const c = await f.remote();
    await f.core.pullAndApply(true);
    await f.core.mutateStaleProvenance(async (saved: any) => { for (const h of saved.horizons) h.expiry = Date.now() + HORIZON_LIVE_MS; });
    expect(await readFile(join(f.dir, 'note.md'), 'utf8')).toBe(REMOTE);
    const secondWriter = `${REMOTE}second writer line\n`;
    await f.core.adapter.write('note.md', secondWriter);
    await f.core.queueStaleCohort(c, f.m0);
    const q = await f.plugin.readQueue();
    const capture = (await f.provenance()).own_captures.find((entry: any) => entry.commit === q.pending_commit);
    expect(capture.horizon_paths).toEqual(['note.md']);
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    expect(await f.canonical()).toBe(secondWriter);
    // The stale editor saves the pre-apply bytes with the user's typing.
    await f.core.adapter.write('note.md', LOCAL);
    await f.plugin.recordLocalChangeHint(['note.md']);
    await markHorizonsExpired(f.core);
    let status = '';
    for (let attempt = 0; attempt < 6 && !['Synced', 'Conflict resolution needed'].includes(status); attempt += 1) {
      status = (await f.plugin.syncOnce()).status;
      await markHorizonsExpired(f.core);
    }
    expect(['Synced', 'Conflict resolution needed']).toContain(status);
    expect(await f.canonical()).toContain('second writer line');
  });
});

// OBTS-SYNC-OWN-001 controls for a note inside a folder.
describe('own-lineage base claim under a folder', () => {
  const FIRST = 'inner first\n\nmiddle\n\nlast\n';
  const SECOND = 'inner first, typed on\n\nmiddle\n\nlast\n';
  async function syncUntilSettled(f: Awaited<ReturnType<typeof fixture>>) {
    let status = '';
    for (let attempt = 0; attempt < 6 && !['Synced', 'Conflict resolution needed'].includes(status); attempt += 1) {
      status = (await f.plugin.syncOnce()).status;
    }
    return status;
  }
  async function queueCohort(f: Awaited<ReturnType<typeof fixture>>) {
    const state = await f.plugin.readState();
    await f.core.queueStaleCohort(state.local_main, state.server_device_ref);
    return await f.plugin.readQueue();
  }

  // Control (rule 2): an apply that creates a folder and writes another
  // device's bytes into a note inside it lists the note itself.
  it('keeps the base while the horizon of an apply that wrote the note inside a new folder lives', async () => {
    const f = await fixture();
    const c = await f.remote(BASE, { 'folder/inner.md': FIRST });
    await f.core.pullAndApply(true);
    await f.core.mutateStaleProvenance(async (saved: any) => { for (const h of saved.horizons) h.expiry = Date.now() + HORIZON_LIVE_MS; });
    const horizon = (await f.provenance()).horizons.find((h: any) => h.touched.includes('folder/inner.md'));
    expect(horizon).toBeTruthy();
    await f.core.adapter.write('folder/inner.md', SECOND);
    await f.core.queueStaleCohort(c, f.m0);
    const q = await f.plugin.readQueue();
    expect(q.pending_proposal_base).toBe(f.m0);
    const capture = (await f.provenance()).own_captures.find((entry: any) => entry.commit === q.pending_commit);
    expect(capture.horizon_paths).toContain('folder/inner.md');
    // Both sides added the note at the base: a protected conflict keeps both.
    expect(await syncUntilSettled(f)).toBe('Conflict resolution needed');
    expect(await f.canonical('folder/inner.md')).toBe(FIRST);
    expect(await readFile(join(f.dir, 'folder', 'inner.md'), 'utf8')).toBe(SECOND);
  });

  // Control (rule 2): another device deleted the folder that holds the note,
  // so its commit is in range and the proposal keeps the base.
  it('keeps the base when another device deleted the folder that holds the note', async () => {
    const f = await fixture();
    await mkdir(join(f.dir, 'folder'));
    await writeFile(join(f.dir, 'folder', 'inner.md'), FIRST);
    expect(await syncUntilSettled(f)).toBe('Synced');
    const u = (await f.plugin.readState()).local_main;
    const prior = await f.server.git.getRef(f.vaultId, 'refs/heads/main');
    const tree = await f.server.git.createTreeFromCommitWithChanges({ vaultId: f.vaultId, sourceCommit: prior!, writes: new Map(), deletes: ['folder/inner.md'] });
    const c = await f.server.git.createMainCommitFromTree({ vaultId: f.vaultId, tree, parentMain: prior!, subject: 'remote folder delete', body: '', actor: 'fixture' });
    await f.server.git.updateRef(f.vaultId, 'refs/heads/main', c, prior);
    await f.server.store.mutate((db: any) => { db.vaults.find((v: any) => v.vault_id === f.vaultId)!.current_main = c; });
    await f.core.adapter.write('folder/inner.md', SECOND);
    await f.core.pullAndApply(true);
    expect((await f.plugin.readState()).local_main).toBe(c);
    await markHorizonsExpired(f.core);
    const q = await queueCohort(f);
    expect(q.pending_proposal_base).toBe(u);
    const status = await syncUntilSettled(f);
    expect(['Synced', 'Conflict resolution needed']).toContain(status);
    expect(await readFile(join(f.dir, 'folder', 'inner.md'), 'utf8')).toBe(SECOND);
  });
});

// OBTS-SYNC-OWN-001 (d): a Git tree holds no empty folder, so another device's
// folder change between B and T is not a blob change and (a) cannot see it.
// While the device has a pending change to such a folder of the cohort, the
// proposal keeps B, and the outcome is the one the directory rules give
// without the decision.
describe('own-lineage base claim and another device\'s explicit folder change', () => {
  async function twoDevices() {
    const root = await mkdtemp(join(tmpdir(), 'obts-own-lineage-folder-'));
    roots.push(root);
    const server = await createObtsServer({ dataDir: join(root, 'server'), sessionSecret: 'own-lineage-folder-secret' }, { readiness: { autoStart: false } });
    servers.push(server);
    const url = await server.app.listen({ port: 0, host: '127.0.0.1' });
    const setup = await server.app.inject({ method: 'POST', url: '/api/v1/setup', payload: { username: 'owner', password: 'own-lineage-folder-password' } });
    const headers = { cookie: setup.headers['set-cookie'], 'x-obts-csrf': setup.json().csrf_token };
    const vaultId = (await server.app.inject({ method: 'POST', url: '/api/v1/vaults', headers, payload: { display_name: 'Own lineage folders' } })).json().vault_id as string;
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
    const settle = async (plugin: ObtsPluginClient) => {
      let status = '';
      for (let cycle = 0; cycle < 6 && !['Synced', 'Conflict resolution needed'].includes(status); cycle += 1) status = (await plugin.syncOnce()).status;
      return status;
    };
    const otherDir = join(root, 'other');
    const other = await pair(otherDir, 'folder-other');
    await writeFile(join(otherDir, 'note.md'), BASE);
    await other.syncOnce({ confirmInitialImport: true });
    expect(await settle(other)).toBe('Synced');
    const dir = join(root, 'device');
    const plugin = await pair(dir, 'folder-device');
    expect(await settle(plugin)).toBe('Synced');
    const serverDirectories = async () =>
      [...((await server.store.snapshot()).directory_state_by_vault[vaultId]?.explicit_dirs ?? [])].sort();
    const canonical = async (path: string) => {
      const main = (await server.git.getRef(vaultId, 'refs/heads/main'))!;
      return (await server.git.readBlobAtPath(vaultId, main, path)).toString();
    };
    return { server, other, otherDir, plugin, dir, core: plugin.client as any, settle, serverDirectories, canonical };
  }

  // kind "delete": the folder is canonical, the other device deletes it and the
  // device adds a folder inside it. kind "create": the other device creates a
  // folder the device also created locally, still pending.
  async function scenario(kind: 'delete' | 'create', decide: boolean) {
    const f = await twoDevices();
    if (kind === 'delete') {
      await mkdir(join(f.otherDir, 'E'));
      expect(await f.settle(f.other)).toBe('Synced');
      expect(await f.settle(f.plugin)).toBe('Synced');
      expect(await f.serverDirectories()).toContain('E');
    }
    const b = (await f.plugin.readState()).local_main!;
    // The device's own upload U, a fast-forward.
    await writeFile(join(f.dir, 'note.md'), BASE.replace('last', 'own first edit'));
    expect(await f.settle(f.plugin)).toBe('Synced');
    const u = (await f.plugin.readState()).local_main!;
    // The other device's folder change lands between B and T.
    if (kind === 'delete') await rm(join(f.otherDir, 'E'), { recursive: true });
    else await mkdir(join(f.otherDir, 'E'));
    expect(await f.settle(f.other)).toBe('Synced');
    expect((await f.serverDirectories()).includes('E')).toBe(kind === 'create');
    await f.core.pullAndApply(true);
    const t = (await f.plugin.readState()).local_main!;
    expect(t).not.toBe(u);
    expect((await f.plugin.readQueue()).pending_commit).toBeFalsy();
    // The device's own pending change to that folder.
    await mkdir(join(f.dir, 'E', 'Inner'), { recursive: true });
    await f.core.reconcileDirectoryState();
    expect((await f.core.readDirectoryState()).pending_intents.some((i: any) => i.path.startsWith('E'))).toBe(true);
    // Bookkeeping held at B on the folder and the note, then the next edit.
    await f.core.mutateStaleProvenance(async (saved: any) => {
      saved.obligations.E = { base: b, generation: 0, signature: 'uncaptured' };
      saved.obligations['note.md'] = { base: b, generation: 0, signature: 'uncaptured' };
      for (const h of saved.horizons) h.expiry = Date.now() - 1;
    });
    await writeFile(join(f.dir, 'note.md'), BASE.replace('last', 'own first edit, typed on'));
    await f.plugin.recordLocalChangeHint(['note.md']);
    if (!decide) f.core.ownLineageClaim = async () => null;
    await f.core.queueStaleCohort(t, (await f.plugin.readState()).server_device_ref);
    const q = await f.plugin.readQueue();
    const commit = q.pending_commit ? (await git.readCommit({ fs: f.core.fs, dir: f.core.vaultDir, gitdir: f.core.gitdir, oid: q.pending_commit })).commit : null;
    const saved = await f.core.readStaleProvenance();
    // Commit ids differ between fixtures: name each commit of local_main's
    // first-parent history by its depth.
    const names = new Map<string, string>();
    for (let commit: string | undefined = t, depth = 0; commit; depth += 1) {
      names.set(commit, `C${depth}`);
      commit = (await git.readCommit({ fs: f.core.fs, dir: f.core.vaultDir, gitdir: f.core.gitdir, oid: commit })).commit.parent[0];
    }
    const ids = (text: string) => [...names].reduce((out, [commit, name]) => out.replaceAll(commit, name), text);
    const queued = ids(JSON.stringify({
      tree: commit?.tree ?? null, message: commit?.message ?? null,
      queue: { base: q.pending_proposal_base, pairs: q.pending_rename_pairs, changed: q.changed_paths, status: q.status },
      intent: saved.intent && { ...saved.intent, capture_id: null, commit: null, parent: null },
      // A folder obligation's signature hashes its pending directory intents'
      // ids, which carry a time and a random suffix.
      obligations: Object.fromEntries(Object.entries(saved.obligations).map(([p, o]: [string, any]) =>
        [p, { ...o, signature: p === 'E' || p.startsWith('E/') ? 'folder' : o.signature }]))
    }));
    const status = await f.settle(f.plugin);
    const outcome = {
      status,
      directories: await f.serverDirectories(),
      note: await f.canonical('note.md'),
      local: (await f.core.readDirectoryState()).pending_intents.map((i: any) => [i.op, i.path]).sort()
    };
    return { f, b, t, q, saved, queued, outcome };
  }

  it.each(['delete', 'create'] as const)('keeps the base, and the directory outcome, when another device\'s folder %s lies between B and T', async (kind) => {
    const withDecision = await scenario(kind, true);
    // The cohort keeps its recorded base: the folder's obligation base, no
    // newer than B (an earlier apply's horizon on the folder may lower it).
    const base = withDecision.q.pending_proposal_base;
    expect(base).not.toBe(withDecision.t);
    expect(base).toBe(withDecision.saved.obligations.E.base);
    expect(await withDecision.f.core.isAncestor(base, withDecision.b)).toBe(true);
    const without = await scenario(kind, false);
    expect(withDecision.queued).toBe(without.queued);
    // The folder ends as the directory rules make it without the decision.
    // The note may differ: once the folder's cohort is queued, a later cohort
    // holding only the note can claim on its own evidence.
    expect({ directories: withDecision.outcome.directories, local: withDecision.outcome.local })
      .toEqual({ directories: without.outcome.directories, local: without.outcome.local });
    expect(['Synced', 'Conflict resolution needed']).toContain(withDecision.outcome.status);
    if (withDecision.outcome.status === 'Synced') expect(withDecision.outcome.note).toBe(BASE.replace('last', 'own first edit, typed on'));
  });
});

// A pending rename, obligation or horizon makes the capture stage read the
// whole vault before an ordinary commit is tried. A file the user saves during
// that read ends the attempt like it does in an ordinary capture: a retry, not
// an error the user sees.
describe('a file that changes while a sync reads the vault for a pending rename', () => {
  const TYPED = BASE.replace('last', 'last and typed while the sync was reading');

  /** Saves `text` into `path` right after the sync has read it, once. */
  function saveDuringRead(core: any, path: string, text: string) {
    const readBinary = core.adapter.readBinary.bind(core.adapter);
    let fired = false;
    core.adapter.readBinary = async (filePath: string) => {
      const bytes = await readBinary(filePath);
      if (!fired && filePath === path) {
        fired = true;
        await core.adapter.write(path, text);
      }
      return bytes;
    };
    return () => fired;
  }

  it('ends the attempt as a retry, and the next syncs carry the rename with the typed text', async () => {
    const f = await fixture();
    await f.core.adapter.rename('note.md', 'renamed.md');
    await f.core.recordLocalRenameHint('note.md', 'renamed.md');
    const fired = saveDuringRead(f.core, 'renamed.md', TYPED);
    f.core.plugin.syncQueued = false;
    const error = await f.plugin.syncOnce().then(() => null, (reason: any) => reason);
    expect(fired()).toBe(true);
    expect(error).toMatchObject({ code: 'local_snapshot_changed' });
    expect(f.core.plugin.syncQueued).toBe(true);
    // What the plugin records and shows for that code.
    await f.core.markBlocked(error.code);
    expect((await f.plugin.readState()).status_label).toBe('Checking');
    f.core.plugin.syncQueued = false;
    await f.core.recordLocalChangeHint(['renamed.md']);
    // The first sync after a rename settles it and reports Checking, with or
    // without the race; the next one is Synced.
    expect((await f.plugin.syncOnce()).status).toBe('Checking');
    expect((await f.plugin.readState()).last_error_code).toBeNull();
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
    expect(await f.canonical('renamed.md')).toBe(TYPED);
    await expect(f.canonical('note.md')).rejects.toThrow();
    expect(await readFile(join(f.dir, 'renamed.md'), 'utf8')).toBe(TYPED);
  });

  it('ends a background poll as the same retry', async () => {
    const f = await fixture();
    const raced = await f.core.captureLocalFileSnapshot(['missing.md']).then(() => null, (reason: any) => reason);
    expect(raced).toBeInstanceOf(Error);
    expect(raced.code).toBeUndefined();
    f.core.performPollRemoteEventsAndApply = async () => { throw raced; };
    f.core.plugin.syncQueued = false;
    await expect(f.core.pollRemoteEventsAndApply()).rejects.toMatchObject({ code: 'local_snapshot_changed' });
    expect(f.core.plugin.syncQueued).toBe(true);
  });
});

// OBTS-SYNC-FORMAT-001: Obsidian writes an open canvas again in its own format
// after every apply. The server's merge must keep those bytes, or the device
// uploads the same content for as long as the canvas stays open and its base
// never moves past the first version.
describe('a canvas the device reformats after every apply', () => {
  const path = 'board.canvas';
  const value = (text: string) => ({ nodes: [{ id: 'n1', type: 'text', x: 0, y: 0, width: 240, height: 120, text }], edges: [] });
  const bridgeFormat = (text: string) => `${JSON.stringify(value(text))}\n`;
  const obsidianFormat = (text: string) => JSON.stringify(value(text), null, '\t');

  it('settles after one upload, and a later remote edit does not conflict', async () => {
    const f = await fixture();
    const disk = async () => await readFile(join(f.dir, path), 'utf8');
    const save = async (text: string) => {
      await f.core.adapter.write(path, text);
      await f.plugin.recordLocalChangeHint([path]);
    };
    /** Syncs like the app with the canvas open until nothing is left to do; returns the number of uploads. */
    const settle = async () => {
      const uploads = vi.spyOn(f.core, 'uploadQueuedCommit');
      let status = '';
      await f.core.pullAndApply(true);
      for (let round = 0; round < 8; round += 1) {
        const text = await disk();
        const saved = JSON.stringify(JSON.parse(text), null, '\t');
        if (saved === text && status === 'Synced') break;
        if (saved !== text) await save(saved);
        status = (await f.plugin.syncOnce()).status;
      }
      const count = uploads.mock.calls.length;
      uploads.mockRestore();
      return { status, uploads: count };
    };
    await save(obsidianFormat('v1'));
    expect((await f.plugin.syncOnce()).status).toBe('Synced');
    expect(await f.canonical(path)).toBe(obsidianFormat('v1'));

    await f.remote(REMOTE, { [path]: bridgeFormat('v2') });
    expect(await settle()).toEqual({ status: 'Synced', uploads: 1 });
    expect(await f.canonical(path)).toBe(obsidianFormat('v2'));

    await f.remote(REMOTE, { [path]: bridgeFormat('v3') });
    // The device saves the old content once more, in another format, before it has v3.
    await save(bridgeFormat('v2'));
    await f.plugin.syncOnce();
    expect((await settle()).status).toBe('Synced');
    expect(await f.canonical(path)).toBe(obsidianFormat('v3'));
    expect(await disk()).toBe(obsidianFormat('v3'));
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
  });
});
