import { describe, expect, it } from 'vitest';

import {
  commitOrigin,
  commitOriginEvent,
  type CommitOriginEvent,
  findBatchCommit,
  parseCommitTrailers
} from '../src/server/commitProvenance.js';
import { EMPTY_TREE_OID, REVERT_CHOICES, revertChoiceRejection, revertConflictRecord, revertDirectoryIntents, revertDirectoryOutcomes, revertReviewFingerprint, shortSha } from '../src/server/revertCandidate.js';

const main = 'a'.repeat(40);
const previous = 'b'.repeat(40);
const device = { device_id: 'dev_synthetic', device_name: 'Studio laptop' };

describe('OBTS-SYNC-REVERT-001 commit provenance', () => {
  it('reads the optional author-supplied provenance trailers', () => {
    expect(parseCommitTrailers('body\nObts-Origin: Bridge batch\nObts-Batch: batch-2026-01-02a\n')).toEqual({
      origin: 'Bridge batch',
      batch: 'batch-2026-01-02a'
    });
    expect(parseCommitTrailers('merge_sequence=4\nbase=' + previous)).toEqual({ origin: null, batch: null });
    expect(parseCommitTrailers('Obts-Origin:   \n')).toEqual({ origin: null, batch: null });
    expect(parseCommitTrailers('Obts-Batch: two words\n')).toEqual({ origin: null, batch: null });
  });

  it('derives origin from trailers first, then the retained event, then the server author', () => {
    const cases: Array<[string, string, CommitOriginEvent | null, string]> = [
      ['obts: anything', `revert_of=${main}\nrevert_kind=use_device`, null, 'revert'],
      ['obts: resolve conflict conf_1', 'conflict_id=conf_1\n resolution=use_device', null, 'conflict_resolution'],
      ['obts: restore Areas/Project.md', `source_commit=${main}\npath=Areas/Project.md`, null, 'restore'],
      ['obts: repair file names', 'name_rule_version=1', null, 'name_repair'],
      ['obts: update vault sync settings', 'root_ignore_oid=null', null, 'sync_settings'],
      ['obts: merge device changes', `merge_sequence=4\nbase=${previous}\ndevice_id=dev_synthetic`, null, 'device'],
      ['a device subject', 'nothing structured', commitOriginEvent({ decision: 'merged' }, 'dev_synthetic'), 'device'],
      ['resolved by the dashboard', '', commitOriginEvent({ decision: 'resolved' }, null), 'conflict_resolution'],
      ['restored a note', '', commitOriginEvent({ decision: 'note_restored' }, null), 'restore'],
      ['a revert', '', commitOriginEvent({ decision: 'reverted' }, null), 'revert'],
      ['renamed files', '', commitOriginEvent({ name_repair: true }, null), 'name_repair'],
      ['settings', '', commitOriginEvent({ settings_updated: true }, null), 'sync_settings'],
      ['an author-only merge commit', '', null, 'merge']
    ];
    for (const [subject, body, event, kind] of cases) {
      const origin = commitOrigin({ subject, body, author_name: 'obts-merge', device, event });
      expect(origin.kind, subject).toBe(kind);
    }
    const byAuthor = (author: string) => commitOrigin({ subject: 'x', body: '', author_name: author }).kind;
    expect(byAuthor('obts-revert')).toBe('revert');
    expect(byAuthor('obts-history')).toBe('restore');
    expect(byAuthor('obts-resolution')).toBe('conflict_resolution');
    expect(byAuthor('obts-name-repair')).toBe('name_repair');
    expect(byAuthor('obts-settings')).toBe('sync_settings');

    // The merge author is only a fallback: an explicit trailer wins.
    expect(commitOrigin({ subject: 'obts: restore x', body: 'source_commit=' + main, author_name: 'obts-merge' }).kind).toBe('restore');
  });

  it('names a device commit and surfaces its trailers, and stays honest about an unknown author', () => {
    const origin = commitOrigin({
      subject: 'obts: merge device changes',
      body: `device_id=dev_synthetic\nObts-Origin: Bridge batch\nObts-Batch: batch-9`,
      author_name: 'obts-merge',
      device
    });
    expect(origin).toEqual({
      kind: 'device',
      label: 'Device: Studio laptop',
      device_id: 'dev_synthetic',
      device_name: 'Studio laptop',
      trailer_origin: 'Bridge batch',
      batch: 'batch-9'
    });
    expect(commitOrigin({ subject: 'hand-made change', body: '', author_name: 'Somebody' })).toEqual({
      kind: 'unknown',
      label: 'Somebody'
    });
    expect(commitOrigin({ subject: 'hand-made change', body: 'Obts-Origin: Wingman', author_name: '' })).toEqual({
      kind: 'unknown',
      label: 'Wingman',
      trailer_origin: 'Wingman'
    });
  });

  it('finds the newest commit carrying a batch trailer', () => {
    const commits = [
      { commit: 'c1', body: 'no trailers' },
      { commit: 'c2', body: 'Obts-Batch: batch-2' },
      { commit: 'c3', body: 'Obts-Batch: batch-2' }
    ];
    expect(findBatchCommit(commits, 'batch-2')?.commit).toBe('c2');
    expect(findBatchCommit(commits, 'batch-3')).toBeNull();
  });
});

describe('OBTS-SYNC-REVERT-001 revert candidate model', () => {
  const target = {
    vault_id: 'vlt_synthetic',
    sha: 'c'.repeat(40),
    first_parent: previous,
    before_tree: previous,
    subject: 'obts: merge device changes',
    committed_at: '2026-01-02T03:04:05.000Z',
    changed_file_count: 2,
    affected_paths: ['Areas/Old.md', 'Areas/Project.md']
  };

  it('expresses the revert as a three-way merge in the conflict record slots', () => {
    const record = revertConflictRecord(target, main);
    expect(record).toMatchObject({
      conflict_id: `revert-${target.sha}`,
      vault_id: target.vault_id,
      status: 'open',
      base_commit: target.sha,
      current_main: main,
      expected_main: main,
      device_commit: previous,
      affected_paths: target.affected_paths,
      affected_path_count: 2,
      conflict_kind: 'content'
    });
    // A root commit has no first parent, so its pre-commit side is the empty tree.
    const root = revertConflictRecord({ ...target, first_parent: null, before_tree: EMPTY_TREE_OID }, main);
    expect(root.device_commit).toBe(EMPTY_TREE_OID);
  });

  it('inverts recorded directory intents and back again', () => {
    const outcomes = revertDirectoryOutcomes([
      { op: 'create', path: 'Areas/Project' },
      { op: 'delete', path: 'Notes/Archive' }
    ]);
    expect(outcomes).toEqual([
      { root: 'Areas/Project', action: 'remove' },
      { root: 'Notes/Archive', action: 'recreate' }
    ]);
    expect(revertDirectoryIntents(outcomes)).toEqual([
      { op: 'delete', path: 'Areas/Project' },
      { op: 'create', path: 'Notes/Archive' }
    ]);
    // The last intent for a root wins, matching how the ledger applies them in order.
    expect(revertDirectoryOutcomes([
      { op: 'create', path: 'Areas/Project' },
      { op: 'delete', path: 'Areas/Project' }
    ])).toEqual([{ root: 'Areas/Project', action: 'recreate' }]);
    expect(revertDirectoryOutcomes([])).toEqual([]);
  });

  it('binds the reviewed decision to the commit, main, tree and directory outcomes', () => {
    const base = { sha: target.sha, expected_main: main, tree: 'd'.repeat(40), directory_outcomes: [] };
    const fingerprint = revertReviewFingerprint(base);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(revertReviewFingerprint(base)).toBe(fingerprint);
    expect(revertReviewFingerprint({ ...base, tree: 'e'.repeat(40) })).not.toBe(fingerprint);
    expect(revertReviewFingerprint({ ...base, expected_main: previous })).not.toBe(fingerprint);
    expect(revertReviewFingerprint({
      ...base,
      directory_outcomes: [{ root: 'Areas/Project', action: 'remove' }]
    })).not.toBe(fingerprint);
  });

  it('offers only the choices a historical second side can mean', () => {
    expect(REVERT_CHOICES).toEqual(['keep_server', 'use_device', 'manual']);
    for (const choice of REVERT_CHOICES) expect(revertChoiceRejection(choice)).toBeNull();
    expect(revertChoiceRejection('per_file')).toBeNull();
    expect(revertChoiceRejection('keep_both_files')).toContain('keep both copies');
    expect(revertChoiceRejection('insert_both_blocks')).toContain('insert both blocks');
    expect(revertChoiceRejection('something_else')).toBe('Unsupported revert decision.');
  });

  it('labels a revert by the commit it reverts', () => {
    expect(shortSha(target.sha)).toBe('cccccccccccc');
  });
});
