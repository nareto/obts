import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import git from 'isomorphic-git';
import { afterEach, describe, expect, it } from 'vitest';

import { ObtsPluginClient } from '../src/client/core.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))); });

const signature = {
  name: 'obts test',
  email: 'obts-test@example.invalid',
  timestamp: 1_700_000_000,
  timezoneOffset: 0
};

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'obts-ancestry-cost-'));
  roots.push(dir);
  const plugin = new ObtsPluginClient(dir, { serverUrl: 'http://127.0.0.1:1', deviceName: 'ancestry' });
  await plugin.initialize();
  const core = (plugin as unknown as { client: Record<string, any> }).client;
  const tree = await core.writeTreeFromEntries(new Map());
  const writeCommit = async (parents: string[], message: string, timestamp = signature.timestamp) =>
    await git.writeCommit({ fs: core.fs, dir: core.vaultDir, gitdir: core.gitdir,
      commit: { tree, parent: parents, author: signature, committer: { ...signature, timestamp }, message } });
  return { dir, core, writeCommit };
}

// Counts the commits isomorphic-git actually reads through the shared object
// cache. Only successful walks are memoized, so the counter is the cost of the
// query itself.
function countCommitReads(core: Record<string, any>): { reads: number } {
  const counter = { reads: 0 };
  const run = core.gitObjectCache.run.bind(core.gitObjectCache);
  core.gitObjectCache.run = async (command: (...args: any[]) => Promise<unknown>, args: Record<string, any>) => {
    if (command.name === 'readCommit') counter.reads += 1;
    return await run(command, args);
  };
  return counter;
}

// One commit per second, as real history records them: a parent is always
// older than its child, which is what keeps both ends of the walk in the same
// region of the history.
async function longHistory(length: number) {
  const { dir, core, writeCommit } = await fixture();
  const commits: string[] = [];
  for (let index = 0; index < length; index += 1) {
    commits.push(await writeCommit(index === 0 ? [] : [commits[index - 1]!], `commit ${index}\n`, signature.timestamp + index));
  }
  return { dir, core, commits };
}

describe('ancestry cost on a real repository', () => {
  it('agrees with isomorphic-git on every pair of a history with a merge and a divergent branch', async () => {
    const { core, writeCommit } = await fixture();
    const root = await writeCommit([], 'root\n');
    const main = await writeCommit([root], 'main\n');
    const mainTip = await writeCommit([main], 'main tip\n');
    const branch = await writeCommit([root], 'branch\n');
    const branchTip = await writeCommit([branch], 'branch tip\n');
    const merge = await writeCommit([mainTip, branchTip], 'merge\n');
    const afterMerge = await writeCommit([merge], 'after merge\n');
    const divergent = await writeCommit([root], 'divergent\n');
    const commits = [root, main, mainTip, branch, branchTip, merge, afterMerge, divergent];

    for (const ancestor of commits) {
      for (const descendant of commits) {
        const expected = ancestor === descendant || await git.isDescendent({
          fs: core.fs, dir: core.vaultDir, gitdir: core.gitdir, oid: descendant, ancestor, depth: -1
        });
        expect(await core.isAncestor(ancestor, descendant)).toBe(expected);
      }
    }
    expect(await core.isAncestor(divergent, afterMerge)).toBe(false);
    expect(await core.isAncestor(main, merge)).toBe(true);
    expect(await core.isAncestor(branchTip, branchTip)).toBe(true);
  });

  it('decides both directions of a long history in about the distance in commit reads', async () => {
    const length = 1500;
    const { core, commits } = await longHistory(length);
    const tip = commits[length - 1]!;
    const reads = countCommitReads(core);

    for (const distance of [1, 100]) {
      const older = commits[length - 1 - distance]!;
      // A walk keeps the commits it read, so each direction starts without them.
      core.gitObjectMemo.clear();
      // The old walk started at the descendant only, so this negative answer
      // cost every commit below the tip: length - 2 == 1498 from any distance.
      expect(await core.isAncestor(tip, older)).toBe(false);
      const forward = reads.reads;
      reads.reads = 0;
      core.gitObjectMemo.clear();
      expect(await core.isAncestor(older, tip)).toBe(true);
      const backward = reads.reads;
      reads.reads = 0;

      expect(forward).toBeLessThanOrEqual(distance + 3);
      expect(backward).toBeLessThanOrEqual(distance + 3);
    }
  });

  it('keeps the cursor guard bounded when the write advances the cursors by one commit', async () => {
    const { dir, core, commits } = await longHistory(1500);
    const parent = commits[commits.length - 2]!;
    const tip = commits[commits.length - 1]!;
    const state = Object.assign({}, await core.readState(), {
      vault_id: 'vault-ancestry',
      device_id: 'device-ancestry',
      local_main: parent,
      local_head: parent,
      server_device_ref: parent,
      initial_import_confirmed: true,
      status_label: 'Synced',
      last_error_code: null,
      updated_at: '2026-01-01T00:00:00.000Z'
    });
    await writeFile(join(dir, '.obts', 'state.json'), JSON.stringify(state));
    const reads = countCommitReads(core);

    await core.writeState(Object.assign({}, state, {
      local_main: tip,
      local_head: tip,
      server_device_ref: tip,
      updated_at: '2026-01-01T00:01:00.000Z'
    }));

    const written = await core.readState();
    expect(written).toMatchObject({ local_main: tip, local_head: tip, server_device_ref: tip });
    expect(reads.reads).toBeLessThanOrEqual(16);
  });
});

// OBTS-PER-OWN-001: a busy day puts thousands of commits between a path's last
// plugin write and main. A fold runs at the start of an interrupted apply's
// recovery, before anything is saved, so its walks must not multiply with the
// number of older entries.
describe('last plugin write record on a long history', () => {
  async function record(localMain: number) {
    const { dir, core, commits } = await longHistory(600);
    await writeFile(join(dir, '.obts', 'state.json'), JSON.stringify(Object.assign({}, await core.readState(), {
      vault_id: 'vault-ancestry', device_id: 'device-ancestry', local_main: commits[localMain], local_head: commits[localMain]
    })));
    const at = (index: number) => commits[index]!;
    const saved = { horizons: [], obligations: {}, intent: null, held_proposals: [], rename_pairs: [], own_captures: [],
      last_write_epoch: at(0), last_writes: {} as Record<string, string> };
    return { core, at, saved, reads: countCommitReads(core) };
  }

  it('records the apply in progress without walking down to the older entries', async () => {
    const { core, at, saved, reads } = await record(596);
    const paths = Array.from({ length: 20 }, (_unused, index) => `n${index}.md`);
    saved.last_writes = Object.fromEntries(paths.map((p, index) => [p, at(index * 10)]));
    await core.recordLastPluginWrites(saved, at(599), paths);
    expect(new Set(Object.values(saved.last_writes))).toEqual(new Set([at(599)]));
    expect(reads.reads).toBeLessThanOrEqual(8);
  });

  it('keeps a newer entry when a finished apply is recorded again, and when its place in the history cannot be read', async () => {
    for (const unreadable of [false, true]) {
      const { core, at, saved } = await record(590);
      saved.last_writes = { 'newer.md': at(580), 'older.md': at(560) };
      const proven = core.provenAncestry.bind(core);
      if (unreadable) core.provenAncestry = async (ancestor: string, descendant: string) => {
        if (descendant === at(590)) throw new Error('read failed');
        return await proven(ancestor, descendant);
      };
      await core.recordLastPluginWrites(saved, at(570), ['newer.md', 'older.md', 'new.md']);
      expect(saved.last_writes).toEqual({ 'newer.md': at(580), 'older.md': at(570), 'new.md': at(570) });
    }
  });

  it('compares for a rebuild, which can follow an abandoned apply of a newer target', async () => {
    const { core, at, saved } = await record(560);
    saved.last_writes = { 'newer.md': at(580), 'older.md': at(550) };
    await core.recordLastPluginWrites(saved, at(570), ['newer.md', 'older.md'], true);
    expect(saved.last_writes).toEqual({ 'newer.md': at(580), 'older.md': at(570) });
  });

  it('prunes the entries of many applies while it reads each commit once', async () => {
    const { core, at, saved, reads } = await record(598);
    Object.assign(saved, { obligations: { 'held.md': { base: at(400), generation: 0, signature: 'absent' } } });
    saved.last_writes = Object.fromEntries(Array.from({ length: 300 }, (_unused, index) => [`n${index}.md`, at(1 + index * 2 % 596)]));
    const newer = new Set(Array.from({ length: 199 }, (_unused, index) => at(401 + index)));
    const kept = Object.entries(saved.last_writes).filter(([, commit]) => newer.has(commit));
    await core.pruneLastPluginWrites(saved);
    expect(saved.last_write_epoch).toBe(at(400));
    expect(saved.last_writes).toEqual(Object.fromEntries(kept));
    expect(kept.length).toBeGreaterThan(50);
    expect(reads.reads).toBeLessThanOrEqual(610);
  });
});
