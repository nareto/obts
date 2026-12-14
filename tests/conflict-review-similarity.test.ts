import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createServerConfig, ensureServerDirectories } from '../src/server/config.js';
import { GitService } from '../src/server/gitService.js';
import type { MetadataStore } from '../src/server/metadataStore.js';
import { SyncService, __syncServiceTestInternals } from '../src/server/syncService.js';
import type { ConflictRecord, ConflictReviewPath } from '../src/shared/types.js';

const SIMILAR_RENAME_MAX_BYTES = 256 * 1024;
const VAULT_ID = 'vlt_conflict_review_similarity';
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid'
};

type DiffEntry = { status: string; path: string; oldPath?: string };

type OracleRenamePair = { basePath: string; targetPath: string; confidence: string };
type OracleAction = {
  kind: 'add' | 'edit' | 'delete' | 'rename';
  basePath: string | null;
  targetPath: string | null;
  baseOid: string | null;
  targetOid: string | null;
  renameConfidence: string | null;
};
type OracleSummary = {
  actions: OracleAction[];
  byBasePath: Map<string, OracleAction>;
  addsByPath: Map<string, OracleAction>;
  renameCandidatesByBasePath: Map<string, Set<string>>;
};

function referenceRecordRenameCandidate(candidates: Map<string, Set<string>>, basePath: string, targetPath: string): void {
  const paths = candidates.get(basePath) ?? new Set<string>();
  paths.add(targetPath);
  candidates.set(basePath, paths);
}

function referenceGroupPathsByOid(paths: Set<string>, oidByPath: Map<string, string>): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const path of paths) {
    const oid = oidByPath.get(path);
    if (!oid) {
      continue;
    }
    const group = groups.get(oid) ?? [];
    group.push(path);
    groups.set(oid, group);
  }
  return groups;
}

function referenceSameRenameExtension(left: string, right: string): boolean {
  return posix.extname(left).toLocaleLowerCase() === posix.extname(right).toLocaleLowerCase();
}

function referenceSimilarityText(blob: Buffer): string | null {
  if (blob.length > SIMILAR_RENAME_MAX_BYTES || blob.includes(0)) {
    return null;
  }
  const text = blob.toString('utf8');
  return text.includes('\uFFFD') ? null : text;
}

function referenceSimilarityTokens(text: string): string[] {
  const normalized = text.toLocaleLowerCase().replace(/\s+/gu, ' ').trim();
  if (!normalized) {
    return [];
  }
  const words = normalized.match(/[\p{L}\p{N}_-]+/gu) ?? [];
  if (words.length >= 8) {
    return words;
  }
  const chars = [...normalized];
  if (chars.length <= 3) {
    return [normalized];
  }
  const grams: string[] = [];
  for (let index = 0; index <= chars.length - 3; index += 1) {
    grams.push(chars.slice(index, index + 3).join(''));
  }
  return grams;
}

function referenceContentSimilarity(left: Buffer, right: Buffer): number {
  const leftText = referenceSimilarityText(left);
  const rightText = referenceSimilarityText(right);
  if (leftText === null || rightText === null) {
    return 0;
  }
  if (leftText === rightText) {
    return 1;
  }
  const leftTokens = referenceSimilarityTokens(leftText);
  const rightTokens = referenceSimilarityTokens(rightText);
  if (leftTokens.length === 0 || rightTokens.length === 0) {
    return 0;
  }
  const counts = new Map<string, number>();
  for (const token of leftTokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  let intersection = 0;
  for (const token of rightTokens) {
    const count = counts.get(token) ?? 0;
    if (count > 0) {
      intersection += 1;
      counts.set(token, count - 1);
    }
  }
  return (2 * intersection) / (leftTokens.length + rightTokens.length);
}

function referenceInferExactRenamePairs(
  deletePaths: Set<string>,
  addPaths: Set<string>,
  baseBlobs: Map<string, string>,
  targetBlobs: Map<string, string>,
  renameCandidatesByBasePath: Map<string, Set<string>>
): OracleRenamePair[] {
  const deletesByOid = referenceGroupPathsByOid(deletePaths, baseBlobs);
  const addsByOid = referenceGroupPathsByOid(addPaths, targetBlobs);
  const pairs: OracleRenamePair[] = [];
  for (const [oid, deleted] of deletesByOid) {
    const added = addsByOid.get(oid) ?? [];
    for (const basePath of deleted) {
      for (const targetPath of added) {
        referenceRecordRenameCandidate(renameCandidatesByBasePath, basePath, targetPath);
      }
    }
    if (deleted.length === 1 && added.length === 1) {
      pairs.push({ basePath: deleted[0]!, targetPath: added[0]!, confidence: 'exact_blob' });
    }
  }
  return pairs;
}

async function referenceInferSimilarRenamePairs(input: {
  baseCommit: string;
  targetCommit: string;
  deletePaths: Set<string>;
  addPaths: Set<string>;
  readBlob: (commit: string, path: string) => Promise<Buffer | null>;
  renameCandidatesByBasePath: Map<string, Set<string>>;
}): Promise<OracleRenamePair[]> {
  const candidatesByBase = new Map<string, Array<{ targetPath: string; score: number }>>();
  const candidatesByTarget = new Map<string, string[]>();
  const baseBlobCache = new Map<string, Buffer | null>();
  const targetBlobCache = new Map<string, Buffer | null>();
  const readBase = async (path: string): Promise<Buffer | null> => {
    if (!baseBlobCache.has(path)) {
      baseBlobCache.set(path, await input.readBlob(input.baseCommit, path));
    }
    return baseBlobCache.get(path) ?? null;
  };
  const readTarget = async (path: string): Promise<Buffer | null> => {
    if (!targetBlobCache.has(path)) {
      targetBlobCache.set(path, await input.readBlob(input.targetCommit, path));
    }
    return targetBlobCache.get(path) ?? null;
  };
  for (const basePath of input.deletePaths) {
    for (const targetPath of input.addPaths) {
      if (!referenceSameRenameExtension(basePath, targetPath)) {
        continue;
      }
      const baseBlob = await readBase(basePath);
      const targetBlob = await readTarget(targetPath);
      const score = baseBlob && targetBlob ? referenceContentSimilarity(baseBlob, targetBlob) : 0;
      if (score < 0.72) {
        continue;
      }
      referenceRecordRenameCandidate(input.renameCandidatesByBasePath, basePath, targetPath);
      const baseCandidates = candidatesByBase.get(basePath) ?? [];
      baseCandidates.push({ targetPath, score });
      candidatesByBase.set(basePath, baseCandidates);
      const targetCandidates = candidatesByTarget.get(targetPath) ?? [];
      targetCandidates.push(basePath);
      candidatesByTarget.set(targetPath, targetCandidates);
    }
  }
  const pairs: OracleRenamePair[] = [];
  for (const [basePath, candidates] of candidatesByBase) {
    if (candidates.length !== 1) {
      continue;
    }
    const targetPath = candidates[0]!.targetPath;
    if ((candidatesByTarget.get(targetPath) ?? []).length === 1) {
      pairs.push({ basePath, targetPath, confidence: 'similar_content' });
    }
  }
  return pairs;
}

async function referenceSummarizeStructuralChanges(input: {
  baseCommit: string;
  targetCommit: string;
  changes: DiffEntry[];
  baseBlobs: Map<string, string>;
  targetBlobs: Map<string, string>;
  readBlob: (commit: string, path: string) => Promise<Buffer | null>;
}): Promise<OracleSummary> {
  const explicitRenames: OracleRenamePair[] = [];
  const deletePaths = new Set<string>();
  const addPaths = new Set<string>();
  const editPaths = new Set<string>();
  const renameCandidatesByBasePath = new Map<string, Set<string>>();
  for (const entry of input.changes) {
    const status = entry.status[0] ?? '';
    if (entry.status.startsWith('R') && entry.oldPath && entry.oldPath !== entry.path) {
      explicitRenames.push({ basePath: entry.oldPath, targetPath: entry.path, confidence: 'git' });
      referenceRecordRenameCandidate(renameCandidatesByBasePath, entry.oldPath, entry.path);
      continue;
    }
    if (status === 'D') {
      deletePaths.add(entry.path);
      continue;
    }
    if (status === 'A' || status === 'C') {
      addPaths.add(entry.path);
      continue;
    }
    if (input.baseBlobs.has(entry.path) && input.targetBlobs.has(entry.path)) {
      editPaths.add(entry.path);
    } else if (input.baseBlobs.has(entry.path)) {
      deletePaths.add(entry.path);
    } else if (input.targetBlobs.has(entry.path)) {
      addPaths.add(entry.path);
    }
  }
  const exactRenames = referenceInferExactRenamePairs(
    deletePaths,
    addPaths,
    input.baseBlobs,
    input.targetBlobs,
    renameCandidatesByBasePath
  );
  for (const pair of exactRenames) {
    deletePaths.delete(pair.basePath);
    addPaths.delete(pair.targetPath);
  }
  const similarRenames = await referenceInferSimilarRenamePairs({
    baseCommit: input.baseCommit,
    targetCommit: input.targetCommit,
    deletePaths,
    addPaths,
    readBlob: input.readBlob,
    renameCandidatesByBasePath
  });
  for (const pair of similarRenames) {
    deletePaths.delete(pair.basePath);
    addPaths.delete(pair.targetPath);
  }
  const actions: OracleAction[] = [];
  const byBasePath = new Map<string, OracleAction>();
  const addsByPath = new Map<string, OracleAction>();
  const addAction = (action: OracleAction): void => {
    actions.push(action);
    if (action.basePath !== null) {
      byBasePath.set(action.basePath, action);
    }
    if (action.kind === 'add' && action.targetPath !== null) {
      addsByPath.set(action.targetPath, action);
    }
  };
  for (const pair of [...explicitRenames, ...exactRenames, ...similarRenames]) {
    addAction({
      kind: 'rename',
      basePath: pair.basePath,
      targetPath: pair.targetPath,
      baseOid: input.baseBlobs.get(pair.basePath) ?? null,
      targetOid: input.targetBlobs.get(pair.targetPath) ?? null,
      renameConfidence: pair.confidence
    });
  }
  for (const path of [...editPaths].sort()) {
    addAction({
      kind: 'edit',
      basePath: path,
      targetPath: path,
      baseOid: input.baseBlobs.get(path) ?? null,
      targetOid: input.targetBlobs.get(path) ?? null,
      renameConfidence: null
    });
  }
  for (const path of [...deletePaths].sort()) {
    addAction({
      kind: 'delete',
      basePath: path,
      targetPath: null,
      baseOid: input.baseBlobs.get(path) ?? null,
      targetOid: null,
      renameConfidence: null
    });
  }
  for (const path of [...addPaths].sort()) {
    addAction({
      kind: 'add',
      basePath: null,
      targetPath: path,
      baseOid: null,
      targetOid: input.targetBlobs.get(path) ?? null,
      renameConfidence: null
    });
  }
  return { actions, byBasePath, addsByPath, renameCandidatesByBasePath };
}

type SummaryShape = {
  actions: readonly unknown[];
  byBasePath: ReadonlyMap<string, unknown>;
  addsByPath: ReadonlyMap<string, unknown>;
  renameCandidatesByBasePath: ReadonlyMap<string, ReadonlySet<string>>;
};

function canonicalSummary(summary: SummaryShape) {
  return {
    actions: summary.actions,
    byBasePath: [...summary.byBasePath],
    addsByPath: [...summary.addsByPath],
    renameCandidatesByBasePath: [...summary.renameCandidatesByBasePath].map(([basePath, targets]) => [basePath, [...targets]])
  };
}

type Scenario = {
  changes: DiffEntry[];
  baseBlobs: Map<string, string>;
  targetBlobs: Map<string, string>;
  blobs: Map<string, Buffer>;
};

function scenarioBuilder() {
  const scenario: Scenario = {
    changes: [],
    baseBlobs: new Map(),
    targetBlobs: new Map(),
    blobs: new Map()
  };
  const blob = (content: Buffer | string): Buffer => Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const addBase = (path: string, oid: string, content?: Buffer | string): void => {
    scenario.changes.push({ status: 'D', path });
    scenario.baseBlobs.set(path, oid);
    if (content !== undefined) scenario.blobs.set(oid, blob(content));
  };
  const addTarget = (path: string, oid: string, content?: Buffer | string): void => {
    scenario.changes.push({ status: 'A', path });
    scenario.targetBlobs.set(path, oid);
    if (content !== undefined) scenario.blobs.set(oid, blob(content));
  };
  const addMissingBase = (path: string): void => {
    scenario.changes.push({ status: 'D', path });
  };
  const addMissingTarget = (path: string): void => {
    scenario.changes.push({ status: 'A', path });
  };
  const edit = (path: string, baseContent: string, targetContent: string): void => {
    scenario.changes.push({ status: 'M', path });
    scenario.baseBlobs.set(path, `edit-base:${path}`);
    scenario.targetBlobs.set(path, `edit-target:${path}`);
    scenario.blobs.set(`edit-base:${path}`, Buffer.from(baseContent, 'utf8'));
    scenario.blobs.set(`edit-target:${path}`, Buffer.from(targetContent, 'utf8'));
  };
  const explicitRename = (oldPath: string, newPath: string, content: string): void => {
    scenario.changes.push({ status: 'R100', oldPath, path: newPath });
    scenario.baseBlobs.set(oldPath, `rename-base:${oldPath}`);
    scenario.targetBlobs.set(newPath, `rename-target:${newPath}`);
    scenario.blobs.set(`rename-base:${oldPath}`, Buffer.from(content, 'utf8'));
    scenario.blobs.set(`rename-target:${newPath}`, Buffer.from(content, 'utf8'));
  };
  return { scenario, addBase, addTarget, addMissingBase, addMissingTarget, edit, explicitRename };
}

async function runBoth(scenario: Scenario) {
  const reference = await referenceSummarizeStructuralChanges({
    baseCommit: 'base',
    targetCommit: 'target',
    changes: scenario.changes,
    baseBlobs: scenario.baseBlobs,
    targetBlobs: scenario.targetBlobs,
    readBlob: async (commit, path) => {
      const oid = (commit === 'base' ? scenario.baseBlobs : scenario.targetBlobs).get(path);
      return oid === undefined ? null : scenario.blobs.get(oid) ?? null;
    }
  });
  const bulkCalls: string[][] = [];
  const actual = await __syncServiceTestInternals.summarizeStructuralChanges({
    changes: scenario.changes,
    baseBlobs: scenario.baseBlobs,
    targetBlobs: scenario.targetBlobs,
    readBlobsByOid: async (oids) => {
      bulkCalls.push(oids);
      return new Map(oids.flatMap((oid) => {
        const content = scenario.blobs.get(oid);
        return content === undefined ? [] : [[oid, content] as [string, Buffer]];
      }));
    }
  });
  expect(canonicalSummary(actual)).toEqual(canonicalSummary(reference));
  expect(bulkCalls.length).toBeLessThanOrEqual(1);
  return { actual, bulkCalls };
}

function tokens(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}${index}`);
}

const oversizeBlob = Buffer.alloc(SIMILAR_RENAME_MAX_BYTES + 1, 0x61);

function edgeScenario(): Scenario {
  const { scenario, addBase, addTarget, addMissingBase, addMissingTarget, edit, explicitRename } = scenarioBuilder();

  const identical = tokens('same', 10);
  addBase('same.md', 'oid:same-base', identical.join(' '));
  addTarget('same-copy.md', 'oid:same-target', identical.join(' '));

  addBase('empty-source.md', 'oid:empty-base', '');
  addTarget('empty-target.md', 'oid:empty-target', '');
  addTarget('nonempty.md', 'oid:nonempty', tokens('ne', 10).join(' '));

  addBase('short-source.md', 'oid:short-base', 'hello world');
  addTarget('short-target.md', 'oid:short-target', 'hello worlds');
  addBase('tiny-source.md', 'oid:tiny-base', 'ab');
  addTarget('tiny-target.md', 'oid:tiny-target', 'abc');

  addBase('nul-source.md', 'oid:nul-base', Buffer.from(`${tokens('nul', 10).join(' ')}\u0000tail`));
  addTarget('nul-target.md', 'oid:nul-target', Buffer.from(`${tokens('nul', 10).join(' ')}\u0000tail`));
  const invalidUtf8 = Buffer.from([0x61, 0x62, 0xc3, 0x28, 0x63, 0x20, 0x64, 0x65]);
  addBase('invalid-source.md', 'oid:invalid-base', invalidUtf8);
  addTarget('invalid-target.md', 'oid:invalid-target', invalidUtf8);
  addBase('oversize-source.md', 'oid:oversize-base', oversizeBlob);
  addTarget('oversize-target.md', 'oid:oversize-target', oversizeBlob);

  const extText = tokens('ext', 10).join(' ');
  addBase('ext-source.md', 'oid:ext-base', extText);
  addTarget('ext-target.txt', 'oid:ext-target', extText);
  addBase('case-source.md', 'oid:case-base', tokens('case', 10).join(' '));
  addTarget('case-target.MD', 'oid:case-target', tokens('case', 10).join(' '));

  const thresholdWords = tokens('th', 25);
  addBase('threshold-a.md', 'oid:threshold-a', thresholdWords.join(' '));
  addTarget('threshold-b.md', 'oid:threshold-b', [...thresholdWords.slice(0, 18), ...tokens('tx', 7)].join(' '));
  const belowWords = tokens('bl', 25);
  addBase('below-a.md', 'oid:below-a', belowWords.join(' '));
  addTarget('below-b.md', 'oid:below-b', [...belowWords.slice(0, 17), ...tokens('bx', 8)].join(' '));
  const lateWords = tokens('late', 100);
  addBase('late-a.md', 'oid:late-a', lateWords.join(' '));
  addTarget('late-b.md', 'oid:late-b', [...lateWords.slice(0, 72), ...tokens('lx', 28)].join(' '));
  addBase('late-below-a.md', 'oid:late-below-a', tokens('lb', 100).join(' '));
  addTarget('late-below-b.md', 'oid:late-below-b', [...tokens('lb', 71), ...tokens('ly', 29)].join(' '));

  const manyText = tokens('many', 10).join(' ');
  addBase('many-source.md', 'oid:many-base', manyText);
  addTarget('many-target-a.md', 'oid:many-target-a', manyText);
  addTarget('many-target-b.md', 'oid:many-target-b', `${manyText} extra`);
  const oneText = tokens('one', 10).join(' ');
  addBase('one-source-a.md', 'oid:one-base-a', oneText);
  addBase('one-source-b.md', 'oid:one-base-b', `${oneText} extra`);
  addTarget('one-target.md', 'oid:one-target', oneText);

  addBase('unreadable-source.md', 'oid:unreadable-base', undefined);
  addTarget('unreadable-target.md', 'oid:unreadable-target', tokens('unread', 10).join(' '));
  addMissingBase('missing-base.md');
  addTarget('missing-target.md', 'oid:missing-target', tokens('miss', 10).join(' '));
  addMissingTarget('missing-target-2.md');

  addBase('norm-source.md', 'oid:norm-base', `Alpha  beta\n gamma delta epsilon zeta eta theta iota ${tokens('norm', 2).join(' ')}`);
  addTarget('norm-target.md', 'oid:norm-target', `alpha beta gamma delta epsilon zeta eta theta iota ${tokens('norm', 2).join(' ')}`);

  const repeatBase = 'rep0 rep0 rep0 rep1 rep1 rep2 rep3 rep4 rep5 rep6';
  addBase('repeat-source.md', 'oid:repeat-base', repeatBase);
  addTarget('repeat-target.md', 'oid:repeat-target', 'rep0 rep0 rep1 rep1 rep2 rep3 rep4 rep5 rep6 rep7');

  addBase('exact-old.md', 'oid:exact', `${tokens('exact', 8).join(' ')}`);
  addTarget('exact-new.md', 'oid:exact', `${tokens('exact', 8).join(' ')}`);

  edit('shared/Edited.md', 'edit base\n', 'edit target\n');
  explicitRename('shared/Renamed From.md', 'shared/Renamed To.md', 'rename content\n');
  return scenario;
}

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(values: T[], next: () => number): T[] {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const other = Math.floor(next() * (index + 1));
    const swap = result[index]!;
    result[index] = result[other]!;
    result[other] = swap;
  }
  return result;
}

function generatedScenario(seed: number): Scenario {
  const next = seeded(seed);
  const vocab = tokens(`s${seed}v`, 40);
  const extensions = ['md', 'md', 'md', 'MD', 'txt', 'canvas', 'png'];
  const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!;
  const textFor = (): Buffer => {
    const kind = Math.floor(next() * 10);
    if (kind === 0) return Buffer.alloc(0);
    if (kind === 1) return Buffer.from(['ab', 'abc', 'hello there', 'short text'][Math.floor(next() * 4)]!, 'utf8');
    if (kind === 2) return Buffer.from(tokens(`s${seed}n`, 8 + Math.floor(next() * 6)).join(' '), 'utf8');
    if (kind === 3) return Buffer.from(tokens(`s${seed}u`, 10).join(' ').toUpperCase(), 'utf8');
    if (kind === 4) return Buffer.from(`${tokens(`s${seed}b`, 10).join(' ')}\u0000tail`, 'utf8');
    if (kind === 5) return Buffer.from([0x61, 0x62, 0xc3, 0x28, 0x63, 0x20, 0x64, 0x65]);
    if (kind === 6) return oversizeBlob;
    if (kind === 7) return Buffer.from(tokens(pick(vocab), 9).join(' '), 'utf8');
    return Buffer.from(tokens(pick(vocab), 10 + Math.floor(next() * 20)).join(' '), 'utf8');
  };
  const variant = (base: Buffer): Buffer => {
    if (next() < 0.25) return base;
    const text = referenceSimilarityText(base);
    if (text === null) return base;
    const parts = text.split(/\s+/u).filter(Boolean);
    if (parts.length === 0) return Buffer.from('', 'utf8');
    const replace = Math.floor(next() * (parts.length + 1));
    for (let index = 0; index < replace; index += 1) {
      parts[Math.floor(next() * parts.length)] = `s${seed}x${index}`;
    }
    return Buffer.from(parts.join(' '), 'utf8');
  };

  const baseCount = 8 + Math.floor(next() * 6);
  const addCount = 6 + Math.floor(next() * 5);
  const baseEntries: Array<{ path: string; oid: string; content: Buffer }> = [];
  for (let index = 0; index < baseCount; index += 1) {
    baseEntries.push({
      path: `deleted/${seed}-${index}.${pick(extensions)}`,
      oid: `oid:s${seed}:base:${index}`,
      content: textFor()
    });
  }
  const targetEntries: Array<{ path: string; oid: string; content: Buffer }> = [];
  for (let index = 0; index < addCount; index += 1) {
    const sharedOid = next() < 0.1 ? baseEntries[Math.floor(next() * baseEntries.length)] : undefined;
    const source = baseEntries[Math.floor(next() * baseEntries.length)]!;
    targetEntries.push({
      path: `added/${seed}-${index}.${pick(extensions)}`,
      oid: sharedOid === undefined ? `oid:s${seed}:target:${index}` : sharedOid.oid,
      content: sharedOid === undefined ? (next() < 0.6 ? variant(source.content) : textFor()) : sharedOid.content
    });
  }
  const { scenario, addBase, addTarget, edit, explicitRename } = scenarioBuilder();
  for (const entry of baseEntries) addBase(entry.path, entry.oid, entry.content);
  for (const entry of targetEntries) addTarget(entry.path, entry.oid, entry.content);
  const missingIndex = Math.floor(next() * baseEntries.length);
  scenario.blobs.delete(baseEntries[missingIndex]!.oid);
  const missingTargetIndex = Math.floor(next() * targetEntries.length);
  if (next() < 0.5) scenario.blobs.delete(targetEntries[missingTargetIndex]!.oid);
  edit('shared/generated.md', `edit ${seed}\n`, `edited ${seed}\n`);
  explicitRename('shared/generated-old.md', 'shared/generated-new.md', `${tokens(`s${seed}r`, 8).join(' ')}`);
  scenario.changes = shuffled(scenario.changes, next);
  return scenario;
}

async function createGitFixture(): Promise<{ git: GitService; repo: string; initial: string }> {
  const root = await mkdtemp(join(tmpdir(), 'obts-conflict-review-similarity-'));
  tempRoots.push(root);
  const config = createServerConfig({ dataDir: join(root, 'data') });
  await ensureServerDirectories(config);
  const git = new GitService(config);
  const initial = await git.initializeVault(VAULT_ID);
  return { git, repo: git.repoPath(VAULT_ID), initial };
}

async function commitFiles(
  git: GitService,
  repo: string,
  parent: string,
  files: Record<string, string | Buffer>
): Promise<string> {
  const tree: { [name: string]: string | object } = {};
  for (const [path, contents] of Object.entries(files)) {
    const oid = (await git.exec(repo, ['hash-object', '-w', '--stdin'], Buffer.from(contents))).stdout.toString().trim();
    const parts = path.split('/');
    let node = tree;
    for (const part of parts.slice(0, -1)) {
      node[part] ??= {};
      node = node[part] as typeof tree;
    }
    node[parts.at(-1)!] = oid;
  }
  const writeTree = async (node: typeof tree): Promise<string> => {
    const lines: string[] = [];
    for (const [name, value] of Object.entries(node)) {
      const directory = typeof value !== 'string';
      const oid = directory ? await writeTree(value as typeof tree) : value;
      lines.push(`${directory ? '040000 tree' : '100644 blob'} ${oid}\t${name}\n`);
    }
    return (await git.exec(repo, ['mktree'], Buffer.from(lines.join('')))).stdout.toString().trim();
  };
  const treeOid = await writeTree(tree);
  return (await git.exec(repo, ['commit-tree', treeOid, '-p', parent, '-m', 'fixture tree'], undefined, GIT_IDENTITY))
    .stdout.toString().trim();
}

const tempRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of tempRoots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function conflictRecord(input: Pick<ConflictRecord, 'base_commit' | 'current_main' | 'device_commit'> & Partial<ConflictRecord>): ConflictRecord {
  return {
    conflict_id: 'conf_similarity',
    vault_id: VAULT_ID,
    device_id: 'dev_similarity',
    status: 'open',
    expected_main: input.current_main,
    affected_paths: ['note.md'],
    affected_path_count: 1,
    merge_sequence: 1,
    merge_policy_version: 'phase2.semantic-merge.v1',
    conflict_kind: 'content',
    validator_results: { reason: 'overlapping_paths' },
    validator_summary: {},
    created_at: '2026-01-01T00:00:00.000Z',
    ...input
  };
}

function reviewPaths(sync: SyncService, conflict: ConflictRecord): Promise<ConflictReviewPath[]> {
  return (sync as unknown as { conflictReviewPaths(candidate: ConflictRecord): Promise<ConflictReviewPath[]> })
    .conflictReviewPaths(conflict);
}

describe('conflict review structural similarity', () => {
  it('matches the original similarity and rename inference over edge cases', async () => {
    const { actual } = await runBoth(edgeScenario());
    const candidates = actual.renameCandidatesByBasePath;
    expect(candidates.get('same.md')).toEqual(new Set(['same-copy.md']));
    expect(candidates.get('empty-source.md')).toEqual(new Set(['empty-target.md']));
    expect(candidates.get('short-source.md')).toEqual(new Set(['short-target.md']));
    expect(candidates.has('tiny-source.md')).toBe(false);
    expect(candidates.has('nul-source.md')).toBe(false);
    expect(candidates.has('invalid-source.md')).toBe(false);
    expect(candidates.has('oversize-source.md')).toBe(false);
    expect(candidates.has('ext-source.md')).toBe(false);
    expect(candidates.get('case-source.md')).toEqual(new Set(['case-target.MD']));
    expect(candidates.get('threshold-a.md')).toEqual(new Set(['threshold-b.md']));
    expect(candidates.has('below-a.md')).toBe(false);
    expect(candidates.get('late-a.md')).toEqual(new Set(['late-b.md']));
    expect(candidates.has('late-below-a.md')).toBe(false);
    expect(candidates.get('many-source.md')).toEqual(new Set(['many-target-a.md', 'many-target-b.md']));
    expect(candidates.get('one-source-a.md')).toEqual(new Set(['one-target.md']));
    expect(candidates.get('one-source-b.md')).toEqual(new Set(['one-target.md']));
    expect(candidates.has('unreadable-source.md')).toBe(false);
    expect(candidates.has('missing-base.md')).toBe(false);
    expect(candidates.get('norm-source.md')).toEqual(new Set(['norm-target.md']));
    expect(candidates.get('repeat-source.md')).toEqual(new Set(['repeat-target.md']));
    expect(candidates.get('exact-old.md')).toEqual(new Set(['exact-new.md']));
    const renamePairs = actual.actions
      .filter((action) => action.kind === 'rename')
      .map((action) => `${action.basePath}->${action.targetPath}:${action.renameConfidence}`);
    expect(renamePairs).toContain('same.md->same-copy.md:similar_content');
    expect(renamePairs).toContain('empty-source.md->empty-target.md:similar_content');
    expect(renamePairs).toContain('threshold-a.md->threshold-b.md:similar_content');
    expect(renamePairs).not.toContain('many-source.md->many-target-a.md:similar_content');
    expect(renamePairs).not.toContain('one-source-a.md->one-target.md:similar_content');
    expect(renamePairs).toContain('exact-old.md->exact-new.md:exact_blob');
    expect(renamePairs).toContain('shared/Renamed From.md->shared/Renamed To.md:git');
  });

  it('matches the original algorithm on seeded mixed-similarity scenarios', async () => {
    for (let seed = 1; seed <= 24; seed += 1) {
      await runBoth(generatedScenario(seed));
    }
  });

  it('yields to the event loop during a large similarity pair scan', async () => {
    const addCount = 5000;
    const baseBlobs = new Map([['Old.md', 'oid:yield-base']]);
    const targetBlobs = new Map(Array.from({ length: addCount }, (_, index) => [`Target-${index}.md`, 'oid:yield-target']));
    const blobs = new Map([
      ['oid:yield-base', Buffer.from(tokens('yield', 10).join(' '), 'utf8')],
      ['oid:yield-target', Buffer.from(tokens('yield', 10).join(' '), 'utf8')]
    ]);
    let finished = false;
    const pending = __syncServiceTestInternals.summarizeStructuralChanges({
      changes: [
        { status: 'D', path: 'Old.md' },
        ...Array.from({ length: addCount }, (_, index) => ({ status: 'A', path: `Target-${index}.md` }))
      ],
      baseBlobs,
      targetBlobs,
      readBlobsByOid: async (oids) => new Map(oids.flatMap((oid) => {
        const content = blobs.get(oid);
        return content === undefined ? [] : [[oid, content] as [string, Buffer]];
      }))
    }).then((summary) => {
      finished = true;
      return summary;
    });
    let observedBeforeFinish = false;
    await new Promise<void>((resolve) => setImmediate(() => {
      observedBeforeFinish = !finished;
      resolve();
    }));
    const summary = await pending;
    expect(observedBeforeFinish).toBe(true);
    expect(summary.actions.filter((action) => action.kind === 'add')).toHaveLength(addCount);
  });

  it('yields to the event loop while tokenizing many blobs', async () => {
    const addCount = 200;
    const baseBlobs = new Map([['Source.md', 'oid:tokenize-base']]);
    const targetBlobs = new Map(Array.from({ length: addCount }, (_, index) => [`Target-${index}.md`, `oid:tokenize-${index}`]));
    const blobs = new Map<string, Buffer>([
      ['oid:tokenize-base', Buffer.from(tokens('tokenize', 10).join(' '), 'utf8')]
    ]);
    for (let index = 0; index < addCount; index += 1) {
      blobs.set(`oid:tokenize-${index}`, Buffer.from(`${tokens('tokenize', 10).join(' ')} ${index}`, 'utf8'));
    }
    let finished = false;
    const pending = __syncServiceTestInternals.summarizeStructuralChanges({
      changes: [
        { status: 'D', path: 'Source.md' },
        ...Array.from({ length: addCount }, (_, index) => ({ status: 'A', path: `Target-${index}.md` }))
      ],
      baseBlobs,
      targetBlobs,
      readBlobsByOid: async (oids) => new Map(oids.flatMap((oid) => {
        const content = blobs.get(oid);
        return content === undefined ? [] : [[oid, content] as [string, Buffer]];
      }))
    }).then((summary) => {
      finished = true;
      return summary;
    });
    let observedBeforeFinish = false;
    await new Promise<void>((resolve) => setImmediate(() => {
      observedBeforeFinish = !finished;
      resolve();
    }));
    const summary = await pending;
    expect(observedBeforeFinish).toBe(true);
    expect(summary.actions.filter((action) => action.kind === 'add')).toHaveLength(addCount);
  });
});

describe('GitService bulk blob reads', () => {
  it('reads blobs in one batch and omits missing, non-blob, and oversized objects', async () => {
    const { git, repo, initial } = await createGitFixture();
    const large = Buffer.alloc(SIMILAR_RENAME_MAX_BYTES + 1, 0x61);
    const commit = await commitFiles(git, repo, initial, { 'small.md': 'small text\n', 'large.md': large });
    const entries = await git.listTreeEntries(VAULT_ID, commit);
    const byPath = new Map(entries.map((entry) => [entry.path, entry.oid]));
    const smallOid = byPath.get('small.md')!;
    const largeOid = byPath.get('large.md')!;
    const missingOid = 'f'.repeat(40);
    const limited = await git.readBlobsByOidIfPresent(VAULT_ID, [smallOid, largeOid, missingOid, commit], {
      maxBytes: SIMILAR_RENAME_MAX_BYTES
    });
    expect([...limited.keys()]).toEqual([smallOid]);
    expect(limited.get(smallOid)?.toString('utf8')).toBe('small text\n');
    const all = await git.readBlobsByOidIfPresent(VAULT_ID, [smallOid, largeOid, missingOid, commit]);
    expect([...all.keys()].sort()).toEqual([smallOid, largeOid].sort());
    expect(all.get(largeOid)?.byteLength).toBe(SIMILAR_RENAME_MAX_BYTES + 1);
    expect(await git.readBlobsByOidIfPresent(VAULT_ID, [])).toEqual(new Map());
  });
});

describe('conflict review analysis cache', () => {
  async function cacheFixture(): Promise<{
    git: GitService;
    sync: SyncService;
    conflict: ConflictRecord;
  }> {
    const { git, repo, initial } = await createGitFixture();
    const base = await commitFiles(git, repo, initial, { 'note.md': 'base text\n' });
    const main = await commitFiles(git, repo, base, { 'note.md': 'server text\n' });
    const device = await commitFiles(git, repo, base, { 'note.md': 'device text\n' });
    const sync = new SyncService({} as MetadataStore, git, 1024 * 1024);
    return {
      git,
      sync,
      conflict: conflictRecord({ base_commit: base, current_main: main, device_commit: device })
    };
  }

  it('shares one in-flight computation between concurrent callers and returns isolated results', async () => {
    const { git, sync, conflict } = await cacheFixture();
    const changedPaths = vi.spyOn(git, 'changedPaths');
    const [first, second] = await Promise.all([reviewPaths(sync, conflict), reviewPaths(sync, conflict)]);
    expect(second).toEqual(first);
    expect(first).toHaveLength(1);
    expect(changedPaths).toHaveBeenCalledTimes(2);
    first[0]!.affected_paths.push('mutated.md');
    first.length = 0;
    const cached = await reviewPaths(sync, conflict);
    expect(cached).toHaveLength(1);
    expect(cached[0]!.affected_paths).toEqual(['note.md']);
    expect(changedPaths).toHaveBeenCalledTimes(2);
  });

  it('does not cache a failed computation', async () => {
    const { git, sync, conflict } = await cacheFixture();
    const originalChangedPaths = git.changedPaths.bind(git);
    let remainingFailures = 1;
    const changedPaths = vi.spyOn(git, 'changedPaths').mockImplementation(async (vaultId, base, commit) => {
      if (remainingFailures > 0) {
        remainingFailures -= 1;
        throw new Error('transient git failure');
      }
      return await originalChangedPaths(vaultId, base, commit);
    });
    const failedConflict: ConflictRecord = { ...conflict, conflict_id: 'conf_failed' };
    const outcomes = await Promise.allSettled([reviewPaths(sync, failedConflict), reviewPaths(sync, failedConflict)]);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'rejected']);
    // Both callers shared the one failed computation.
    expect(changedPaths).toHaveBeenCalledTimes(2);
    const recovered = await reviewPaths(sync, failedConflict);
    expect(recovered).toHaveLength(1);
    expect(changedPaths).toHaveBeenCalledTimes(4);
    expect(await reviewPaths(sync, failedConflict)).toEqual(recovered);
    expect(changedPaths).toHaveBeenCalledTimes(4);
  });

  it('does not cache the fallback for a conflict whose commits are missing', async () => {
    const { git, sync, conflict } = await cacheFixture();
    const changedPaths = vi.spyOn(git, 'changedPaths');
    const commitExists = vi.spyOn(git, 'commitExists');
    const missing: ConflictRecord = { ...conflict, conflict_id: 'conf_missing', device_commit: 'f'.repeat(40) };
    const first = await reviewPaths(sync, missing);
    const second = await reviewPaths(sync, missing);
    expect(second).toEqual(first);
    expect(first.map((group) => group.affected_paths)).toEqual([['note.md']]);
    expect(changedPaths).not.toHaveBeenCalled();
    expect(commitExists).toHaveBeenCalledTimes(6);
  });

  it('separates cached analyses by the conflict fields the analysis reads', async () => {
    const { git, sync, conflict } = await cacheFixture();
    const changedPaths = vi.spyOn(git, 'changedPaths');
    await reviewPaths(sync, conflict);
    expect(changedPaths).toHaveBeenCalledTimes(2);
    await reviewPaths(sync, { ...conflict, affected_paths: ['note.md', 'other.md'] });
    expect(changedPaths).toHaveBeenCalledTimes(4);
    await reviewPaths(sync, { ...conflict, rename_pairs: [{ source_path: 'legacy.md', destination_path: 'note.md' }] });
    expect(changedPaths).toHaveBeenCalledTimes(6);
    await reviewPaths(sync, { ...conflict, validator_results: { reason: 'delete_edit_conflict' } });
    expect(changedPaths).toHaveBeenCalledTimes(8);
    await reviewPaths(sync, { ...conflict, conflict_id: 'conf_other' });
    expect(changedPaths).toHaveBeenCalledTimes(10);
  });
});
