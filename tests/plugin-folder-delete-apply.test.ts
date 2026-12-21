import { mkdir, mkdtemp, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ObtsPluginClient } from '../src/client/core.js';
import { createObtsServer, type ObtsServer } from '../src/server/app.js';

type Core = Record<string, any>;

const roots: string[] = [];
const servers: ObtsServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => await server.app.close()));
  await Promise.all(roots.splice(0).map(async (root) => await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

async function settle(plugin: ObtsPluginClient, maxCycles = 6): Promise<string> {
  let status = '';
  for (let cycle = 0; cycle < maxCycles && status !== 'Synced'; cycle += 1) status = (await plugin.syncOnce({ fullAudit: true })).status;
  return status;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** The user removes the empty folder `folder` once, as the apply starts writing the target. */
function deleteFolderWhenApplyWrites(core: Core, dir: string, folder: string) {
  const write = core.writeTargetFilesFromJournal.bind(core);
  const deletions: string[] = [];
  core.writeTargetFilesFromJournal = async (...args: any[]) => {
    if (deletions.length === 0 && await isDirectory(join(dir, folder))) {
      await rmdir(join(dir, folder));
      deletions.push(folder);
    }
    return write(...args);
  };
  return { deletions, restore: () => { core.writeTargetFilesFromJournal = write; } };
}

/**
 * Two paired devices on one vault. The device under test owns the empty
 * folder `F`, which canonical main lists as an explicit directory; the other
 * device writes only `o/o.md` unless a case says otherwise.
 */
async function folderFixture() {
  const root = await mkdtemp(join(tmpdir(), 'obts-folder-delete-'));
  roots.push(root);
  const server = await createObtsServer({ dataDir: join(root, 'data'), sessionSecret: 'folder-delete-apply-secret' }, { readiness: { autoStart: false } });
  servers.push(server);
  const url = await server.app.listen({ port: 0, host: '127.0.0.1' });
  const setup = await server.app.inject({ method: 'POST', url: '/api/v1/setup', payload: { username: 'owner', password: 'folder-delete-password' } });
  const headers = { cookie: setup.headers['set-cookie'], 'x-obts-csrf': setup.json().csrf_token };
  const vaultId = (await server.app.inject({ method: 'POST', url: '/api/v1/vaults', headers, payload: { display_name: 'Folder delete' } })).json().vault_id as string;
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
  const otherDir = join(root, 'other');
  const other = await pair(otherDir, 'folder-other');
  await mkdir(join(otherDir, 'o'), { recursive: true });
  await writeFile(join(otherDir, 'o', 'o.md'), 'other 0\n');
  await other.syncOnce({ confirmInitialImport: true });
  expect(await settle(other)).toBe('Synced');
  const dir = join(root, 'device');
  const plugin = await pair(dir, 'folder-device');
  expect(await settle(plugin)).toBe('Synced');
  const core = (plugin as unknown as { client: Core }).client;
  await writeFile(join(dir, 'n.md'), 'note 0\n');
  await mkdir(join(dir, 'F'));
  expect(await settle(plugin)).toBe('Synced');

  const serverDirectories = async () => {
    const snapshot = await server.store.snapshot();
    return [...(snapshot.directory_state_by_vault[vaultId]?.explicit_dirs ?? [])].sort();
  };
  const canonical = async (path: string) => {
    const main = (await server.git.getRef(vaultId, 'refs/heads/main'))!;
    try {
      return (await server.git.readBlobAtPath(vaultId, main, path)).toString('utf8');
    } catch {
      return null;
    }
  };
  let otherEdits = 0;
  const otherWrites = async () => {
    otherEdits += 1;
    await writeFile(join(otherDir, 'o', 'o.md'), `other ${otherEdits}\n`);
    expect(await settle(other)).toBe('Synced');
  };
  expect(await serverDirectories()).toContain('F');
  return { server, url, vaultId, plugin, core, dir, other, otherDir, serverDirectories, canonical, otherWrites };
}

describe('an apply never undoes a local folder deletion (OBTS-SYNC-DIR-002)', () => {
  it('keeps a folder deleted during the upload deleted when the apply of the accepted commit still lists it', async () => {
    const f = await folderFixture();
    await writeFile(join(f.dir, 'n.md'), 'note 1\n');
    await f.plugin.recordLocalChangeHint(['n.md']);
    // The user deletes the folder after the upload: the deletion is not
    // captured yet when the same sync applies the accepted commit.
    const upload = f.core.uploadQueuedCommit.bind(f.core);
    f.core.uploadQueuedCommit = async (...args: any[]) => {
      const result = await upload(...args);
      if (await isDirectory(join(f.dir, 'F'))) await rmdir(join(f.dir, 'F'));
      return result;
    };
    // The apply's target lists `F` and nothing has recorded the deletion yet.
    const applies: Array<{ explicit: string[]; pending: string[] }> = [];
    const apply = f.core.applyTargetMain.bind(f.core);
    f.core.applyTargetMain = async (...args: any[]) => {
      applies.push({ explicit: args[6], pending: (await f.core.readDirectoryState()).pending_intents.map((intent: any) => `${intent.op} ${intent.path}`) });
      return apply(...args);
    };
    await f.plugin.syncOnce({ hintedCapture: true });
    f.core.uploadQueuedCommit = upload;
    f.core.applyTargetMain = apply;
    expect(applies.some((call) => call.explicit.includes('F') && call.pending.length === 0)).toBe(true);
    expect(await isDirectory(join(f.dir, 'F'))).toBe(false);
    expect((await f.core.readDirectoryState()).pending_intents.map((intent: any) => [intent.op, intent.path])).toContainEqual(['delete', 'F']);
    expect(await settle(f.plugin)).toBe('Synced');
    expect(await isDirectory(join(f.dir, 'F'))).toBe(false);
    expect(await f.serverDirectories()).not.toContain('F');
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
  });

  it('keeps a folder whose deletion is a pending intent deleted when an apply of another device\'s change still lists it', async () => {
    const f = await folderFixture();
    await rmdir(join(f.dir, 'F'));
    await f.core.reconcileDirectoryState();
    expect((await f.core.readDirectoryState()).pending_intents.map((intent: any) => [intent.op, intent.path])).toEqual([['delete', 'F']]);
    await f.otherWrites();
    const explicit: string[][] = [];
    const apply = f.core.applyTargetMain.bind(f.core);
    f.core.applyTargetMain = async (...args: any[]) => { explicit.push(args[6]); return apply(...args); };
    await f.core.pullAndApply(true);
    f.core.applyTargetMain = apply;
    expect(explicit.some((directories) => directories.includes('F'))).toBe(true);
    expect(await readFile(join(f.dir, 'o', 'o.md'), 'utf8')).toBe('other 1\n');
    expect(await isDirectory(join(f.dir, 'F'))).toBe(false);
    expect(await settle(f.plugin)).toBe('Synced');
    expect(await isDirectory(join(f.dir, 'F'))).toBe(false);
    expect(await f.serverDirectories()).not.toContain('F');
  });

  // Controls (rule 2): the device's directory state is the evidence, never the
  // target alone, so another device's folder changes still reach this device.
  it('still removes a folder another device deleted when the user did not touch it', async () => {
    const f = await folderFixture();
    await mkdir(join(f.otherDir, 'G'));
    expect(await settle(f.other)).toBe('Synced');
    expect(await settle(f.plugin)).toBe('Synced');
    expect(await isDirectory(join(f.dir, 'G'))).toBe(true);
    await rmdir(join(f.otherDir, 'G'));
    expect(await settle(f.other)).toBe('Synced');
    expect(await f.serverDirectories()).not.toContain('G');
    expect(await settle(f.plugin)).toBe('Synced');
    expect(await isDirectory(join(f.dir, 'G'))).toBe(false);
    expect(await isDirectory(join(f.dir, 'F'))).toBe(true);
  });

  it('still creates a folder another device created', async () => {
    const f = await folderFixture();
    await mkdir(join(f.otherDir, 'H'));
    expect(await settle(f.other)).toBe('Synced');
    expect(await f.serverDirectories()).toContain('H');
    expect(await settle(f.plugin)).toBe('Synced');
    expect(await isDirectory(join(f.dir, 'H'))).toBe(true);
    expect(await isDirectory(join(f.dir, 'F'))).toBe(true);
  });

  it('never removes another device\'s note inside a folder the user deleted', async () => {
    const f = await folderFixture();
    expect(await settle(f.other)).toBe('Synced');
    expect(await isDirectory(join(f.otherDir, 'F'))).toBe(true);
    await rmdir(join(f.dir, 'F'));
    await writeFile(join(f.otherDir, 'F', 'inside.md'), 'inside\n');
    expect(await settle(f.other)).toBe('Synced');
    await f.core.pollRemoteEventsAndApply({ deltaApply: true });
    expect(await readFile(join(f.dir, 'F', 'inside.md'), 'utf8')).toBe('inside\n');
    await settle(f.plugin);
    expect(await readFile(join(f.dir, 'F', 'inside.md'), 'utf8')).toBe('inside\n');
    expect(await f.canonical('F/inside.md')).toBe('inside\n');
  });
});

describe('a folder the user deletes while the apply writes stays deleted (OBTS-SYNC-DIR-002)', () => {
  // Seed 268 of the seeded single-writer test: the folder is present when the
  // apply plans and removed before the apply reaches its directory step.
  it('keeps a new folder deleted when the user removes it while the apply of its own accepted creation writes', async () => {
    const f = await folderFixture();
    await mkdir(join(f.dir, 'G'));
    await f.plugin.recordLocalChangeHint(['G']);
    const explicit: string[][] = [];
    const apply = f.core.applyTargetMain.bind(f.core);
    f.core.applyTargetMain = async (...args: any[]) => { explicit.push(args[6]); return apply(...args); };
    const hook = deleteFolderWhenApplyWrites(f.core, f.dir, 'G');
    await f.plugin.syncOnce({ hintedCapture: true });
    hook.restore();
    f.core.applyTargetMain = apply;
    expect(hook.deletions).toEqual(['G']);
    expect(explicit.some((directories) => directories.includes('G'))).toBe(true);
    expect(await isDirectory(join(f.dir, 'G'))).toBe(false);
    expect((await f.core.readDirectoryState()).pending_intents.map((intent: any) => [intent.op, intent.path])).toContainEqual(['delete', 'G']);
    expect(await settle(f.plugin)).toBe('Synced');
    expect(await isDirectory(join(f.dir, 'G'))).toBe(false);
    expect(await f.serverDirectories()).not.toContain('G');
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
  });

  // Controls (rule 2): the same apply still brings another device's folder
  // changes and notes.
  it('keeps the folder deleted and still creates and removes the folders another device changed in the same apply', async () => {
    const f = await folderFixture();
    await mkdir(join(f.otherDir, 'G'));
    expect(await settle(f.other)).toBe('Synced');
    expect(await settle(f.plugin)).toBe('Synced');
    expect(await isDirectory(join(f.dir, 'G'))).toBe(true);
    await mkdir(join(f.otherDir, 'H'));
    await rmdir(join(f.otherDir, 'G'));
    await f.otherWrites();
    expect(await f.serverDirectories()).toEqual(expect.arrayContaining(['F', 'H']));
    expect(await f.serverDirectories()).not.toContain('G');
    const hook = deleteFolderWhenApplyWrites(f.core, f.dir, 'F');
    await f.core.pullAndApply(true);
    hook.restore();
    expect(hook.deletions).toEqual(['F']);
    expect(await readFile(join(f.dir, 'o', 'o.md'), 'utf8')).toBe('other 1\n');
    expect(await isDirectory(join(f.dir, 'H'))).toBe(true);
    expect(await isDirectory(join(f.dir, 'G'))).toBe(false);
    expect(await isDirectory(join(f.dir, 'F'))).toBe(false);
    expect(await settle(f.plugin)).toBe('Synced');
    expect(await isDirectory(join(f.dir, 'F'))).toBe(false);
    expect(await isDirectory(join(f.dir, 'H'))).toBe(true);
    expect(await f.serverDirectories()).not.toContain('F');
    expect(await f.serverDirectories()).toContain('H');
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
  });

  it('writes another device\'s note with its parent folder when the user removes that folder while the apply writes', async () => {
    const f = await folderFixture();
    expect(await settle(f.other)).toBe('Synced');
    await writeFile(join(f.otherDir, 'F', 'inside.md'), 'inside\n');
    expect(await settle(f.other)).toBe('Synced');
    const hook = deleteFolderWhenApplyWrites(f.core, f.dir, 'F');
    await f.core.pullAndApply(true);
    hook.restore();
    expect(hook.deletions).toEqual(['F']);
    expect(await readFile(join(f.dir, 'F', 'inside.md'), 'utf8')).toBe('inside\n');
    await settle(f.plugin);
    expect(await readFile(join(f.dir, 'F', 'inside.md'), 'utf8')).toBe('inside\n');
    expect(await f.canonical('F/inside.md')).toBe('inside\n');
  });

  it('makes the same choice when the apply restarts from its journal after a crash before its directory step', async () => {
    const f = await folderFixture();
    await f.otherWrites();
    const hook = deleteFolderWhenApplyWrites(f.core, f.dir, 'F');
    const applyDirectories = f.core.applyDirectoryChanges.bind(f.core);
    f.core.applyDirectoryChanges = async () => { throw new Error('simulated crash before the directory step'); };
    await expect(f.core.pullAndApply(true)).rejects.toThrow('simulated crash before the directory step');
    hook.restore();
    f.core.applyDirectoryChanges = applyDirectories;
    expect(hook.deletions).toEqual(['F']);
    expect(JSON.parse(await readFile(join(f.dir, '.obts', 'apply-journal.json'), 'utf8'))).toMatchObject({
      phase: 'writing_files',
      preserve_local_changes: true,
      pre_apply_directories: expect.arrayContaining(['F']),
      explicit_directories: expect.arrayContaining(['F'])
    });
    const restarted = new ObtsPluginClient(f.dir, { serverUrl: f.url, deviceName: 'folder-device' });
    await restarted.initialize();
    expect(await isDirectory(join(f.dir, 'F'))).toBe(false);
    expect(await readFile(join(f.dir, 'o', 'o.md'), 'utf8')).toBe('other 1\n');
    expect(await settle(restarted)).toBe('Synced');
    expect(await isDirectory(join(f.dir, 'F'))).toBe(false);
    expect(await f.serverDirectories()).not.toContain('F');
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
  });

  it('makes the same choice when the apply restarts from its journal after a crash after its directory step', async () => {
    const f = await folderFixture();
    await f.otherWrites();
    const hook = deleteFolderWhenApplyWrites(f.core, f.dir, 'F');
    const verify = f.core.affectedApplyPathsNotMatchingTarget.bind(f.core);
    f.core.affectedApplyPathsNotMatchingTarget = async () => { throw new Error('simulated crash after the directory step'); };
    await expect(f.core.pullAndApply(true)).rejects.toThrow('simulated crash after the directory step');
    hook.restore();
    f.core.affectedApplyPathsNotMatchingTarget = verify;
    expect(hook.deletions).toEqual(['F']);
    expect(await isDirectory(join(f.dir, 'F'))).toBe(false);
    expect(JSON.parse(await readFile(join(f.dir, '.obts', 'apply-journal.json'), 'utf8'))).toMatchObject({
      last_completed_step: 'files_written',
      locally_deleted_directories: ['F']
    });
    const restarted = new ObtsPluginClient(f.dir, { serverUrl: f.url, deviceName: 'folder-device' });
    await restarted.initialize();
    expect(await isDirectory(join(f.dir, 'F'))).toBe(false);
    expect(await readFile(join(f.dir, 'o', 'o.md'), 'utf8')).toBe('other 1\n');
    expect(await settle(restarted)).toBe('Synced');
    expect(await isDirectory(join(f.dir, 'F'))).toBe(false);
    expect(await f.serverDirectories()).not.toContain('F');
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
  });
});

describe('a pending folder creation never outlives the folder it describes (OBTS-SYNC-DIR-002)', () => {
  const pendingIntents = async (core: Core) =>
    (await core.readDirectoryState()).pending_intents.map((intent: any) => [intent.op, intent.path]);

  /** The user renames `n.md` and makes the empty folder `G`; the rename pair proposal leaves `G`'s creation pending. */
  async function renameAndMakeFolder(f: Awaited<ReturnType<typeof folderFixture>>) {
    await rename(join(f.dir, 'n.md'), join(f.dir, 'm.md'));
    await f.plugin.recordLocalRenameHint('n.md', 'm.md');
    await mkdir(join(f.dir, 'G'));
    await f.plugin.recordLocalChangeHint(['G']);
    const applies: Array<{ explicit: string[]; pending: string[] }> = [];
    const apply = f.core.applyTargetMain.bind(f.core);
    f.core.applyTargetMain = async (...args: any[]) => {
      applies.push({ explicit: args[6], pending: (await f.core.readDirectoryState()).pending_intents.map((intent: any) => `${intent.op} ${intent.path}`) });
      return apply(...args);
    };
    return { applies, restore: () => { f.core.applyTargetMain = apply; } };
  }

  // Seed 600 of the seeded single-writer test: the rename pair proposal has an
  // explicit base and leaves the folder's create intent pending, the target of
  // its accepted commit does not list the folder, and the user removes the
  // folder while that apply writes.
  it('records the deletion of a new folder the user removes while the apply of an own rename writes, so its creation never reaches the server', async () => {
    const f = await folderFixture();
    const watched = await renameAndMakeFolder(f);
    const hook = deleteFolderWhenApplyWrites(f.core, f.dir, 'G');
    await f.plugin.syncOnce({ hintedCapture: true });
    hook.restore();
    watched.restore();
    expect(hook.deletions).toEqual(['G']);
    expect(watched.applies.some((call) => !call.explicit.includes('G') && call.pending.includes('create G'))).toBe(true);
    expect(await isDirectory(join(f.dir, 'G'))).toBe(false);
    expect(await pendingIntents(f.core)).toContainEqual(['delete', 'G']);
    expect(await pendingIntents(f.core)).not.toContainEqual(['create', 'G']);
    expect(await settle(f.plugin)).toBe('Synced');
    expect(await isDirectory(join(f.dir, 'G'))).toBe(false);
    expect(await f.serverDirectories()).not.toContain('G');
    expect(await f.canonical('m.md')).toBe('note 0\n');
    expect(await f.canonical('n.md')).toBeNull();
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
  });

  // Controls (rule 2): a folder the user made and kept is still uploaded, and a
  // folder the apply itself removed under another device's deletion keeps its
  // pending creation for the server to decide.
  it('still uploads a new folder the user keeps when the rename pair proposal left its creation pending', async () => {
    const f = await folderFixture();
    const watched = await renameAndMakeFolder(f);
    await f.plugin.syncOnce({ hintedCapture: true });
    watched.restore();
    expect(watched.applies.some((call) => !call.explicit.includes('G') && call.pending.includes('create G'))).toBe(true);
    expect(await isDirectory(join(f.dir, 'G'))).toBe(true);
    expect(await settle(f.plugin)).toBe('Synced');
    expect(await isDirectory(join(f.dir, 'G'))).toBe(true);
    expect(await f.serverDirectories()).toContain('G');
    expect(await f.canonical('m.md')).toBe('note 0\n');
    expect((await f.server.store.snapshot()).conflicts).toEqual([]);
  });

  it('keeps the creation pending when the apply itself removes the new folder under another device\'s deletion of its parent', async () => {
    const f = await folderFixture();
    expect(await settle(f.other)).toBe('Synced');
    expect(await isDirectory(join(f.otherDir, 'F'))).toBe(true);
    await mkdir(join(f.dir, 'F', 'G'));
    await f.core.reconcileDirectoryState();
    expect(await pendingIntents(f.core)).toEqual([['create', 'F/G']]);
    await rmdir(join(f.otherDir, 'F'));
    expect(await settle(f.other)).toBe('Synced');
    expect(await f.serverDirectories()).not.toContain('F');
    await f.core.pullAndApply(true);
    expect(await isDirectory(join(f.dir, 'F', 'G'))).toBe(false);
    expect(await pendingIntents(f.core)).toEqual([['create', 'F/G']]);
  });
});
