import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ObtsPluginClient } from '../src/client/core.js';
import { NodeDataAdapter } from '../src/client/nodeDataAdapter.js';
import { createObtsServer, type ObtsServer } from '../src/server/app.js';

// The vault's folders below hold only Markdown notes, and the server-side commit
// below is exactly a `git diff --name-status -M` list of R100 entries.
const SOURCE_FOLDER = 'drafts';
const DESTINATION_FOLDER = 'filed';

const roots: string[] = [];
const servers: ObtsServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.app.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

function noteBytes(index: number): string {
  return `---\ntitle: note ${index}\n---\n\nbody of note ${index}\n`;
}

/** Replace one adapter method for the duration of a test, as a device adapter would behave. */
function withAdapterMethod(
  name: 'rmdir' | 'mkdir' | 'stat',
  body: (adapter: NodeDataAdapter, native: any, adapterPath: string, ...rest: any[]) => Promise<unknown>
): () => void {
  const native = (NodeDataAdapter.prototype as any)[name];
  (NodeDataAdapter.prototype as any)[name] = async function (this: NodeDataAdapter, adapterPath: string, ...rest: any[]) {
    return await body(this, native, adapterPath, ...rest);
  };
  return () => { (NodeDataAdapter.prototype as any)[name] = native; };
}

async function journalOf(dir: string): Promise<any | null> {
  return JSON.parse(await readFile(join(dir, '.obts', 'apply-journal.json'), 'utf8').catch(() => 'null'));
}

async function fixture(noteCount: number) {
  const root = await mkdtemp(join(tmpdir(), 'obts-folder-rename-'));
  roots.push(root);
  const server = await createObtsServer({ dataDir: join(root, 'server'), sessionSecret: 'folder-rename-fixture-secret' });
  servers.push(server);
  const url = await server.app.listen({ port: 0, host: '127.0.0.1' });
  const setup = await server.app.inject({ method: 'POST', url: '/api/v1/setup', payload: { username: 'owner', password: 'folder-rename-test-password' } });
  const headers = { cookie: setup.headers['set-cookie'], 'x-obts-csrf': setup.json().csrf_token };
  const vault = await server.app.inject({ method: 'POST', url: '/api/v1/vaults', headers, payload: { display_name: 'Folder rename fixture' } });
  const vaultId = vault.json().vault_id as string;
  const dir = join(root, 'device');
  await mkdir(dir);
  const plugin = new ObtsPluginClient(dir, { serverUrl: url, deviceName: 'rename-device' });
  const connection = await plugin.startOnboarding('fixture');
  expect((await server.app.inject({ method: 'POST', url: `/api/v1/connections/${connection.connection_id}/approve`, headers,
    payload: { selection: 'existing_vault', vault_id: vaultId } })).statusCode).toBe(200);
  const analysis = await plugin.analyzeOnboarding(connection.connection_id, connection.connection_secret);
  await plugin.finishOnboarding({ connectionId: connection.connection_id, secret: connection.connection_secret, analysis, mode: 'use_server' });
  const core = plugin.client as any;

  await mkdir(join(dir, SOURCE_FOLDER), { recursive: true });
  for (let index = 0; index < noteCount; index += 1) {
    await writeFile(join(dir, SOURCE_FOLDER, `note-${index}.md`), noteBytes(index));
  }
  await writeFile(join(dir, 'loose-note.md'), 'a note outside the folder\n');
  expect((await plugin.syncOnce()).status).toBe('Synced');

  /** A pure folder rename: every note is R100 into a folder the vault did not have. */
  async function renameFolderOnServer(): Promise<string> {
    const parent = (await server.git.getRef(vaultId, 'refs/heads/main'))!;
    const writes = new Map<string, Buffer>();
    const deletes: string[] = [];
    for (let index = 0; index < noteCount; index += 1) {
      deletes.push(`${SOURCE_FOLDER}/note-${index}.md`);
      writes.set(`${DESTINATION_FOLDER}/note-${index}.md`, Buffer.from(noteBytes(index)));
    }
    const tree = await server.git.createTreeFromCommitWithChanges({ vaultId, sourceCommit: parent, writes, deletes });
    const commit = await server.git.createMainCommitFromTree({ vaultId, tree, parentMain: parent, subject: 'rename folder', body: '', actor: 'fixture' });
    await server.git.updateRef(vaultId, 'refs/heads/main', commit, parent);
    await server.store.mutate((db) => { db.vaults.find((candidate) => candidate.vault_id === vaultId)!.current_main = commit; });
    return commit;
  }

  async function restart() {
    const next = new ObtsPluginClient(dir, { serverUrl: url, deviceName: 'rename-device' });
    await next.initialize();
    return next;
  }

  return { root, server, url, vaultId, dir, plugin, core, renameFolderOnServer, restart };
}

describe('applying a pure server-side folder rename', () => {
  it('renames a vault folder of hundreds of notes without leaving the source folder behind', async () => {
    const f = await fixture(237);
    const target = await f.renameFolderOnServer();

    expect(await f.core.pullAndApply(true)).toBe(true);

    const state = await f.plugin.readState();
    expect(state.local_main).toBe(target);
    expect(state.last_error_code).toBeNull();
    expect(await journalOf(f.dir)).toBeNull();
    expect(await readFile(join(f.dir, DESTINATION_FOLDER, 'note-0.md'), 'utf8')).toBe(noteBytes(0));
    expect(await readFile(join(f.dir, DESTINATION_FOLDER, 'note-236.md'), 'utf8')).toBe(noteBytes(236));
    expect(await readFile(join(f.dir, 'loose-note.md'), 'utf8')).toBe('a note outside the folder\n');
    expect((await readdir(f.dir)).sort()).not.toContain(SOURCE_FOLDER);
    expect((await f.plugin.readQueue()).status).toBe('idle');
  }, 300_000);

  it('finishes the rename when the device cannot remove the emptied source folder', async () => {
    const restoreRmdir = withAdapterMethod('rmdir', async (adapter, native, adapterPath: string, recursive = false) => {
      // A vault adapter that refuses the non-recursive directory removal the
      // apply performs after emptying the renamed folder. Any device-side
      // refusal (unsupported adapter call, identity it cannot re-verify, a
      // filesystem that keeps the directory) reaches this same step.
      if (!recursive && adapterPath === SOURCE_FOLDER) throw Object.assign(new Error('simulated adapter refusal'), { code: 'EIO' });
      return await native.call(adapter, adapterPath, recursive);
    });
    try {
      const f = await fixture(40);
      const target = await f.renameFolderOnServer();

      expect(await f.core.pullAndApply(true)).toBe(true);

      const state = await f.plugin.readState();
      expect(state.local_main).toBe(target);
      expect(state.last_error_code).toBeNull();
      expect(state.apply_validation_reason ?? null).toBeNull();
      expect(await journalOf(f.dir)).toBeNull();
      // The target content is complete, so the rename is applied on the device.
      expect(await readFile(join(f.dir, DESTINATION_FOLDER, 'note-7.md'), 'utf8')).toBe(noteBytes(7));
      expect(await readFile(join(f.dir, 'loose-note.md'), 'utf8')).toBe('a note outside the folder\n');
      // OBTS-SAF-006: the deletion is blocked and the directory the server
      // removed stays visible as this device's own local work, instead of
      // failing the apply and latching the journal on every later start.
      const queue = await f.plugin.readQueue();
      expect(queue.status).toBe('queued_local');
      expect(typeof queue.pending_commit).toBe('string');
      expect((await f.core.readDirectoryState()).pending_intents.map((intent: any) => [intent.op, intent.path]))
        .toEqual([['create', SOURCE_FOLDER]]);

      // The next start sees a settled device, not an interrupted apply.
      const restarted = await f.restart();
      const restartedState = await restarted.readState();
      expect(restartedState.local_main).toBe(target);
      expect(restartedState.last_error_code).toBeNull();
      expect(await journalOf(f.dir)).toBeNull();
    } finally {
      restoreRmdir();
    }
  }, 300_000);

  it('records the blocked directory-removal category instead of unknown', async () => {
    const f = await fixture(3);
    const attempts: any[] = [];
    f.core.setSyncTimingSink((attempt: any) => { if (attempt) attempts.push(attempt); });
    const record = async (code: string) => {
      attempts.length = 0;
      f.core.beginSyncTimingAttempt('interval');
      f.core.noteSyncTimingError(code);
      f.core.endSyncTimingAttempt(false);
      for (let wait = 0; wait < 50 && attempts.length === 0; wait += 1) {
        await new Promise((resolve) => { setTimeout(resolve, 10); });
      }
      return attempts.at(-1);
    };
    // The apply's local directory failures are part of the closed vocabulary the
    // server accepts, so the diagnostic carries the real category and the
    // recorded reason is not degraded to the generic fallback.
    for (const code of ['directory_delete_failed', 'directory_identity_unavailable',
      'directory_inspection_failed', 'directory_materialization_failed']) {
      expect(await record(code)).toMatchObject({ outcome: 'failed', error_code: code });
    }
    expect(await record('future_code_not_in_the_server_vocabulary')).toMatchObject({ outcome: 'failed', error_code: 'unknown' });
  }, 180_000);
});
