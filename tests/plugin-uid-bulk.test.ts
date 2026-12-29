import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import git from 'isomorphic-git';
import * as nodeFs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';

import { ObtsPluginClient } from '../src/client/core.js';
import { createObtsServer, type ObtsServer } from '../src/server/app.js';
import { createObsidianVaultHarness, waitUntil, type VaultHarness } from './helpers/obsidianVaultHarness.js';

// obts#80: the one-button pass that gives every note and canvas a uid. It has to
// cover the whole vault (including files an agent context could not read) while
// leaving out files the vault is configured not to sync, resolve copies that
// share a uid, and still land as exactly one commit.

type Json = Record<string, unknown>;
const UID = '01JF8Z3T9K4Q7X2V6MB1NC5RTA';
const DUPLICATE_UID = '01JF8Z3T9K4Q7X2V6MB1NC5RTB';
const EXISTING_UID = '01JF8Z3T9K4Q7X2V6MB1NC5RTC';
const CANVAS_UID = '01JF8Z3T9K4Q7X2V6MB1NC5RTD';

const roots: string[] = [];
const servers: ObtsServer[] = [];
const harnesses: VaultHarness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.dispose();
  await Promise.all(servers.splice(0).map(async (server) => await server.app.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
});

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
    const cookies = ((response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [])
      .map((cookie) => cookie.split(';')[0])
      .filter(Boolean);
    if (cookies.length > 0) this.cookie = cookies.join('; ');
    const parsed = (await response.json()) as T;
    if ('csrf_token' in parsed && typeof parsed.csrf_token === 'string') this.csrf = parsed.csrf_token;
    return { status: response.status, body: parsed };
  }
}

const canvas = (uid?: string): string => JSON.stringify({
  nodes: [{ id: 'a1', type: 'text', text: 'A', x: 0, y: 0, width: 200, height: 60 }],
  edges: [],
  ...(uid ? { metadata: { version: '1.0-1.0', frontmatter: { uid, created: '2026-12-01T09:00:00+00:00' } } } : {})
});

const note = (title: string, frontmatter: string): string => `---\ntitle: ${title}\n${frontmatter}---\nbody of ${title}\n`;

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'obts-plugin-uid-bulk-'));
  roots.push(root);
  const server = await createObtsServer({ dataDir: join(root, 'data'), sessionSecret: 'uid-bulk-secret-with-entropy' }, { readiness: { autoStart: false } });
  servers.push(server);
  const baseUrl = await server.app.listen({ port: 0, host: '127.0.0.1' });
  const admin = new Session(baseUrl);
  await admin.post('/api/v1/setup', { username: 'admin', password: 'admin-password-1234' }, false);
  const vaultId = (await admin.post<{ vault_id: string }>('/api/v1/vaults', { display_name: 'Uid bulk' })).body.vault_id;

  const vaultDir = join(root, 'vault');
  // Pair an empty vault first: joining a server vault that already exists with
  // local content in place would adopt the (empty) server tree instead.
  const headless = new ObtsPluginClient(vaultDir, { serverUrl: baseUrl, deviceName: 'uid-bulk-device' });
  const connection = await headless.startOnboarding('Uid bulk');
  await admin.post(`/api/v1/connections/${connection.connection_id}/approve`, { selection: 'existing_vault', vault_id: vaultId });
  const analysis = await headless.analyzeOnboarding(connection.connection_id, connection.connection_secret);
  await headless.finishOnboarding({ connectionId: connection.connection_id, secret: connection.connection_secret, analysis, mode: 'use_server' });

  await mkdir(join(vaultDir, 'Notes'), { recursive: true });
  await mkdir(join(vaultDir, 'Boards'), { recursive: true });
  await mkdir(join(vaultDir, 'assets'), { recursive: true });
  await mkdir(join(vaultDir, 'private'), { recursive: true });
  // The vault's own root ignore keeps `private/` out of sync; its files must not
  // gain a uid even though the plugin can read them.
  await writeFile(join(vaultDir, '.gitignore'), 'private/\n');
  await writeFile(join(vaultDir, 'private', 'ignored.md'), 'ignored body, no frontmatter\n');
  // A binary attachment is never a uid candidate.
  await writeFile(join(vaultDir, 'assets', 'diagram.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  for (let index = 1; index <= 38; index += 1) {
    const title = `Note ${String(index).padStart(2, '0')}`;
    await writeFile(join(vaultDir, 'Notes', `${title}.md`), note(title, ''));
  }
  // Line endings, a byte-order mark, no frontmatter at all, and an addressed note.
  await writeFile(join(vaultDir, 'Notes', 'Crlf.md'), '---\r\ntitle: Crlf\r\n---\r\nbody\r\n');
  await writeFile(join(vaultDir, 'Notes', 'Bom.md'), `\uFEFF${note('Bom', '')}`);
  await writeFile(join(vaultDir, 'Notes', 'Plain.md'), 'no frontmatter here\n');
  await writeFile(join(vaultDir, 'Notes', 'Addressed.md'), note('Addressed', `uid: ${EXISTING_UID}\ncreated: 2026-11-30T08:00:00+00:00\n`));
  // Two copies of one note share a uid; the earlier creation keeps it.
  await writeFile(join(vaultDir, 'Notes', 'Copy A.md'), note('Copy A', `uid: ${DUPLICATE_UID}\ncreated: 2026-12-01T09:00:00+00:00\n`));
  await writeFile(join(vaultDir, 'Notes', 'Copy B.md'), note('Copy B', `uid: ${DUPLICATE_UID}\ncreated: 2026-12-02T09:00:00+00:00\n`));
  for (const name of ['Board 1', 'Board 2', 'Board 3']) await writeFile(join(vaultDir, 'Boards', `${name}.canvas`), canvas());
  await writeFile(join(vaultDir, 'Boards', 'Addressed.canvas'), canvas(CANVAS_UID));
  await writeFile(join(vaultDir, 'Boards', 'Second.canvas'), canvas('01JF8Z3T9K4Q7X2V6MB1NC5RTE'));

  // Upload the vault as this device's initial import, so the plugin under test
  // starts from a device that is in sync with a populated vault.
  const heads: string[] = [];
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const result = await headless.syncOnce({ confirmInitialImport: true });
    heads.push(result.status);
    if (result.status === 'Synced') break;
  }
  expect(heads.at(-1)).toBe('Synced');
  headless.stopDeviceStatusReports();

  const harness = await createObsidianVaultHarness({ root: vaultDir, serverUrl: baseUrl, vaultName: 'Uid bulk' });
  harnesses.push(harness);
  await harness.layoutReady();
  const plugin = harness.plugin as any;
  await waitUntil(() => plugin.operationAvailability() === 'available');
  // No automatic attempt may run behind these assertions.
  if (plugin.queuedSyncTimer !== null) {
    clearTimeout(plugin.queuedSyncTimer);
    plugin.queuedSyncTimer = null;
  }
  plugin.syncQueued = false;
  return { root, vaultDir, baseUrl, server, harness, plugin, core: harness.plugin.client };
}

async function localCommits(vaultDir: string): Promise<Array<{ oid: string; parent: string[] }>> {
  const commits = await git.log({ fs: nodeFs, dir: vaultDir, gitdir: join(vaultDir, '.obts', 'git'), ref: 'refs/heads/local' });
  return commits.map((commit) => ({ oid: commit.oid, parent: commit.commit.parent }));
}

const presentUid = (path: string): Promise<string | null> => readFile(path, 'utf8')
  .then((content) => frontmatterUid(content))
  .catch(() => null);

const frontmatterUid = (content: string): string | null => {
  const markdown = /^uid[ \t]*:[ \t]*([0-9A-HJKMNP-TV-Z]{26})$/mu.exec(content);
  if (markdown) return markdown[1]!;
  const parsed = ((): any => { try { return JSON.parse(content); } catch { return null; } })();
  const canvasUid = parsed?.metadata?.frontmatter?.uid;
  return typeof canvasUid === 'string' ? canvasUid : null;
};

const UID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/u;

describe('add missing uids', () => {
  it('gives every note and canvas a uid in exactly one commit', async () => {
    const { vaultDir, harness, core } = await fixture();
    const before = await localCommits(vaultDir);
    const headBefore = (await core.readState()).local_head;
    expect(before[0]!.oid).toBe(headBefore);

    const running = harness.runCommand('obts-add-missing-uids');
    await waitUntil(() => harness.modals.length > 0);
    const modal = harness.modals.at(-1);
    // The dialog states the cost instead of hiding it, and promises no undo.
    expect(modal.contentEl.allText).toContain('45');
    expect(modal.contentEl.allText).toContain('single commit in history');
    expect(modal.contentEl.allText).not.toMatch(/undo|restore/iu);
    expect(modal.contentEl.allText).toContain('created first keeps it');
    await harness.clickModal('Add uids');
    await running;

    // Exactly one commit: the previous head is the new head's only parent.
    const after = await localCommits(vaultDir);
    expect(after.length).toBe(before.length + 1);
    expect(after[0]!.oid).toBe((await core.readState()).local_head);
    expect(after[0]!.parent).toEqual([headBefore]);
    const state = await core.readState();
    expect(state.status_label).toBe('Synced');
    expect(state.server_device_ref).toBe(after[0]!.oid);
    expect((await core.readQueue()).pending_commit).toBeNull();

    // Every note and canvas outside the root ignore now has a uid, and the ones
    // that had one kept it.
    const notes = ['Crlf.md', 'Bom.md', 'Plain.md', 'Copy A.md', 'Copy B.md'];
    for (const name of notes) expect([name, UID_PATTERN.test(await presentUid(join(vaultDir, 'Notes', name)) ?? '')]).toEqual([name, true]);
    for (let index = 1; index <= 38; index += 1) {
      const path = join(vaultDir, 'Notes', `Note ${String(index).padStart(2, '0')}.md`);
      expect([path, UID_PATTERN.test(await presentUid(path) ?? '')]).toEqual([path, true]);
    }
    for (const name of ['Board 1', 'Board 2', 'Board 3']) {
      const path = join(vaultDir, 'Boards', `${name}.canvas`);
      expect([name, UID_PATTERN.test(await presentUid(path) ?? '')]).toEqual([name, true]);
    }
    expect(await presentUid(join(vaultDir, 'Notes', 'Addressed.md'))).toBe(EXISTING_UID);
    expect(await presentUid(join(vaultDir, 'Boards', 'Addressed.canvas'))).toBe(CANVAS_UID);
    expect(await presentUid(join(vaultDir, 'Boards', 'Second.canvas'))).toBe('01JF8Z3T9K4Q7X2V6MB1NC5RTE');

    // The duplicate keeps its uid on the file created first; the copy is renewed.
    expect(await presentUid(join(vaultDir, 'Notes', 'Copy A.md'))).toBe(DUPLICATE_UID);
    const copy = await presentUid(join(vaultDir, 'Notes', 'Copy B.md'));
    expect(copy).not.toBe(DUPLICATE_UID);

    // Files the vault does not sync, and files that are not notes, are untouched.
    expect(await readFile(join(vaultDir, 'private', 'ignored.md'), 'utf8')).toBe('ignored body, no frontmatter\n');
    expect([...(await readFile(join(vaultDir, 'assets', 'diagram.png')))]).toEqual([0x89, 0x50, 0x4e, 0x47]);

    // A note keeps its own text: only one line was added.
    const crlf = await readFile(join(vaultDir, 'Notes', 'Crlf.md'), 'utf8');
    expect(crlf.startsWith('---\r\nuid: ')).toBe(true);
    expect(crlf.endsWith('\r\nbody\r\n')).toBe(true);
    expect(crlf.replace(/\r\n/gu, '')).not.toContain('\n');
    expect(harness.notices.at(-1)).toContain('single commit in history');
  });

  it('adds no created date when the bulk pass addresses a canvas', async () => {
    const { vaultDir, harness } = await fixture();
    const path = 'Boards/Undated.canvas';
    await writeFile(join(vaultDir, path), JSON.stringify({ nodes: [], edges: [] }));
    await harness.refreshFiles();
    const running = harness.runCommand('obts-add-missing-uids');
    await waitUntil(() => harness.modals.length > 0);
    expect(harness.modals.at(-1).contentEl.allText).toContain('46');
    await harness.clickModal('Add uids');
    await running;
    const saved = JSON.parse(await readFile(join(vaultDir, path), 'utf8'));
    expect(UID_PATTERN.test(saved.metadata?.frontmatter?.uid ?? '')).toBe(true);
    expect(saved.metadata.frontmatter.created).toBeUndefined();
  });

  it('runs the pass as one sync attempt and refuses while a proposal is pending', async () => {
    const { vaultDir, harness, core } = await fixture();
    const queued = (await core.readState()).local_head;
    await core.writeQueue({ pending_commit: queued, expected_device_ref: null, status: 'queued_local', attempts: 0, updated_at: new Date().toISOString() });
    await harness.runCommand('obts-add-missing-uids');
    expect(harness.modals).toEqual([]);
    expect(harness.notices.at(-1)).toContain('waiting to sync');
    // Nothing was written while the proposal is in flight.
    expect(await presentUid(join(vaultDir, 'Notes', 'Plain.md'))).toBeNull();
    expect((await core.readState()).local_head).toBe(queued);
  });

  it('says why it stopped when another operation owns the vault', async () => {
    const { harness, plugin } = await fixture();
    // The guard at the top of the command runs first; the lease is taken by
    // another operation before the pass can start.
    const realIsSyncInProgress = plugin.isSyncInProgress.bind(plugin);
    let calls = 0;
    plugin.isSyncInProgress = () => {
      calls += 1;
      return calls > 1 ? true : realIsSyncInProgress();
    };
    await harness.runCommand('obts-add-missing-uids');
    plugin.isSyncInProgress = realIsSyncInProgress;
    expect(harness.modals).toEqual([]);
    expect(harness.notices.at(-1)).toBe(`obts: ${plugin.syncBlockedMessage()}`);
  });

  it('counts only the files it actually wrote', async () => {
    const { vaultDir, harness, plugin } = await fixture();
    // A file that gained its uid between the plan and the write is not a write
    // this pass made, so it must not be counted (or synced for).
    await writeFile(join(vaultDir, 'Notes', 'Addressed.md'), note('Addressed', `uid: ${EXISTING_UID}\ncreated: 2026-11-30T08:00:00+00:00\n`));
    await harness.refreshFiles();
    const file = harness.fileFor('Notes/Addressed.md');
    const outcome = await plugin.applyUidAssignment({ targets: [{ file, path: 'Notes/Addressed.md', replace: false }] });
    expect(outcome).toMatchObject({ written: 0, reassigned: 0, failed: 0 });
    expect(await presentUid(join(vaultDir, 'Notes', 'Addressed.md'))).toBe(EXISTING_UID);
  });

  it('writes nothing when the dialog is cancelled', async () => {
    const { vaultDir, harness, core } = await fixture();
    const head = (await core.readState()).local_head;
    const running = harness.runCommand('obts-add-missing-uids');
    await waitUntil(() => harness.modals.length > 0);
    await harness.clickModal('Cancel');
    await running;
    expect(await presentUid(join(vaultDir, 'Notes', 'Plain.md'))).toBeNull();
    expect((await core.readState()).local_head).toBe(head);
  });

  it('adds a uid to a note the moment it is created, but not to an applied one', async () => {
    const { vaultDir, harness, plugin: uidPlugin } = await fixture();
    // A note the user creates in Obsidian.
    const created = harness.fileFor('Notes/Created.md');
    await writeFile(join(vaultDir, created.path), 'a brand new note\n');
    await harness.refreshFiles();
    uidPlugin.scheduleUidAssignment(created);
    await uidPlugin.flushUidAssignments();
    const assigned = await presentUid(join(vaultDir, 'Notes', 'Created.md'));
    expect(UID_PATTERN.test(assigned ?? '')).toBe(true);

    // The same file arriving from the server must keep the bytes the server sent.
    const applied = harness.fileFor('Notes/Applied.md');
    await writeFile(join(vaultDir, applied.path), 'a note the server sent\n');
    await harness.refreshFiles();
    uidPlugin.noteAppliedPaths([applied.path]);
    uidPlugin.scheduleUidAssignment(applied);
    await uidPlugin.flushUidAssignments();
    expect(await presentUid(join(vaultDir, 'Notes', 'Applied.md'))).toBeNull();

    // While an apply is writing, no create event may add anything either.
    const duringApply = harness.fileFor('Notes/During apply.md');
    await writeFile(join(vaultDir, duringApply.path), 'written by the apply\n');
    await harness.refreshFiles();
    uidPlugin.isApplying = true;
    uidPlugin.scheduleUidAssignment(duringApply);
    await uidPlugin.flushUidAssignments();
    uidPlugin.isApplying = false;
    expect(await presentUid(join(vaultDir, 'Notes', 'During apply.md'))).toBeNull();
  });
});
