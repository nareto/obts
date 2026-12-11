import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import fs from 'node:fs';
import git from 'isomorphic-git';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ObtsPluginClient } from '../src/client/core.js';

const roots: string[] = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'obts-bridge-batch-'));
  roots.push(root);
  const plugin = new ObtsPluginClient(root, {
    serverUrl: 'http://127.0.0.1:1',
    deviceName: 'bridge-batch-test'
  });
  await plugin.initialize();
  const core = (plugin as any).client;
  const gitdir = join(root, '.obts', 'git');
  return { root, core, gitdir };
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  );
});

async function pairedWithBase(root: string, core: any) {
  await writeFile(join(root, 'index.md'), '# index\n');
  // The hinted capture only claims paths whose parent tree already exists in
  // the local commit; a brand-new folder is the inventory's job.
  await mkdir(join(root, 'Notes'), { recursive: true });
  await writeFile(join(root, 'Notes', 'Keep.md'), '# Keep\n');
  await writeFile(join(root, 'Notes', 'Old.md'), '# Old\n');
  const base = await core.createLocalCommit('obts: base');
  await core.writeState({
    ...(await core.readState()),
    vault_id: 'vlt_bridge_batch',
    device_id: 'dev_bridge_batch',
    initial_import_confirmed: true,
    local_main: base,
    local_head: base,
    server_device_ref: null,
    last_error_code: null
  });
  // The hinted capture under test merges the batch into one commit; whether a
  // whole-vault inventory is due is a different decision with its own tests.
  core.backgroundScanDecision = vi.fn(async () => ({ required: false, mode: 'none' }));
  core.scheduledInventoryDue = false;
  return base;
}

describe('bridge batch queue entry', () => {
  it('records paths, rename pairs, folder intents and trailers in one queue entry', async () => {
    const { root, core } = await fixture();
    await pairedWithBase(root, core);
    // The first reconcile establishes the baseline; only later empty folders
    // become intents.
    await core.queueLocalChanges({ directories_changed: true });
    await mkdir(join(root, 'Notes', 'Inbox'), { recursive: true });
    await writeFile(join(root, 'Notes', 'Inbox', 'Note.md'), '# Note\n');
    // The file is really moved on disk: only then is the pair provable.
    await rm(join(root, 'Notes', 'Old.md'));
    await writeFile(join(root, 'Notes', 'Inbox', 'Old.md'), '# Old\n');
    await mkdir(join(root, 'Projects', 'Archive'), { recursive: true });

    const result = await core.queueLocalChanges({
      paths: ['Notes/Inbox/Note.md'],
      rename_pairs: [{ source_path: 'Notes/Old.md', destination_path: 'Notes/Inbox/Old.md' }],
      directories_changed: true,
      commit_trailers: [
        { key: 'Obts-Origin', value: 'bridge batch' },
        { key: 'Obts-Batch', value: 'batch-0001' }
      ]
    });

    expect(result.status).toBe('queued_local');
    expect(result.rename_pairs).toBe(1);
    expect(result.commit_trailers).toBe(2);
    expect(result.directory_intents).toBeGreaterThan(0);

    const queue = await core.readQueue();
    expect(queue.status).toBe('queued_local');
    expect(queue.change_seq).toBeGreaterThanOrEqual(2);
    expect(queue.changed_paths).toEqual(
      expect.arrayContaining(['Notes/Inbox/Note.md', 'Notes/Old.md'])
    );
    expect(
      queue.pending_commit_trailers.map((trailer: any) => [trailer.key, trailer.value])
    ).toEqual([
      ['Obts-Origin', 'bridge batch'],
      ['Obts-Batch', 'batch-0001']
    ]);

    const directoryState = await core.readDirectoryState();
    // Only empty folders are directory intents: `Notes/Inbox` holds a file.
    expect(directoryState.pending_intents.map((intent: any) => intent.path)).toEqual(
      expect.arrayContaining(['Projects', 'Projects/Archive'])
    );

    const provenance = await core.readStaleProvenance();
    expect(provenance.rename_pairs.map((pair: any) => pair.source_path)).toContain('Notes/Old.md');
  });

  it('never lets an unrelated commit take the batch trailers', async () => {
    const { root, core } = await fixture();
    await pairedWithBase(root, core);
    await core.queueLocalChanges({
      paths: ['Notes/A.md'],
      commit_trailers: [{ key: 'Obts-Batch', value: 'batch-stale' }]
    });

    // Another cohort committing different paths must not take them, which is
    // what the stale-cohort commit does when it runs first.
    expect(await core.pendingCommitTrailers(['Other/B.md'], false)).toEqual([]);
    expect(await core.pendingCommitTrailers([], true)).toEqual([]);
    // The commit that captures the batch's path does.
    const taken = await core.pendingCommitTrailers(['Notes/A.md'], false);
    expect(taken.map((trailer: any) => trailer.value)).toEqual(['batch-stale']);
    const queue = await core.readQueue();
    expect(queue.pending_commit_trailers.map((trailer: any) => trailer.value)).toEqual([
      'batch-stale'
    ]);
  });

  it('scopes a folder-only batch trailer to the directory commit', async () => {
    const { root, core } = await fixture();
    await pairedWithBase(root, core);
    await core.queueLocalChanges({
      directories_changed: true,
      commit_trailers: [{ key: 'Obts-Batch', value: 'batch-folders' }]
    });
    expect(await core.pendingCommitTrailers(['Notes/A.md'], false)).toEqual([]);
    expect(
      (await core.pendingCommitTrailers([], true)).map((trailer: any) => trailer.value)
    ).toEqual(['batch-folders']);
  });

  it('keeps one commit for a whole batch and stamps its trailers once', async () => {
    const { root, core, gitdir } = await fixture();
    await pairedWithBase(root, core);
    const files = ['Notes/A.md', 'Notes/B.md', 'Notes/C.md'];
    for (const file of files) await writeFile(join(root, file), `# ${file}\n`);

    await core.queueLocalChanges({
      paths: files,
      commit_trailers: [
        { key: 'Obts-Origin', value: 'bridge batch' },
        { key: 'Obts-Batch', value: 'batch-0002' }
      ]
    });

    const before = await core.resolveRef('refs/heads/local');
    const captured = await core.captureHintedLocalChanges(await core.readQueue());
    expect(captured).not.toBeNull();
    expect(captured.base).toBe(before);

    // One commit for the whole batch, carrying every path and both trailers.
    const commits = await git.log({ fs, gitdir, ref: 'local', depth: 50 });
    expect(commits.length).toBe(2);
    const batchCommit = commits[0]!;
    expect(batchCommit.oid).toBe(captured.commit);
    expect(batchCommit.commit.message).toBe(
      'obts: local vault changes\n\nObts-Origin: bridge batch\nObts-Batch: batch-0002\n'
    );
    // Every batch path reaches the one commit.
    const rootTree = await git.readTree({ fs, gitdir, oid: batchCommit.commit.tree });
    const notesTree = rootTree.tree.find((entry: any) => entry.path === 'Notes');
    const notes = await git.readTree({ fs, gitdir, oid: notesTree!.oid });
    expect(notes.tree.map((entry: any) => entry.path)).toEqual(
      expect.arrayContaining(['A.md', 'B.md', 'C.md', 'Keep.md', 'Old.md'])
    );
    expect((await core.readQueue()).pending_commit_trailers).toEqual([]);

    // A later batch must not inherit the previous batch's trailers.
    await writeFile(join(root, 'Notes', 'D.md'), '# D\n');
    await core.writeState({
      ...(await core.readState()),
      local_main: captured.commit,
      local_head: captured.commit
    });
    await core.queueLocalChanges({
      paths: ['Notes/D.md'],
      commit_trailers: [{ key: 'Obts-Batch', value: 'batch-0003' }]
    });
    const later = await core.captureHintedLocalChanges(await core.readQueue());
    expect(later).not.toBeNull();
    const laterCommit = (await git.log({ fs, gitdir, ref: 'local', depth: 1 }))[0]!;
    expect(laterCommit.commit.message).toBe(
      'obts: local vault changes\n\nObts-Batch: batch-0003\n'
    );
    expect((await core.readQueue()).pending_commit_trailers).toEqual([]);
  });

  it('captures a bridge delete as an ordinary deletion and keeps the bytes in history', async () => {
    const { root, core, gitdir } = await fixture();
    const base = await pairedWithBase(root, core);
    // The bridge removes the file, then hints the path like any other change.
    await rm(join(root, 'Notes', 'Old.md'));
    await writeFile(join(root, 'Notes', 'A.md'), '# A\n');
    await core.queueLocalChanges({
      paths: ['Notes/Old.md', 'Notes/A.md'],
      commit_trailers: [{ key: 'Obts-Batch', value: 'batch-delete' }]
    });
    // Until it is captured, the deleted path is an uncaptured hint: this is
    // what the bridge reads to refuse a delete over a write not yet in history.
    expect((await core.readQueue()).changed_paths).toEqual(['Notes/A.md', 'Notes/Old.md']);

    // A deleted path is not the hinted fast path's work: the whole-vault
    // inventory captures it, and the batch trailers go with that one commit.
    expect(await core.captureHintedLocalChanges(await core.readQueue())).toBeNull();
    const localFiles = ['Notes/A.md', 'Notes/Keep.md', 'index.md'];
    const trailers = await core.pendingCommitTrailers(localFiles, false);
    expect(trailers.map((trailer: any) => trailer.value)).toEqual(['batch-delete']);
    const captured = await core.createLocalCommit(
      'obts: local vault changes\n\nObts-Batch: batch-delete\n',
      localFiles,
      { forcePaths: (await core.readQueue()).changed_paths }
    );
    expect(captured).toBeTruthy();

    const [commit] = await git.log({ fs, gitdir, ref: 'local', depth: 1 });
    expect(commit!.oid).toBe(captured);
    expect(commit!.commit.parent).toEqual([base]);
    const notesAt = async (oid: string) => {
      const rootTree = await git.readTree({ fs, gitdir, oid });
      const notes = rootTree.tree.find((entry: any) => entry.path === 'Notes');
      return (await git.readTree({ fs, gitdir, oid: notes!.oid })).tree.map((entry: any) => entry.path);
    };
    expect(await notesAt(commit!.commit.tree)).toEqual(['A.md', 'Keep.md']);
    // The parent still holds the deleted bytes, so history can restore them.
    const parent = await git.readCommit({ fs, gitdir, oid: base });
    expect(await notesAt(parent.commit.tree)).toContain('Old.md');
    const old = await git.readBlob({ fs, gitdir, oid: base, filepath: 'Notes/Old.md' });
    expect(Buffer.from(old.blob).toString('utf8')).toBe('# Old\n');
  });

  it('rejects a trailer that would break the commit message', async () => {
    const { root, core } = await fixture();
    await pairedWithBase(root, core);
    await expect(
      core.queueLocalChanges({
        paths: ['Notes/A.md'],
        commit_trailers: [{ key: 'Obts-Batch', value: 'two\nlines' }]
      })
    ).rejects.toThrow();
    expect((await core.readQueue()).pending_commit_trailers ?? []).toEqual([]);
  });

  it('queues a folder-only batch even though it carries no file hint', async () => {
    const { root, core } = await fixture();
    await pairedWithBase(root, core);
    await core.queueLocalChanges({ directories_changed: true });
    const settled = await core.readQueue();
    await core.writeQueue({ ...settled, status: 'idle', changed_paths: [], change_seq: settled.change_seq });

    await mkdir(join(root, 'Areas', 'Project'), { recursive: true });
    const result = await core.queueLocalChanges({ directories_changed: true });
    expect(result.paths).toBe(0);
    expect(result.directory_intents).toBeGreaterThan(0);
    const queue = await core.readQueue();
    expect(queue.status).toBe('queued_local');
    expect(queue.change_seq).toBeGreaterThan(settled.change_seq);
  });
});
