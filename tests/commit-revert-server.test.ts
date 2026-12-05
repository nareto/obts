import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ObtsPluginClient } from '../src/client/core.js';
import { createObtsServer, type ObtsServer } from '../src/server/app.js';

const SECRET = 'synthetic-session-secret-for-commit-revert';

let root: string;
let server: ObtsServer;
let url: string;
let cookie = '';
let csrf = '';
let vaultId: string;
const servers: ObtsServer[] = [];

async function listen(instance: ObtsServer) {
  servers.push(instance);
  url = await instance.app.listen({ port: 0, host: '127.0.0.1' });
}

async function request(method: string, path: string, body?: unknown, options: { authenticated?: boolean; csrf?: boolean } = {}) {
  const authenticated = options.authenticated ?? true;
  const response = await fetch(`${url}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(authenticated ? { cookie } : {}),
      ...(authenticated && options.csrf !== false ? { 'x-obts-csrf': csrf } : {})
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const json: any = await response.json();
  if (!authenticated) {
    cookie = response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
    csrf = json.csrf_token;
  }
  return { status: response.status, json };
}

async function post(path: string, body: unknown) {
  const result = await request('POST', path, body);
  if (result.status < 200 || result.status >= 300) throw new Error(`${path}: ${result.status} ${JSON.stringify(result.json)}`);
  return result.json;
}

async function device(name: string, directory: string): Promise<ObtsPluginClient> {
  const deviceRoot = join(root, directory);
  const client = new ObtsPluginClient(deviceRoot, { serverUrl: url, deviceName: name });
  const connection = await client.startOnboarding(name);
  await post(`/api/v1/connections/${connection.connection_id}/approve`, { selection: 'existing_vault', vault_id: vaultId });
  const analysis = await client.analyzeOnboarding(connection.connection_id, connection.connection_secret);
  await client.finishOnboarding({
    connectionId: connection.connection_id,
    secret: connection.connection_secret,
    analysis,
    mode: 'use_server'
  });
  return client;
}

/** One batch commit: a modified note, an added note, and a rename whose two endpoints are one decision unit. */
async function seedVaultWithABatch(): Promise<{ client: ObtsPluginClient; deviceRoot: string }> {
  const deviceRoot = join(root, 'studio');
  const client = new ObtsPluginClient(deviceRoot, { serverUrl: url, deviceName: 'studio laptop' });
  const connection = await client.startOnboarding('Studio laptop');
  await post(`/api/v1/connections/${connection.connection_id}/approve`, { selection: 'existing_vault', vault_id: vaultId });
  const analysis = await client.analyzeOnboarding(connection.connection_id, connection.connection_secret);
  await client.finishOnboarding({
    connectionId: connection.connection_id,
    secret: connection.connection_secret,
    analysis,
    mode: 'use_server'
  });
  await mkdir(join(deviceRoot, 'Areas'), { recursive: true });
  await mkdir(join(deviceRoot, 'Notes'), { recursive: true });
  await writeFile(join(deviceRoot, 'Areas', 'Project.md'), 'project v1\n');
  await writeFile(join(deviceRoot, 'Notes', 'Reading.md'), 'reading list\n');
  await client.syncOnce();

  await writeFile(join(deviceRoot, 'Areas', 'Project.md'), 'project v2\n');
  await writeFile(join(deviceRoot, 'Notes', 'Inbox.md'), 'inbox\n');
  await rename(join(deviceRoot, 'Notes', 'Reading.md'), join(deviceRoot, 'Notes', 'Shelf.md'));
  await client.syncOnce();
  return { client, deviceRoot };
}

/** The paired device's advertised root-ignore capability; the vault settings save and revert admission both read it. */
async function setRootIgnoreCapability(capable: boolean) {
  await server.store.mutate((db) => {
    const device = db.devices.find((candidate) => candidate.vault_id === vaultId);
    if (device) device.path_capabilities = capable ? { root_ignore: true } : null;
  });
}

async function vaultSettings() {
  const result = await request('GET', `/api/v1/vaults/${vaultId}/sync-settings`);
  expect(result.status).toBe(200);
  return result.json as {
    current_main: string; root_ignore_oid: string | null; root_ignore: string | null;
    metadata_conflict_rules: Array<{ field: string; strategy: 'latest_timestamp' }>;
  };
}

/** Saves one root `.gitignore` value through the reviewed dashboard settings path. */
async function saveRootIgnore(rootIgnore: string | null) {
  const before = await vaultSettings();
  const preview = await request('POST', `/api/v1/vaults/${vaultId}/sync-settings/preview`, {
    expected_main: before.current_main,
    expected_root_ignore_oid: before.root_ignore_oid,
    root_ignore: rootIgnore,
    metadata_conflict_rules: before.metadata_conflict_rules
  });
  expect(preview.status, JSON.stringify(preview.json)).toBe(200);
  const saved = await request('PUT', `/api/v1/vaults/${vaultId}/sync-settings`, {
    expected_main: before.current_main,
    expected_root_ignore_oid: before.root_ignore_oid,
    preview_tree: preview.json.preview_tree,
    review_fingerprint: preview.json.review_fingerprint,
    root_ignore: rootIgnore,
    metadata_conflict_rules: before.metadata_conflict_rules,
    expected_metadata_conflict_rules: before.metadata_conflict_rules
  });
  expect(saved.status, JSON.stringify(saved.json)).toBe(200);
  return saved.json;
}

/** The newest commit whose origin the server derives from the sync-settings author. */
async function settingsCommit() {
  const page = await commits('?limit=10');
  const commit = page.commits.find((candidate: { origin: { kind: string } }) => candidate.origin.kind === 'sync_settings');
  expect(commit).toBeDefined();
  return commit as { sha: string; first_parent: string };
}

async function commits(query = '') {
  const result = await request('GET', `/api/v1/vaults/${vaultId}/history/commits${query}`);
  expect(result.status).toBe(200);
  return result.json;
}

beforeEach(async () => {
  await mkdir('tmp/commit-revert-server', { recursive: true });
  root = await mkdtemp(join(process.cwd(), 'tmp/commit-revert-server/run-'));
  server = await createObtsServer({ dataDir: join(root, 'server'), publicBaseUrl: 'http://127.0.0.1:0', sessionSecret: SECRET });
  await listen(server);
  await request('POST', '/api/v1/setup', { username: 'owner', password: 'synthetic-test-password-1234', display_name: 'Owner' }, { authenticated: false });
  vaultId = (await post('/api/v1/vaults', { display_name: 'Synthetic vault' })).vault_id;
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const instance of servers.splice(0)) await instance.app.close();
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('OBTS-SYNC-REVERT-001 commit list and provenance', () => {
  it('lists canonical commits newest first with origin, subject and changed-file count', async () => {
    await seedVaultWithABatch();
    const page = await commits('?limit=2');
    expect(page.commits).toHaveLength(2);
    expect(page.next_cursor).toBe(page.commits[1].sha);
    expect(page.commits[0]).toMatchObject({
      origin: { kind: 'device', label: 'Device: studio laptop', device_name: 'studio laptop' },
      changed_file_count: 3
    });
    expect(page.commits[0].sha).toMatch(/^[0-9a-f]{40}$/u);
    expect(page.commits[0].short_sha).toBe(page.commits[0].sha.slice(0, 12));
    expect(page.commits[0].first_parent).toBe(page.commits[1].sha);
    const next = await commits(`?limit=2&cursor=${page.next_cursor}`);
    expect(next.commits.map((commit: { sha: string }) => commit.sha)).not.toContain(page.commits[0].sha);
    expect(next.commits.length).toBeGreaterThan(0);
  }, 60_000);

  it('reports the bounded batch-trailer search state for a batch that is not in recent history', async () => {
    await seedVaultWithABatch();
    const missing = await commits('?batch=batch-0001');
    expect(missing.commits).toEqual([]);
    expect(missing.batch).toMatchObject({ batch: 'batch-0001', found: false, exhausted: true });
    expect(missing.batch.scanned).toBeGreaterThan(0);
    const invalid = await request('GET', `/api/v1/vaults/${vaultId}/history/commits?batch=${encodeURIComponent('!!')}`);
    expect(invalid.status).toBe(400);
  }, 60_000);

  it('returns one commit with its changes and directory outcomes, and refuses a commit outside canonical history', async () => {
    await seedVaultWithABatch();
    const page = await commits('?limit=1');
    const detail = await request('GET', `/api/v1/vaults/${vaultId}/history/commits/${page.commits[0].sha}`);
    expect(detail.status).toBe(200);
    expect(detail.json).toMatchObject({
      sha: page.commits[0].sha,
      first_parent: page.commits[0].first_parent,
      changed_file_count: 3,
      directory_outcomes: [],
      directory_outcomes_available: true,
      revert: { supported: true, reason: null }
    });
    expect(detail.json.changes).toEqual(expect.arrayContaining([
      { status: 'modified', path: 'Areas/Project.md', old_path: null },
      { status: 'added', path: 'Notes/Inbox.md', old_path: null },
      { status: 'renamed', path: 'Notes/Shelf.md', old_path: 'Notes/Reading.md' }
    ]));
    const unknown = await request('GET', `/api/v1/vaults/${vaultId}/history/commits/${'a'.repeat(40)}`);
    expect(unknown.status).toBe(404);
    const malformed = await request('GET', `/api/v1/vaults/${vaultId}/history/commits/not-a-sha`);
    expect(malformed.status).toBe(400);
  }, 60_000);
});

describe('OBTS-SYNC-REVERT-001 revert review and apply', () => {
  it('requires a session and CSRF before any revert request', async () => {
    const anonymous = await fetch(`${url}/api/v1/vaults/${vaultId}/history/commits/${'a'.repeat(40)}/revert`);
    expect(anonymous.status).toBe(401);
    await seedVaultWithABatch();
    const page = await commits('?limit=1');
    const sha = page.commits[0].sha;
    const noCsrf = await request('POST', `/api/v1/vaults/${vaultId}/history/commits/${sha}/revert/preview`, { expected_main: page.current_main, resolution_kind: 'use_device' }, { csrf: false });
    expect(noCsrf.status).toBe(403);
  }, 60_000);

  it('reviews the commit against current main and reverts it in one forward commit', async () => {
    await seedVaultWithABatch();
    const page = await commits('?limit=1');
    const target = page.commits[0];
    const beforeMain = page.current_main;
    expect(beforeMain).toBe(target.sha);

    const review = await request('GET', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert`);
    expect(review.status).toBe(200);
    expect(review.json).toMatchObject({
      mode: 'revert',
      expected_main: beforeMain,
      current_main: beforeMain,
      stale: false,
      choices: ['keep_server', 'use_device', 'manual'],
      revert: { sha: target.sha, changed_file_count: 3, root_commit: false },
      sides: { current: { label: 'Current main', sha: beforeMain } }
    });
    expect(review.json.sides.before.label).toBe(`Before ${target.sha.slice(0, 12)}`);
    const project = review.json.files.find((file: { path: string }) => file.path === 'Areas/Project.md');
    expect(project).toMatchObject({ base_content: 'project v2\n', server_content: 'project v2\n', device_content: 'project v1\n' });
    const rename = review.json.path_conflicts.find((group: { affected_paths: string[] }) =>
      group.affected_paths.includes('Notes/Reading.md') && group.affected_paths.includes('Notes/Shelf.md'));
    expect(rename).toBeDefined();

    const keepCurrent = await request('POST', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/preview`, {
      expected_main: beforeMain, resolution_kind: 'keep_server'
    });
    expect(keepCurrent.status).toBe(409);
    expect(keepCurrent.json.error.code).toBe('revert_not_needed');

    const preview = await post(`/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/preview`, {
      expected_main: beforeMain, resolution_kind: 'use_device'
    });
    expect(preview).toMatchObject({ sha: target.sha, expected_main: beforeMain, current_main: beforeMain, changes_main: true });
    expect(preview.review_fingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(preview.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'Areas/Project.md', operation: 'updated', content: 'project v1\n' }),
      expect.objectContaining({ path: 'Notes/Inbox.md', operation: 'deleted' })
    ]));

    const applied = await post(`/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/apply`, {
      expected_main: beforeMain, expected_tree: preview.tree, review_fingerprint: preview.review_fingerprint, resolution_kind: 'use_device'
    });
    expect(applied).toMatchObject({ status: 'reverted', reverted_sha: target.sha, previous_main: beforeMain, idempotent: false });
    expect(applied.revert_commit).not.toBe(beforeMain);
    expect(await server.git.getRef(vaultId, 'refs/heads/main')).toBe(applied.revert_commit);

    // One forward commit: a new main whose second parent is the reverted commit and whose tree is the pre-commit tree.
    const parents = await server.git.firstParentOf(vaultId, applied.revert_commit);
    expect(parents).toBe(beforeMain);
    expect(await server.git.treeHash(vaultId, applied.revert_commit))
      .toBe(await server.git.treeHash(vaultId, target.first_parent as string));
    const details = await server.git.commitDetails(vaultId, applied.revert_commit);
    expect(details?.subject).toBe(`Revert ${target.sha.slice(0, 12)}: ${target.subject}`);
    expect(details?.body).toContain(`revert_of=${target.sha}`);
    const db = await server.store.snapshot();
    expect(db.vaults.find((vault) => vault.vault_id === vaultId)?.current_main).toBe(applied.revert_commit);
    expect(db.events.filter((event) => event.event_type === 'commit_reverted')).toHaveLength(1);

    const revertedPage = await commits('?limit=1');
    expect(revertedPage.commits[0]).toMatchObject({ sha: applied.revert_commit, origin: { kind: 'revert' } });
    const revertedDetail = await request('GET', `/api/v1/vaults/${vaultId}/history/commits/${applied.revert_commit}`);
    expect(revertedDetail.json.origin).toMatchObject({ kind: 'revert', label: 'Commit revert' });
  }, 90_000);

  it('answers a duplicate apply idempotently and refuses to revert the same commit twice', async () => {
    await seedVaultWithABatch();
    const page = await commits('?limit=1');
    const target = page.commits[0];
    const preview = await post(`/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/preview`, {
      expected_main: page.current_main, resolution_kind: 'use_device'
    });
    const body = {
      expected_main: page.current_main, expected_tree: preview.tree,
      review_fingerprint: preview.review_fingerprint, resolution_kind: 'use_device'
    };
    const first = await post(`/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/apply`, body);
    const second = await post(`/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/apply`, body);
    expect(second).toMatchObject({ status: 'reverted', idempotent: true, main: first.main, previous_main: page.current_main });
    expect(await server.git.getRef(vaultId, 'refs/heads/main')).toBe(first.main);

    const again = await request('POST', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/preview`, {
      expected_main: first.main, resolution_kind: 'use_device'
    });
    expect(again.status).toBe(409);
    expect(again.json.error.code).toBe('revert_not_needed');
  }, 90_000);

  it('reverts a revert as an ordinary revert', async () => {
    await seedVaultWithABatch();
    const page = await commits('?limit=1');
    const target = page.commits[0];
    const originalTree = await server.git.treeHash(vaultId, target.first_parent as string);
    const preview = await post(`/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/preview`, {
      expected_main: page.current_main, resolution_kind: 'use_device'
    });
    const applied = await post(`/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/apply`, {
      expected_main: page.current_main, expected_tree: preview.tree,
      review_fingerprint: preview.review_fingerprint, resolution_kind: 'use_device'
    });
    expect(await server.git.treeHash(vaultId, applied.revert_commit)).toBe(originalTree);

    const undo = await post(`/api/v1/vaults/${vaultId}/history/commits/${applied.revert_commit}/revert/preview`, {
      expected_main: applied.revert_commit, resolution_kind: 'use_device'
    });
    const back = await post(`/api/v1/vaults/${vaultId}/history/commits/${applied.revert_commit}/revert/apply`, {
      expected_main: applied.revert_commit, expected_tree: undo.tree,
      review_fingerprint: undo.review_fingerprint, resolution_kind: 'use_device'
    });
    expect(back.main).not.toBe(applied.revert_commit);
    expect(await server.git.treeHash(vaultId, back.main)).toBe(await server.git.treeHash(vaultId, target.sha));
  }, 90_000);

  it('rejects a review whose main advanced over the reverted paths and accepts one that did not', async () => {
    const { client, deviceRoot } = await seedVaultWithABatch();
    const page = await commits('?limit=1');
    const target = page.commits[0];
    const review = await request('GET', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert`);
    expect(review.status).toBe(200);

    await writeFile(join(deviceRoot, 'Areas', 'Project.md'), 'project v3 elsewhere\n');
    await client.syncOnce();
    const stale = await request('POST', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/preview`, {
      expected_main: review.json.expected_main, resolution_kind: 'use_device'
    });
    expect(stale.status).toBe(409);
    expect(stale.json.error.code).toBe('stale_revert_review');

    // A non-intersecting advance keeps the review current and its result keeps the advance.
    const fresh = await request('GET', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert`);
    await writeFile(join(deviceRoot, 'Unrelated.md'), 'unrelated note\n');
    await client.syncOnce();
    const preview = await post(`/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/preview`, {
      expected_main: fresh.json.expected_main, resolution_kind: 'use_device'
    });
    const advancedMain = (await commits('?limit=1')).current_main;
    expect(preview.current_main).toBe(advancedMain);
    const applied = await post(`/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/apply`, {
      expected_main: fresh.json.expected_main, expected_tree: preview.tree,
      review_fingerprint: preview.review_fingerprint, resolution_kind: 'use_device'
    });
    expect(await server.git.getRef(vaultId, 'refs/heads/main')).toBe(applied.revert_commit);
    const remaining = await server.git.readBlobAtPath(vaultId, applied.revert_commit, 'Unrelated.md');
    expect(remaining.toString('utf8')).toBe('unrelated note\n');
  }, 120_000);

  it('rejects a stale preview tree and a stale review fingerprint', async () => {
    await seedVaultWithABatch();
    const page = await commits('?limit=1');
    const target = page.commits[0];
    const preview = await post(`/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/preview`, {
      expected_main: page.current_main, resolution_kind: 'use_device'
    });
    const wrongTree = await request('POST', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/apply`, {
      expected_main: page.current_main, expected_tree: 'b'.repeat(40),
      review_fingerprint: preview.review_fingerprint, resolution_kind: 'use_device'
    });
    expect(wrongTree.status).toBe(409);
    expect(wrongTree.json.error.code).toBe('stale_revert_preview');
    const wrongFingerprint = await request('POST', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/apply`, {
      expected_main: page.current_main, expected_tree: preview.tree,
      review_fingerprint: 'c'.repeat(64), resolution_kind: 'use_device'
    });
    expect(wrongFingerprint.status).toBe(409);
    expect(wrongFingerprint.json.error.code).toBe('stale_revert_preview');
    expect((await server.store.snapshot()).sync_operations.filter((operation) => operation.operation_type === 'commit_revert')).toEqual([]);
  }, 90_000);

  it('decides both endpoints of a rename together and refuses split units and whole-file-keeping choices', async () => {
    await seedVaultWithABatch();
    const page = await commits('?limit=1');
    const target = page.commits[0];
    const split = await request('POST', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/preview`, {
      expected_main: page.current_main,
      resolution_kind: 'per_file',
      per_file: [
        { paths: ['Areas/Project.md'], choice: 'keep_server' },
        { paths: ['Notes/Inbox.md'], choice: 'keep_server' },
        { paths: ['Notes/Reading.md'], choice: 'use_device' },
        { paths: ['Notes/Shelf.md'], choice: 'use_device' }
      ]
    });
    expect(split.status).toBe(400);
    expect(split.json.error.code).toBe('invalid_revert');
    const keepBoth = await request('POST', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/preview`, {
      expected_main: page.current_main, resolution_kind: 'keep_both_files'
    });
    expect(keepBoth.status).toBe(400);
    const together = await post(`/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/preview`, {
      expected_main: page.current_main,
      resolution_kind: 'per_file',
      per_file: [
        { paths: ['Areas/Project.md', 'Notes/Inbox.md', 'Notes/Reading.md', 'Notes/Shelf.md'], choice: 'use_device' }
      ]
    });
    expect(together.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'Notes/Reading.md', operation: 'added', content: 'reading list\n' }),
      expect.objectContaining({ path: 'Notes/Shelf.md', operation: 'deleted' })
    ]));
  }, 90_000);

  it('reverts the commit that first imported the vault content, and refuses an empty commit', async () => {
    const deviceRoot = join(root, 'origin');
    await mkdir(join(deviceRoot, 'Areas'), { recursive: true });
    await writeFile(join(deviceRoot, 'Areas', 'Project.md'), 'imported v1\n');
    await writeFile(join(deviceRoot, 'Readme.md'), 'readme\n');
    const client = new ObtsPluginClient(deviceRoot, { serverUrl: url, deviceName: 'origin device' });
    const connection = await client.startOnboarding('Origin');
    await post(`/api/v1/connections/${connection.connection_id}/approve`, { selection: 'new_vault', display_name: 'Imported vault' });
    const analysis = await client.analyzeOnboarding(connection.connection_id, connection.connection_secret);
    await client.finishOnboarding({
      connectionId: connection.connection_id,
      secret: connection.connection_secret,
      analysis,
      mode: 'initialize'
    });
    const created = (await request('GET', '/api/v1/vaults')).json.vaults.find(
      (vault: { vault_id: string }) => vault.vault_id !== vaultId
    );
    vaultId = created.vault_id;

    const page = await commits('?limit=50');
    const emptyRoot = page.commits[page.commits.length - 1];
    const importCommit = page.commits[page.commits.length - 2];
    expect(emptyRoot.first_parent).toBeNull();
    const emptyDetail = await request('GET', `/api/v1/vaults/${vaultId}/history/commits/${emptyRoot.sha}`);
    expect(emptyDetail.json.revert).toEqual({ supported: false, reason: 'no_changes' });
    const pointless = await request('POST', `/api/v1/vaults/${vaultId}/history/commits/${emptyRoot.sha}/revert/preview`, {
      expected_main: page.current_main, resolution_kind: 'use_device'
    });
    expect(pointless.status).toBe(409);
    expect(pointless.json.error.code).toBe('revert_not_needed');

    const review = await request('GET', `/api/v1/vaults/${vaultId}/history/commits/${importCommit.sha}/revert`);
    expect(review.status).toBe(200);
    expect(review.json.revert).toMatchObject({ root_commit: false, first_parent: emptyRoot.sha, changed_file_count: 2 });
    expect(review.json.files.map((file: { path: string }) => file.path).sort())
      .toEqual(['Areas/Project.md', 'Readme.md']);
    expect(review.json.files.every((file: { device_content: string | null }) => file.device_content === null)).toBe(true);

    const preview = await post(`/api/v1/vaults/${vaultId}/history/commits/${importCommit.sha}/revert/preview`, {
      expected_main: review.json.expected_main, resolution_kind: 'use_device'
    });
    const applied = await post(`/api/v1/vaults/${vaultId}/history/commits/${importCommit.sha}/revert/apply`, {
      expected_main: review.json.expected_main, expected_tree: preview.tree,
      review_fingerprint: preview.review_fingerprint, resolution_kind: 'use_device'
    });
    expect((await server.git.listTreePaths(vaultId, applied.revert_commit))).toEqual([]);
  }, 120_000);

  it('keeps sensitive plugin bodies out of the package, the preview and the reveal gate', async () => {
    const { client, deviceRoot } = await seedVaultWithABatch();
    await mkdir(join(deviceRoot, '.obsidian', 'plugins', 'community'), { recursive: true });
    await writeFile(join(deviceRoot, '.obsidian', 'plugins', 'community', 'main.js'), 'module.exports = 1;\n');
    await client.syncOnce();
    // A second, matching commit is what makes the revert *restore* hidden bytes instead of deleting them.
    await writeFile(join(deviceRoot, '.obsidian', 'plugins', 'community', 'main.js'), 'module.exports = 2;\n');
    await client.syncOnce();
    const page = await commits('?limit=1');
    const target = page.commits[0];

    const review = await request('GET', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert`);
    expect(review.status).toBe(200);
    expect(review.json.sensitive_content_redacted).toBe(true);
    const pluginFile = review.json.files.find((file: { path: string }) => file.path === '.obsidian/plugins/community/main.js');
    expect(pluginFile).toMatchObject({
      content_redacted: true,
      content_kind: 'text',
      base_content: null,
      server_content: null,
      device_content: null,
      base_bytes: null,
      server_bytes: null,
      device_bytes: null,
      base_sha256: null,
      server_sha256: null,
      device_sha256: null
    });
    expect(pluginFile.source_diff).toContain('Sensitive plugin content');

    // The whole-file preview is the reviewed result; it must not hand out the hidden bytes either.
    const preview = await request('POST', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/preview`, {
      expected_main: review.json.expected_main, resolution_kind: 'use_device'
    });
    expect(preview.status, JSON.stringify(preview.json)).toBe(200);
    const previewedPlugin = preview.json.files.find(
      (file: { path: string }) => file.path === '.obsidian/plugins/community/main.js'
    );
    expect(previewedPlugin).toMatchObject({
      path: '.obsidian/plugins/community/main.js',
      operation: 'updated',
      content_redacted: true,
      content_kind: 'text',
      content: null,
      bytes: null,
      sha256: null
    });
    expect(JSON.stringify(preview.json)).not.toContain('module.exports = 1;');
    expect(JSON.stringify(preview.json)).not.toContain('module.exports = 2;');

    const manual = await request('POST', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/preview`, {
      expected_main: review.json.expected_main, resolution_kind: 'manual', reveal_sensitive: false, manual_files: { '.obsidian/plugins/community/main.js': 'edited\n' }
    });
    expect(manual.status).toBe(400);
    expect(manual.json.error.code).toBe('invalid_revert');

    const reveal = await request('POST', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/reveal`, {});
    expect(reveal.status).toBe(200);
    expect(reveal.json.sensitive_content_redacted).toBe(false);
    const revealedFile = reveal.json.files.find((file: { path: string }) => file.path === '.obsidian/plugins/community/main.js');
    expect(revealedFile).toMatchObject({ server_content: 'module.exports = 2;\n', device_content: 'module.exports = 1;\n' });
    expect(revealedFile.content_redacted).toBeUndefined();

    // Revealing is what unlocks the reviewed result's bytes.
    const revealedPreview = await request('POST', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/preview`, {
      expected_main: reveal.json.expected_main, resolution_kind: 'use_device', reveal_sensitive: true
    });
    expect(revealedPreview.status, JSON.stringify(revealedPreview.json)).toBe(200);
    const revealedPreviewFile = revealedPreview.json.files.find(
      (file: { path: string }) => file.path === '.obsidian/plugins/community/main.js'
    );
    expect(revealedPreviewFile.content).toBe('module.exports = 1;\n');
    expect(revealedPreviewFile.content_redacted).toBeUndefined();
    expect(revealedPreviewFile.sha256).toMatch(/^[0-9a-f]{64}$/u);

    const audit = (await server.store.snapshot()).audit_log.filter((row) => row.action === 'revert_plugin_content_revealed');
    expect(audit).toHaveLength(1);
  }, 120_000);

  it('reverts a binary file as a whole file and restores its exact bytes', async () => {
    const { client, deviceRoot } = await seedVaultWithABatch();
    const binaryPath = join(deviceRoot, 'Assets', 'Diagram.png');
    const original = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x01, 0x80]);
    const replacement = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe, 0x02, 0x81, 0x7f]);
    await mkdir(join(deviceRoot, 'Assets'), { recursive: true });
    await writeFile(binaryPath, original);
    await client.syncOnce();
    await writeFile(binaryPath, replacement);
    await client.syncOnce();

    const page = await commits('?limit=1');
    const target = page.commits[0];
    const review = await request('GET', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert`);
    expect(review.status).toBe(200);
    const binaryFile = review.json.files.find((file: { path: string }) => file.path === 'Assets/Diagram.png');
    expect(binaryFile).toMatchObject({ content_kind: 'binary', server_content: null, device_content: null });
    expect(binaryFile.server_bytes).toBe(replacement.byteLength);

    const preview = await post(`/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/preview`, {
      expected_main: review.json.expected_main, resolution_kind: 'use_device'
    });
    const previewedBinary = preview.files.find((file: { path: string }) => file.path === 'Assets/Diagram.png');
    expect(previewedBinary).toMatchObject({ operation: 'updated', content_kind: 'binary', content: null });
    expect(previewedBinary.sha256).toMatch(/^[0-9a-f]{64}$/u);

    const applied = await post(`/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/apply`, {
      expected_main: review.json.expected_main,
      expected_tree: preview.tree,
      review_fingerprint: preview.review_fingerprint,
      resolution_kind: 'use_device'
    });
    expect(await server.git.readBlobAtPath(vaultId, applied.revert_commit, 'Assets/Diagram.png')).toEqual(original);
  }, 120_000);

  it('refuses a revert that changes the root ignore policy when a paired device cannot attest it', async () => {
    await seedVaultWithABatch();
    await setRootIgnoreCapability(true);
    await saveRootIgnore('private/\n');
    const target = await settingsCommit();

    // While every paired device is capable the revert reviews normally.
    const capablePreview = await post(`/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/preview`, {
      expected_main: (await commits('?limit=1')).current_main, resolution_kind: 'use_device'
    });
    expect(capablePreview.tree).toMatch(/^[0-9a-f]{40}$/u);

    await setRootIgnoreCapability(false);
    const preview = await request('POST', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/preview`, {
      expected_main: (await commits('?limit=1')).current_main, resolution_kind: 'use_device'
    });
    expect(preview.status).toBe(409);
    expect(preview.json.error.code).toBe('root_ignore_capability_required');

    // A reviewed candidate cannot be applied while a paired device lacks the capability either.
    const apply = await request('POST', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/apply`, {
      expected_main: (await commits('?limit=1')).current_main,
      expected_tree: capablePreview.tree,
      review_fingerprint: capablePreview.review_fingerprint,
      resolution_kind: 'use_device'
    });
    expect(apply.status).toBe(409);
    expect(apply.json.error.code).toBe('root_ignore_capability_required');
    expect((await server.store.snapshot()).sync_operations.filter((operation) => operation.operation_type === 'commit_revert')).toEqual([]);
    expect((await server.store.snapshot()).vaults.find((vault) => vault.vault_id === vaultId)?.status).toBe('active');
  }, 120_000);

  it('refuses a revert whose result would contain a path the resulting root policy excludes', async () => {
    const { client, deviceRoot } = await seedVaultWithABatch();
    await mkdir(join(deviceRoot, 'Archive'), { recursive: true });
    await writeFile(join(deviceRoot, 'Archive', 'Old.md'), 'moved away\n');
    await client.syncOnce();
    // A rename out of the folder keeps the old path in history but not in canonical main.
    await rename(join(deviceRoot, 'Archive', 'Old.md'), join(deviceRoot, 'Notes', 'Moved.md'));
    await client.syncOnce();
    const renameCommit = (await commits('?limit=1')).commits[0];
    expect(renameCommit.changed_file_count).toBe(1);

    await setRootIgnoreCapability(true);
    await saveRootIgnore('Archive/\n');
    expect(await server.git.listTreePaths(vaultId, (await commits('?limit=1')).current_main)).not.toContain('Archive/Old.md');

    // Reverting the rename would restore the old path, which the resulting root policy excludes.
    const preview = await request('POST', `/api/v1/vaults/${vaultId}/history/commits/${renameCommit.sha}/revert/preview`, {
      expected_main: (await commits('?limit=1')).current_main, resolution_kind: 'use_device'
    });
    expect(preview.status).toBe(409);
    expect(preview.json.error.code).toBe('revert_excluded_path');
    expect(preview.json.error.details).toMatchObject({ path: 'Archive/Old.md' });

    // No reviewed candidate can exist for this commit, so an apply is refused and nothing is written.
    const apply = await request('POST', `/api/v1/vaults/${vaultId}/history/commits/${renameCommit.sha}/revert/apply`, {
      expected_main: (await commits('?limit=1')).current_main,
      expected_tree: 'a'.repeat(40),
      review_fingerprint: 'b'.repeat(64),
      resolution_kind: 'use_device'
    });
    expect(apply.status).toBe(409);
    expect((await server.store.snapshot()).sync_operations.filter((operation) => operation.operation_type === 'commit_revert')).toEqual([]);
    expect(await server.git.listTreePaths(vaultId, (await commits('?limit=1')).current_main)).not.toContain('Archive/Old.md');
  }, 180_000);

  it('rolls a prepared revert forward after main moved but metadata was not committed', async () => {
    await seedVaultWithABatch();
    const page = await commits('?limit=1');
    const target = page.commits[0];
    const preview = await post(`/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/preview`, {
      expected_main: page.current_main, resolution_kind: 'use_device'
    });
    const updateRef = server.git.updateRef.bind(server.git);
    const mutate = server.store.mutate.bind(server.store);
    let mainMoved = false;
    vi.spyOn(server.git, 'updateRef').mockImplementation(async (...args) => {
      await updateRef(...args);
      if (args[1] === 'refs/heads/main') mainMoved = true;
    });
    vi.spyOn(server.store, 'mutate').mockImplementation(async (fn) => {
      if (mainMoved) throw new Error('simulated crash before metadata commit');
      return await mutate(fn);
    });
    const failed = await request('POST', `/api/v1/vaults/${vaultId}/history/commits/${target.sha}/revert/apply`, {
      expected_main: page.current_main, expected_tree: preview.tree,
      review_fingerprint: preview.review_fingerprint, resolution_kind: 'use_device'
    });
    expect(failed.status).toBeGreaterThanOrEqual(500);
    vi.restoreAllMocks();
    const preparedMain = (await server.git.getRef(vaultId, 'refs/heads/main')) as string;
    expect(preparedMain).not.toBe(page.current_main);
    const prepared = (await server.store.snapshot()).sync_operations.find((operation) => operation.operation_type === 'commit_revert');
    expect(prepared).toMatchObject({ status: 'prepared', target_commit: preparedMain });
    await server.app.close();
    servers.splice(servers.indexOf(server), 1);

    const restarted = await createObtsServer({ dataDir: join(root, 'server'), publicBaseUrl: 'http://127.0.0.1:0', sessionSecret: SECRET });
    server = restarted;
    await listen(restarted);
    const db = await restarted.store.snapshot();
    expect(db.vaults.find((vault) => vault.vault_id === vaultId)).toMatchObject({ status: 'active', current_main: preparedMain });
    expect(db.events.filter((event) => event.event_type === 'commit_reverted')).toHaveLength(1);
    expect(await restarted.git.treeHash(vaultId, preparedMain))
      .toBe(await restarted.git.treeHash(vaultId, target.first_parent as string));
  }, 120_000);
});
