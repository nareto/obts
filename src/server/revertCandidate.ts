import { createHash } from 'node:crypto';

import type {
  CommitDirectoryOutcome,
  ConflictRecord,
  ConflictResolutionKind,
  DirectoryIntent
} from '../shared/types.js';

/**
 * Git's canonical empty tree. A root commit has no first parent, so the "before" side of reverting it is the
 * tree without any content; Git addresses that tree by this fixed object id.
 */
export const EMPTY_TREE_OID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** The decisions a revert review accepts: keep current, restore the pre-commit bytes, or edit them. */
export const REVERT_CHOICES: ConflictResolutionKind[] = ['keep_server', 'use_device', 'manual'];

const REVERT_REVIEW_POLICY_VERSION = 'phase2.commit-revert.v1';

export type RevertTarget = {
  vault_id: string;
  sha: string;
  /** The commit's first parent, or null for a root commit. */
  first_parent: string | null;
  /** Commit or tree whose bytes are the pre-commit content; the empty tree for a root commit. */
  before_tree: string;
  subject: string;
  committed_at: string;
  /** Number of entries the commit's diff reports; a rename is one entry and two affected paths. */
  changed_file_count: number;
  /** Both endpoints of every path the commit changed, sorted. */
  affected_paths: string[];
};

export function shortSha(sha: string): string {
  return sha.slice(0, 12);
}

export function revertRootCommit(target: Pick<RevertTarget, 'first_parent'>): boolean {
  return target.first_parent === null;
}

/**
 * Reverting `C` is a three-way merge with the commit being reverted as the merge base, current main as "ours",
 * and `C`'s first parent as "theirs". The conflict record is the carrier for that merge, so the same candidate
 * builder that resolves conflicts builds the reverted tree: `base_content` is the commit itself,
 * `server_content` is current main, and `device_content` is the pre-commit bytes.
 */
export function revertConflictRecord(target: RevertTarget, reviewedMain: string): ConflictRecord {
  return {
    conflict_id: `revert-${target.sha}`,
    vault_id: target.vault_id,
    // No device authored the second side; provenance is the reverted commit's parent.
    device_id: '',
    status: 'open',
    base_commit: target.sha,
    current_main: reviewedMain,
    device_commit: target.before_tree,
    expected_main: reviewedMain,
    affected_paths: [...target.affected_paths],
    affected_path_count: target.affected_paths.length,
    merge_sequence: 0,
    merge_policy_version: REVERT_REVIEW_POLICY_VERSION,
    conflict_kind: 'content',
    validator_results: { reason: 'commit_revert' },
    validator_summary: {},
    created_at: target.committed_at
  };
}

/**
 * The reviewed decision identity: it changes with the reverted commit, the main the review was built on, the
 * exact candidate tree, and the directory outcomes that tree cannot express.
 */
export function revertReviewFingerprint(input: {
  sha: string;
  expected_main: string;
  tree: string;
  directory_outcomes: CommitDirectoryOutcome[];
}): string {
  return createHash('sha256').update(JSON.stringify([
    input.sha,
    input.expected_main,
    input.tree,
    input.directory_outcomes.map((outcome) => [outcome.root, outcome.action])
  ])).digest('hex');
}

/**
 * A commit's retained `main_advanced` event carries the directory intents that accompanied it. Reverting those
 * folders means the inverse intent: folders the commit created go away, folders it deleted come back.
 */
export function revertDirectoryOutcomes(intents: ReadonlyArray<DirectoryIntent>): CommitDirectoryOutcome[] {
  const outcomes: CommitDirectoryOutcome[] = [];
  for (const intent of intents) {
    const action = intent.op === 'create' ? 'remove' as const : 'recreate' as const;
    const existing = outcomes.findIndex((outcome) => outcome.root === intent.path);
    if (existing === -1) {
      outcomes.push({ root: intent.path, action });
      continue;
    }
    // The last intent for one root wins, matching how the intents are applied in order.
    outcomes[existing] = { root: intent.path, action };
  }
  return outcomes.sort((left, right) => left.root.localeCompare(right.root));
}

/** The ledger intents that realize the reviewed directory outcomes on the reverted tree. */
export function revertDirectoryIntents(outcomes: ReadonlyArray<CommitDirectoryOutcome>): DirectoryIntent[] {
  return outcomes.map((outcome) => ({
    op: outcome.action === 'remove' ? 'delete' as const : 'create' as const,
    path: outcome.root
  }));
}

/** `keep_both_files` and `insert_both_blocks` presuppose a second author; a historical tree has none. */
export function revertChoiceRejection(choice: string): string | null {
  if (choice === 'keep_both_files') return 'Reverting cannot keep both copies; choose keep current, revert, or line by line.';
  if (choice === 'insert_both_blocks') return 'Reverting cannot insert both blocks; choose keep current, revert, or line by line.';
  if (choice !== 'keep_server' && choice !== 'use_device' && choice !== 'manual' && choice !== 'per_file') {
    return 'Unsupported revert decision.';
  }
  return null;
}
