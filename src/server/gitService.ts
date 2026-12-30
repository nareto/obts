import { createHash, randomBytes } from 'node:crypto';
import { constants, copyFile, chmod, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';

import { observeGitCommand } from './syncLatency.js';

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import { assertSyncableTreePaths, PathPolicyViolation } from '../shared/pathPolicy.js';
import { createRootIgnorePolicy, MAX_ROOT_IGNORE_BYTES } from '../shared/rootIgnore.cjs';
import { mergeLatestTimestampFrontmatter, type MetadataConflictRule } from './frontmatterTimestampMerge.js';
import type { ServerConfig } from './config.js';
import type { RenamePair } from '../shared/types.js';
import { fsyncDurableDirectory, fsyncDurableTree, type DurableFilePersistence } from './durableFile.js';

const ZERO_OID = '0000000000000000000000000000000000000000';

export type GitDiffEntry = {
  status: string;
  path: string;
  oldPath?: string;
};

export type GitMergeRename = { sourcePath: string; targetPath: string };

export class GitMergeOwnershipError extends Error {
  constructor(readonly affectedPaths: string[]) {
    super('Native merge changed paths outside the authored or rename-carried footprint.');
  }
}

export type GitHistoryCommit = {
  commit: string;
  parentCommit: string | null;
  tree: string;
  path: string;
  previousPath: string | null;
  authorName: string;
  authorEmail: string;
  authorDate: string;
  subject: string;
  body: string;
};

export type MergeTreeResult = {
  tree: string;
  validatorResults: Record<string, unknown>;
};

export type RootIgnoreBlob = { oid: string; bytes: Buffer } | { oid: null; bytes: null };

export type GitObjectReader = {
  commitExists(vaultId: string, commit: string): Promise<boolean>;
  readRootIgnoreBlob(vaultId: string, commit: string): Promise<RootIgnoreBlob>;
  validateTreePathPolicy(vaultId: string, commit: string, maxBlobBytes?: number): Promise<void>;
  validateTreeRootIgnorePolicy(vaultId: string, commit: string, maxBlobBytes?: number): Promise<string | null>;
  isAncestor(vaultId: string, ancestor: string, descendant: string): Promise<boolean>;
  mergeBase(vaultId: string, left: string, right: string): Promise<string | null>;
  changedPaths(vaultId: string, base: string, commit: string): Promise<GitDiffEntry[]>;
  listTreePaths(vaultId: string, commit: string): Promise<string[]>;
};

type GitTreeEntry = {
  mode: string;
  type: string;
  oid: string;
  size: number | null;
  path: string;
};

export class GitCommandError extends Error {
  readonly stderr: string;
  readonly exitCode: number | null;

  constructor(message: string, stderr: string, exitCode: number | null = null) {
    super(message);
    this.stderr = stderr;
    this.exitCode = exitCode;
  }
}

export type AncestryVerdict = 'ancestor' | 'not_ancestor' | 'unknown';

const ANCESTRY_CACHE_LIMIT = 4096;
// Tree listings and name-status diffs of committed objects never change, so one integration that
// inspects the same commit several times (the merge path does) can reuse the first answer. Listings
// are not small, so only a handful of commits are retained.
const OBJECT_READ_CACHE_LIMIT = 8;

export class GitMalformedPackError extends Error {
  constructor() {
    super('Malformed Git packfile.');
  }
}

export class GitDurabilityError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

/**
 * Only a subcommand keyword is ever reported in operational logs: arguments can carry repository
 * paths and ref names, which must not reach a log line. A token is accepted only when it looks like
 * a subcommand name, so option values and paths are skipped instead of being guessed at.
 */
const GIT_SUBCOMMAND = /^[a-z][a-z0-9-]{0,31}$/u;
const GIT_OPTIONS_WITH_VALUES = new Set([
  '--git-dir', '--work-tree', '-C', '-c', '--config-env', '--namespace', '--super-prefix', '--attr-source', '--exec-path'
]);
function gitSubcommandName(args: string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument.startsWith('-')) {
      if (GIT_OPTIONS_WITH_VALUES.has(argument)) index += 1;
      continue;
    }
    return GIT_SUBCOMMAND.test(argument) ? argument : undefined;
  }
  return undefined;
}

export class GitService {
  private durabilityUncertain = false;
  // Definitive ancestry answers between two commit ids never change, so they are safe to reuse.
  // Transient or ambiguous failures are deliberately never stored.
  private readonly ancestryCache = new Map<string, boolean>();
  // Only successful reads are retained: a missing object may be promoted later in the same process.
  // In-flight reads are retained too, because the merge path reads the same commit from several
  // concurrent branches and would otherwise spawn one Git process per branch.
  private readonly treeCache = new Map<string, Promise<GitTreeEntry[]>>();
  private readonly changedPathsCache = new Map<string, Promise<GitDiffEntry[]>>();
  // OBTS-PER-READY-001: vault IDs whose repository may exist before the vault metadata commit.
  private readonly vaultCreationReservations = new Set<string>();
  // Process-wide counters since server start. They make validation regressions (for example a
  // scoped quarantine check silently becoming a full-store walk) visible in redacted diagnostics
  // instead of requiring per-request log archaeology.
  private integrityMetrics = {
    fullFsckCount: 0,
    fullFsckTotalMs: 0,
    quarantineCheckCount: 0,
    quarantineCheckTotalMs: 0
  };

  constructor(
    private readonly config: ServerConfig,
    private readonly persistence: Partial<DurableFilePersistence> = {}
  ) {}

  integrityMetricsSnapshot(): {
    full_fsck_checks: number;
    full_fsck_total_ms: number;
    quarantine_checks: number;
    quarantine_total_ms: number;
  } {
    return {
      full_fsck_checks: this.integrityMetrics.fullFsckCount,
      full_fsck_total_ms: this.integrityMetrics.fullFsckTotalMs,
      quarantine_checks: this.integrityMetrics.quarantineCheckCount,
      quarantine_total_ms: this.integrityMetrics.quarantineCheckTotalMs
    };
  }

  repoPath(vaultId: string): string {
    return join(this.config.gitStoreDir, `${vaultId}.git`);
  }

  isDurabilityUnavailable(): boolean {
    return this.durabilityUncertain;
  }

  assertDurabilityAvailable(): void {
    if (this.durabilityUncertain) {
      throw new GitDurabilityError('Git repository durability could not be confirmed.');
    }
  }

  async checkReady(): Promise<{ ok: true; version: string } | { ok: false; error: string }> {
    if (this.durabilityUncertain) return { ok: false, error: 'Git repository durability is uncertain' };
    try {
      const { stdout } = await this.execRaw(['--version'], undefined, undefined, {}, true);
      return { ok: true, version: asText(stdout).trim() };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'git unavailable' };
    }
  }

  async checkIntegrity(vaultId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    this.assertDurabilityAvailable();
    const startedAt = Date.now();
    try {
      await this.exec(this.repoPath(vaultId), ['fsck', '--strict', '--no-dangling'], undefined, undefined, {
        maxBuffer: 16 * 1024 * 1024
      });
      return { ok: true };
    } catch {
      return { ok: false, error: 'server Git object integrity check failed' };
    } finally {
      this.integrityMetrics.fullFsckCount += 1;
      this.integrityMetrics.fullFsckTotalMs += Date.now() - startedAt;
    }
  }

  /**
   * Reserves a new vault ID before its repository path can exist. The caller releases the reservation
   * only after the vault metadata commit has completed or the creation has failed, so readiness never
   * reports an in-flight creation as an orphan repository (OBTS-PER-READY-001).
   */
  reserveVaultCreation(vaultId: string): { release(): void } {
    if (this.vaultCreationReservations.has(vaultId)) {
      throw new GitCommandError('Vault creation is already reserved.', '');
    }
    this.vaultCreationReservations.add(vaultId);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.vaultCreationReservations.delete(vaultId);
      }
    };
  }

  /**
   * Lists vault repositories that must be accounted for by metadata. A repository reserved for an
   * in-flight creation is skipped before its possibly partial shape is inspected; the reservation is
   * read after the directory listing, and it always precedes the repository path's existence.
   */
  async listVaultRepositoryIds(): Promise<string[]> {
    this.assertDurabilityAvailable();
    const entries = await readdir(this.config.gitStoreDir, { withFileTypes: true });
    const repositories: string[] = [];
    for (const entry of entries) {
      if (!/^[A-Za-z0-9_]+\.git$/u.test(entry.name)) continue;
      if (this.vaultCreationReservations.has(entry.name.slice(0, -'.git'.length))) continue;
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        throw new GitCommandError('Server Git store contains a non-directory vault repository.', '');
      }
      const repository = join(this.config.gitStoreDir, entry.name);
      if (!(await this.isBareRepositoryShape(repository))) {
        throw new GitCommandError('Server Git store contains a malformed vault repository.', '');
      }
      repositories.push(entry.name.slice(0, -'.git'.length));
    }
    return repositories.sort();
  }

  /**
   * Counts the repository's packfiles. Every push can add one pack, and each pack costs an object
   * lookup probe, so this stays a directory listing rather than a repository walk: it is the cheap
   * trigger an automatic consolidation checks before it decides to do any work.
   */
  async countRepositoryPacks(vaultId: string): Promise<number> {
    let names: string[];
    try {
      names = await readdir(join(this.repoPath(vaultId), 'objects', 'pack'));
    } catch (error) {
      if (isMissing(error)) return 0;
      throw error;
    }
    let packs = 0;
    for (const name of names) if (/^pack-[0-9a-f]{40}\.pack$/u.test(name)) packs += 1;
    return packs;
  }

  /**
   * Counts unpacked objects without asking Git: `git count-objects` opens the whole store and is an
   * order of magnitude slower than listing the fan-out directories on every push.
   */
  async countLooseObjects(vaultId: string): Promise<number> {
    const objectsDir = join(this.repoPath(vaultId), 'objects');
    let entries;
    try {
      entries = await readdir(objectsDir, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return 0;
      throw error;
    }
    let loose = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[0-9a-f]{2}$/u.test(entry.name)) continue;
      let names: string[];
      try {
        names = await readdir(join(objectsDir, entry.name));
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      for (const name of names) if (/^[0-9a-f]{38}$/u.test(name)) loose += 1;
    }
    return loose;
  }

  async isBareRepositoryShape(repo: string): Promise<boolean> {
    this.assertDurabilityAvailable();
    return await this.isBareRepositoryShapeInRepo(repo, null);
  }

  async checkBareRepositoryIntegrity(repo: string): Promise<boolean> {
    this.assertDurabilityAvailable();
    if (!(await this.isBareRepositoryShape(repo))) return false;
    const startedAt = Date.now();
    try {
      await this.exec(repo, ['fsck', '--strict', '--no-dangling'], undefined, undefined, {
        maxBuffer: 16 * 1024 * 1024
      });
      return true;
    } catch {
      return false;
    } finally {
      this.integrityMetrics.fullFsckCount += 1;
      this.integrityMetrics.fullFsckTotalMs += Date.now() - startedAt;
    }
  }

  // Transfer-quarantine validation covers only the session repository's own material: bare shape,
  // safe canonical-only alternates, pack/index pairing, pack checksums, and refusal of loose-object
  // material the ingestion path never writes. It deliberately never walks the alternate canonical
  // object store: that store is the vault's durable state, verified once by the startup deep audit
  // and by vault readiness, and chunk ingestion already validates every incoming pack at write
  // time. A full fsck from a transfer repository would inflate and checksum the entire canonical
  // store, per request read.
  async checkTransferRepositoryIntegrity(repo: string, vaultId: string): Promise<boolean> {
    this.assertDurabilityAvailable();
    const alternateObjectStore = join(this.repoPath(vaultId), 'objects');
    if (!(await this.isBareRepositoryShapeInRepo(repo, alternateObjectStore))) return false;
    const startedAt = Date.now();
    try {
      const objectsDir = join(repo, 'objects');
      const packDir = join(objectsDir, 'pack');
      const entries = await readdir(packDir);
      const stems = new Map<string, { pack: boolean; index: boolean }>();
      for (const name of entries) {
        const packMatch = /^pack-([0-9a-f]{40})\.pack$/u.exec(name);
        const indexMatch = /^pack-([0-9a-f]{40})\.idx$/u.exec(name);
        const stem = packMatch?.[1] ?? indexMatch?.[1];
        if (stem === undefined) continue;
        const state = stems.get(stem) ?? { pack: false, index: false };
        if (packMatch !== null) state.pack = true;
        else state.index = true;
        stems.set(stem, state);
      }
      const orderedStems = [...stems.keys()].sort();
      for (const stem of orderedStems) {
        const state = stems.get(stem)!;
        if (!state.pack || !state.index) return false;
        await this.execRaw(
          ['--git-dir', repo, 'verify-pack', '--', join(packDir, `pack-${stem}.idx`)],
          undefined,
          undefined,
          { maxBuffer: 1024 * 1024 }
        );
      }
      // Every surviving stem has a matching packfile and index, and verify-pack validated the
      // pack's checksums by opening it directly, without consulting the alternate object store.
      // Loose-object material is never produced by the ingestion path (which writes packs through
      // index-pack), so its presence is unexpected residue and is refused rather than validated;
      // every alternative loose-object check would read the canonical store's loose objects too.
      for (const name of await readdir(objectsDir)) {
        if (!/^[0-9a-f]{2}$/u.test(name)) continue;
        if ((await readdir(join(objectsDir, name))).length > 0) return false;
      }
      return true;
    } catch {
      return false;
    } finally {
      this.integrityMetrics.quarantineCheckCount += 1;
      this.integrityMetrics.quarantineCheckTotalMs += Date.now() - startedAt;
    }
  }

  async checkRepositoryPermissions(vaultId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    this.assertDurabilityAvailable();
    try {
      const repository = await lstat(this.repoPath(vaultId));
      if (repository.isSymbolicLink() || !repository.isDirectory()) {
        return { ok: false, error: 'server Git repository is missing or inaccessible' };
      }
      if (!(await this.isBareRepositoryShape(this.repoPath(vaultId)))) {
        return { ok: false, error: 'server Git repository is malformed' };
      }
      if ((repository.mode & 0o700) !== 0o700) {
        return { ok: false, error: 'server Git repository permissions are not owner-readable, writable, and searchable' };
      }
      if ((repository.mode & 0o077) !== 0) {
        return { ok: false, error: 'server Git repository permissions allow group or other access' };
      }
      return { ok: true };
    } catch {
      return { ok: false, error: 'server Git repository is missing or inaccessible' };
    }
  }

  async initializeVault(vaultId: string): Promise<string> {
    this.assertDurabilityAvailable();
    const repo = this.repoPath(vaultId);
    await mkdir(this.config.gitStoreDir, { recursive: true, mode: 0o700 });
    try {
      await lstat(repo);
      throw new GitCommandError('Git repository path already exists.', '');
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    await this.execRaw(['init', '--bare', repo]);
    await chmod(repo, 0o700);
    await this.exec(repo, ['config', 'core.logAllRefUpdates', 'true']);
    const tree = asText((await this.exec(repo, ['mktree'], Buffer.alloc(0))).stdout).trim();
    const rootOutput = (
      await this.exec(
        repo,
        ['commit-tree', tree, '-m', 'obts: initialize empty vault main'],
        undefined,
        serverGitEnv('obts-server')
      )
    ).stdout;
    const root = asText(rootOutput).trim();
    await this.updateRef(vaultId, 'refs/heads/main', root, null);
    await this.fsyncDirectory(this.config.gitStoreDir);
    return root;
  }

  async rootCommit(vaultId: string, commit: string): Promise<string> {
    const repo = this.repoPath(vaultId);
    const { stdout } = await this.exec(repo, ['rev-list', '--max-parents=0', commit]);
    const roots = asText(stdout)
      .trim()
      .split(/\s+/u)
      .filter(Boolean);
    if (roots.length !== 1 || !roots[0]) {
      throw new GitCommandError('Vault history does not have exactly one root commit.', '');
    }
    return roots[0];
  }

  async getRef(vaultId: string, ref: string): Promise<string | null> {
    const repo = this.repoPath(vaultId);
    try {
      const { stdout } = await this.exec(repo, ['rev-parse', '--verify', `${ref}^{commit}`]);
      return asText(stdout).trim();
    } catch (error) {
      if (error instanceof GitDurabilityError) throw error;
      return null;
    }
  }

  /**
   * Strict ref lookup for lifecycle decisions. Unlike `getRef`, only a definitive "no such ref" answer
   * is `null`; every other failure (unreadable repository, unexpected output, durability loss) throws, so
   * it can never be mistaken for an absent ref.
   */
  async readRefStrict(vaultId: string, ref: string): Promise<string | null> {
    if (!/^refs\/[A-Za-z0-9_./-]+$/u.test(ref) || ref.includes('..') || ref.endsWith('/') || ref.endsWith('.lock')) {
      throw new GitCommandError('Git ref name is not acceptable.', '');
    }
    const { stdout } = await this.exec(this.repoPath(vaultId), ['for-each-ref', '--format=%(refname) %(objectname)', ref]);
    let found: string | null = null;
    for (const line of asText(stdout).split('\n')) {
      if (line.length === 0) continue;
      const separator = line.lastIndexOf(' ');
      const name = line.slice(0, separator);
      const oid = line.slice(separator + 1);
      if (name !== ref) continue;
      if (!/^[0-9a-f]{40}$/u.test(oid) || found !== null) {
        throw new GitCommandError('Git ref lookup returned an unexpected answer.', '');
      }
      found = oid;
    }
    return found;
  }

  /**
   * Deletes exactly one ref with an expected-OID compare-and-swap and syncs the repository. The result
   * is `moved` only when a strict re-read proves the ref holds a different OID, and `absent` only when a
   * strict re-read proves it does not exist; any other failure is rethrown.
   */
  async deleteRefCas(vaultId: string, ref: string, expected: string): Promise<'deleted' | 'moved' | 'absent'> {
    if (!/^[0-9a-f]{40}$/u.test(expected)) throw new GitCommandError('Expected ref OID is not acceptable.', '');
    const repo = this.repoPath(vaultId);
    try {
      await this.exec(repo, ['update-ref', '-d', ref, expected]);
    } catch (error) {
      if (error instanceof GitDurabilityError) throw error;
      const current = await this.readRefStrict(vaultId, ref);
      if (current === null) return 'absent';
      if (current !== expected) return 'moved';
      throw error;
    }
    await this.fsyncTree(repo);
    return 'deleted';
  }

  async updateRef(vaultId: string, ref: string, target: string, expected: string | null): Promise<void> {
    const repo = this.repoPath(vaultId);
    const oldValue = expected ?? ZERO_OID;
    await this.exec(repo, ['update-ref', ref, target, oldValue]);
    await this.fsyncTree(repo);
  }

  async ensureRef(vaultId: string, ref: string, target: string): Promise<void> {
    const current = await this.getRef(vaultId, ref);
    if (current === target) {
      return;
    }
    if (current !== null) {
      throw new GitCommandError('Protected Git ref does not match persistent metadata.', '');
    }
    await this.updateRef(vaultId, ref, target, null);
  }

  async commitExists(vaultId: string, commit: string): Promise<boolean> {
    return await this.commitExistsInRepo(this.repoPath(vaultId), commit);
  }

  private async commitExistsInRepo(repo: string, commit: string, alternateObjectStore?: string): Promise<boolean> {
    try {
      await this.exec(repo, ['cat-file', '-e', `${commit}^{commit}`], undefined, undefined, {
        allowedAlternateObjectStore: alternateObjectStore
      });
      return true;
    } catch (error) {
      if (error instanceof GitDurabilityError) throw error;
      return false;
    }
  }

  async isAncestor(vaultId: string, ancestor: string, descendant: string): Promise<boolean> {
    return await this.isAncestorInRepo(this.repoPath(vaultId), ancestor, descendant);
  }

  /**
   * Observation-only ancestry answer for read paths. `not_ancestor` is reported only when Git exits
   * with its documented "no" status and no diagnostics; any other failure is `unknown` and is never
   * cached. Durability failures still propagate.
   */
  async ancestryVerdict(vaultId: string, ancestor: string, descendant: string): Promise<AncestryVerdict> {
    if (ancestor === descendant) return 'ancestor';
    const key = `${vaultId}\0${ancestor}\0${descendant}`;
    const cached = this.ancestryCache.get(key);
    if (cached !== undefined) {
      this.ancestryCache.delete(key);
      this.ancestryCache.set(key, cached);
      return cached ? 'ancestor' : 'not_ancestor';
    }
    let verdict: AncestryVerdict;
    try {
      await this.exec(this.repoPath(vaultId), ['merge-base', '--is-ancestor', ancestor, descendant]);
      verdict = 'ancestor';
    } catch (error) {
      if (error instanceof GitDurabilityError) throw error;
      verdict = error instanceof GitCommandError && error.exitCode === 1 && error.stderr.trim() === ''
        ? 'not_ancestor'
        : 'unknown';
    }
    if (verdict !== 'unknown') {
      this.ancestryCache.set(key, verdict === 'ancestor');
      if (this.ancestryCache.size > ANCESTRY_CACHE_LIMIT) {
        const oldest = this.ancestryCache.keys().next();
        if (!oldest.done) this.ancestryCache.delete(oldest.value);
      }
    }
    return verdict;
  }

  private async isAncestorInRepo(repo: string, ancestor: string, descendant: string, alternateObjectStore?: string): Promise<boolean> {
    if (ancestor === descendant) return true;
    const key = `${repo}\0${ancestor}\0${descendant}`;
    const cached = this.ancestryCache.get(key);
    if (cached === true) {
      this.ancestryCache.delete(key);
      this.ancestryCache.set(key, true);
      return true;
    }
    try {
      await this.exec(repo, ['merge-base', '--is-ancestor', ancestor, descendant], undefined, undefined, {
        allowedAlternateObjectStore: alternateObjectStore
      });
      // A positive answer is immutable; a negative one may only reflect an object that has not been
      // promoted into this repository yet, so it is never retained.
      this.retain(this.ancestryCache, key, true, ANCESTRY_CACHE_LIMIT);
      return true;
    } catch (error) {
      if (error instanceof GitDurabilityError) throw error;
      return false;
    }
  }

  private retain<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > limit) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
  }

  /**
   * Reads an immutable object answer at most once per key. Failures are never retained, so a retry
   * after a transient Git failure or a later object promotion still reaches Git.
   */
  private async memoizedObjectRead<V>(cache: Map<string, Promise<V>>, key: string, load: () => Promise<V>): Promise<V> {
    const cached = cache.get(key);
    if (cached !== undefined) {
      cache.delete(key);
      cache.set(key, cached);
      return await cached;
    }
    const pending = load();
    this.retain(cache, key, pending, OBJECT_READ_CACHE_LIMIT);
    try {
      return await pending;
    } catch (error) {
      if (cache.get(key) === pending) cache.delete(key);
      throw error;
    }
  }

  async mergeBase(vaultId: string, left: string, right: string): Promise<string | null> {
    const repo = this.repoPath(vaultId);
    try {
      const { stdout } = await this.exec(repo, ['merge-base', left, right]);
      return asText(stdout).trim();
    } catch (error) {
      if (error instanceof GitDurabilityError) throw error;
      return null;
    }
  }

  async importPack(vaultId: string, packfile: Buffer): Promise<void> {
    this.assertDurabilityAvailable();
    const repo = this.repoPath(vaultId);
    await this.exec(repo, ['unpack-objects', '-q'], packfile);
    await this.fsyncTree(repo);
  }

  async initializeTransferRepo(vaultId: string, repo: string): Promise<void> {
    this.assertDurabilityAvailable();
    await this.assertSafeRepositoryPath(this.repoPath(vaultId));
    await mkdir(dirname(repo), { recursive: true, mode: 0o700 });
    try {
      await stat(repo);
    } catch {
      await this.execRaw(['init', '--bare', repo]);
    }
    await mkdir(join(repo, 'objects', 'info'), { recursive: true, mode: 0o700 });
    await writeFile(join(repo, 'objects', 'info', 'alternates'), `${join(this.repoPath(vaultId), 'objects')}\n`, { mode: 0o600 });
    if (!(await this.isBareRepositoryShapeInRepo(repo, join(this.repoPath(vaultId), 'objects')))) {
      throw new GitCommandError('Transfer repository is not a safe bare repository.', '');
    }
    await this.fsyncTree(repo);
    await this.fsyncDirectory(dirname(repo));
  }

  async importPackIntoRepo(repo: string, packfile: Buffer, alternateObjectStore?: string): Promise<void> {
    this.assertDurabilityAvailable();
    const packDir = join(repo, 'objects', 'pack');
    await mkdir(packDir, { recursive: true, mode: 0o700 });
    const before = new Set(await readdir(packDir));
    try {
      await this.exec(repo, ['index-pack', '--stdin', '--fix-thin'], packfile, undefined, {
        allowedAlternateObjectStore: alternateObjectStore
      });
    } catch (error) {
      for (const entry of await readdir(packDir)) {
        if (!before.has(entry)) await rm(join(packDir, entry), { force: true });
      }
      await this.fsyncTree(repo);
      throw error;
    }
    await this.fsyncTree(repo);
  }

  readerForRepo(repo: string, alternateObjectStore?: string): GitObjectReader {
    this.assertDurabilityAvailable();
    return {
      commitExists: async (_vaultId, commit) => await this.commitExistsInRepo(repo, commit, alternateObjectStore),
      readRootIgnoreBlob: async (_vaultId, commit) => await this.readRootIgnoreBlobInRepo(repo, commit, alternateObjectStore),
      validateTreePathPolicy: async (_vaultId, commit, maxBlobBytes) =>
        await this.validateTreePathPolicyInRepo(repo, commit, maxBlobBytes, alternateObjectStore),
      validateTreeRootIgnorePolicy: async (_vaultId, commit, maxBlobBytes) =>
        await this.validateTreeRootIgnorePolicyInRepo(repo, commit, maxBlobBytes, alternateObjectStore),
      isAncestor: async (_vaultId, ancestor, descendant) => await this.isAncestorInRepo(repo, ancestor, descendant, alternateObjectStore),
      mergeBase: async (_vaultId, left, right) => {
        try {
          return asText((await this.exec(repo, ['merge-base', left, right], undefined, undefined, {
            allowedAlternateObjectStore: alternateObjectStore
          })).stdout).trim();
        } catch (error) {
          if (error instanceof GitDurabilityError) throw error;
          return null;
        }
      },
      changedPaths: async (_vaultId, base, commit) => await this.changedPathsInRepo(repo, base, commit, alternateObjectStore),
      listTreePaths: async (_vaultId, commit) => await this.listTreePathsInRepo(repo, commit, alternateObjectStore)
    };
  }

  async promoteTransferObjects(vaultId: string, transferRepo: string): Promise<void> {
    this.assertDurabilityAvailable();
    await this.assertSafeRepositoryPath(this.repoPath(vaultId));
    await this.fsyncTree(transferRepo);
    const sourceObjects = join(transferRepo, 'objects');
    const targetObjects = join(this.repoPath(vaultId), 'objects');
    const sourcePacks = join(sourceObjects, 'pack');
    const targetPacks = join(targetObjects, 'pack');
    await mkdir(targetPacks, { recursive: true, mode: 0o700 });
    const packEntries = (await readdir(sourcePacks, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && /^pack-[0-9a-f]{40}\.(?:pack|idx)$/u.test(entry.name))
      .sort((left, right) => {
        const leftOrder = left.name.endsWith('.pack') ? 0 : 1;
        const rightOrder = right.name.endsWith('.pack') ? 0 : 1;
        return leftOrder - rightOrder || left.name.localeCompare(right.name);
      });
    for (const entry of packEntries) {
      const destination = join(targetPacks, entry.name);
      try {
        await stat(destination);
        continue;
      } catch {
        // Copy to a private name before publishing the immutable pack component.
      }
      const temporary = `${destination}.tmp-${randomBytes(8).toString('hex')}`;
      try {
        await copyFile(join(sourcePacks, entry.name), temporary, constants.COPYFILE_EXCL);
        await chmod(temporary, 0o600);
        await rename(temporary, destination);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    for (const entry of await readdir(sourceObjects, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[0-9a-f]{2}$/u.test(entry.name)) continue;
      const sourceDir = join(sourceObjects, entry.name);
      const targetDir = join(targetObjects, entry.name);
      await mkdir(targetDir, { recursive: true, mode: 0o700 });
      for (const object of await readdir(sourceDir, { withFileTypes: true })) {
        if (!object.isFile() || !/^[0-9a-f]{38}$/u.test(object.name)) continue;
        try {
          await copyFile(join(sourceDir, object.name), join(targetDir, object.name), constants.COPYFILE_EXCL);
        } catch (error) {
          if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) throw error;
        }
      }
    }
    await this.fsyncTree(this.repoPath(vaultId));
  }

  async reachableObjectSizes(vaultId: string, target: string, have: string | null): Promise<Array<{ oid: string; size: number }>> {
    const repo = this.repoPath(vaultId);
    const args = ['rev-list', '--objects', target, ...(have ? [`^${have}`] : [])];
    const { stdout } = await this.exec(repo, args);
    const oids = [...new Set(asText(stdout).split('\n').map((line) => line.trim().split(/\s+/u)[0]).filter((oid): oid is string => Boolean(oid)))];
    if (oids.length === 0) return [];
    const input = Buffer.from(`${oids.join('\n')}\n`);
    const result = await this.exec(repo, ['cat-file', '--batch-check=%(objectname) %(objectsize)'], input);
    const sizes = new Map<string, number>();
    for (const line of asText(result.stdout).trim().split('\n')) {
      const [oid, rawSize] = line.split(' ');
      const size = Number(rawSize);
      if (oid && Number.isSafeInteger(size) && size >= 0) sizes.set(oid, size);
    }
    return oids.map((oid) => ({ oid, size: sizes.get(oid) ?? 0 }));
  }

  async exportObjectPack(vaultId: string, oids: string[], maxBytes: number): Promise<Buffer> {
    if (oids.length === 0) return Buffer.alloc(0);
    const { stdout } = await this.exec(this.repoPath(vaultId), ['pack-objects', '--stdout'], Buffer.from(`${oids.join('\n')}\n`), undefined, {
      encoding: 'buffer',
      maxBuffer: maxBytes + 1024 * 1024
    });
    return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  }

  async withQuarantinedPack<T>(
    vaultId: string,
    packfile: Buffer,
    fn: (reader: GitObjectReader) => Promise<T>
  ): Promise<T> {
    this.assertDurabilityAvailable();
    const durableRepo = this.repoPath(vaultId);
    await this.assertSafeRepositoryPath(durableRepo);
    const quarantineRoot = join(this.config.tempDir, `quarantine-${vaultId}-${randomBytes(8).toString('hex')}`);
    const quarantineRepo = join(quarantineRoot, 'repo.git');
    await mkdir(quarantineRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(quarantineRoot, '.obts-owner.json'), `${JSON.stringify({ vault_id: vaultId })}\n`, { mode: 0o600 });
    try {
      await this.execRaw(['init', '--bare', quarantineRepo]);
      await mkdir(join(quarantineRepo, 'objects', 'info'), { recursive: true, mode: 0o700 });
      await writeFile(join(quarantineRepo, 'objects', 'info', 'alternates'), `${join(durableRepo, 'objects')}\n`, {
        mode: 0o600
      });
      try {
        await this.exec(quarantineRepo, ['unpack-objects', '-q'], packfile, undefined, {
          allowedAlternateObjectStore: join(durableRepo, 'objects')
        });
      } catch (error) {
        if (error instanceof GitCommandError &&
            /early EOF|packfile|pack header|pack has|inflate|bad object|bad packed|bad pack|corrupt|checksum mismatch|invalid pack/iu.test(error.stderr)) {
          throw new GitMalformedPackError();
        }
        throw error;
      }
      await this.fsyncTree(quarantineRepo);
      return await fn({
        commitExists: async (_vaultId, commit) => await this.commitExistsInRepo(quarantineRepo, commit, join(durableRepo, 'objects')),
        readRootIgnoreBlob: async (_vaultId, commit) =>
          await this.readRootIgnoreBlobInRepo(quarantineRepo, commit, join(durableRepo, 'objects')),
        validateTreePathPolicy: async (_vaultId, commit, maxBlobBytes) =>
          await this.validateTreePathPolicyInRepo(quarantineRepo, commit, maxBlobBytes, join(durableRepo, 'objects')),
        validateTreeRootIgnorePolicy: async (_vaultId, commit, maxBlobBytes) =>
          await this.validateTreeRootIgnorePolicyInRepo(quarantineRepo, commit, maxBlobBytes, join(durableRepo, 'objects')),
        isAncestor: async (_vaultId, ancestor, descendant) =>
          await this.isAncestorInRepo(quarantineRepo, ancestor, descendant, join(durableRepo, 'objects')),
        mergeBase: async (_vaultId, left, right) => {
          try {
            return asText((await this.exec(quarantineRepo, ['merge-base', left, right], undefined, undefined, {
              allowedAlternateObjectStore: join(durableRepo, 'objects')
            })).stdout).trim();
          } catch (error) {
            if (error instanceof GitDurabilityError) throw error;
            return null;
          }
        },
        changedPaths: async (_vaultId, base, commit) => await this.changedPathsInRepo(quarantineRepo, base, commit, join(durableRepo, 'objects')),
        listTreePaths: async (_vaultId, commit) => await this.listTreePathsInRepo(quarantineRepo, commit, join(durableRepo, 'objects'))
      });
    } finally {
      await rm(quarantineRoot, { recursive: true, force: true });
    }
  }

  async exportPack(vaultId: string, target: string, have: string | null): Promise<Buffer> {
    const repo = this.repoPath(vaultId);
    const input = have ? `${target}\n^${have}\n` : `${target}\n`;
    const { stdout } = await this.exec(repo, ['pack-objects', '--stdout', '--revs'], Buffer.from(input), undefined, {
      encoding: 'buffer',
      maxBuffer: 512 * 1024 * 1024
    });
    return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  }

  async listTreePaths(vaultId: string, commit: string): Promise<string[]> {
    return await this.listTreePathsInRepo(this.repoPath(vaultId), commit);
  }

  private async listTreePathsInRepo(repo: string, commit: string, alternateObjectStore?: string): Promise<string[]> {
    return (await this.listTreeEntriesInRepo(repo, commit, alternateObjectStore)).map((entry) => entry.path);
  }

  async listTreeEntries(vaultId: string, commit: string, includeDirectories = false): Promise<GitTreeEntry[]> {
    return await this.listTreeEntriesInRepo(this.repoPath(vaultId), commit, undefined, includeDirectories);
  }

  private async listTreeEntriesInRepo(repo: string, commit: string, alternateObjectStore?: string, includeDirectories = false): Promise<GitTreeEntry[]> {
    const cacheKey = `${repo}\0${commit}\0${includeDirectories ? 'tree' : 'blob'}`;
    if (alternateObjectStore !== undefined) return await this.readTreeEntries(repo, commit, includeDirectories, alternateObjectStore);
    return await this.memoizedObjectRead(this.treeCache, cacheKey,
      async () => await this.readTreeEntries(repo, commit, includeDirectories));
  }

  private async readTreeEntries(
    repo: string,
    commit: string,
    includeDirectories: boolean,
    alternateObjectStore?: string
  ): Promise<GitTreeEntry[]> {
    const { stdout } = await this.exec(repo, ['ls-tree', '-r', ...(includeDirectories ? ['-t'] : []), '-l', '-z', commit], undefined, undefined, {
      encoding: 'buffer',
      allowedAlternateObjectStore: alternateObjectStore
    });
    const data = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
    const entries = splitNul(data)
      .filter((entry) => entry.length > 0)
      .map((entry) => {
        const match = /^(\d{6}) (\S+) ([0-9a-f]+)\s+(-|\d+)\t(.+)$/u.exec(entry);
        if (!match?.[1] || !match[2] || !match[3] || !match[4] || !match[5]) {
          throw new GitCommandError('Malformed git tree output.', '');
        }
        return {
          mode: match[1],
          type: match[2],
          oid: match[3],
          size: match[4] === '-' ? null : Number.parseInt(match[4], 10),
          path: match[5]
        };
      });
    return entries;
  }

  async validateTreePathPolicy(vaultId: string, commit: string, maxBlobBytes = Number.POSITIVE_INFINITY): Promise<void> {
    await this.validateTreePathPolicyInRepo(this.repoPath(vaultId), commit, maxBlobBytes);
  }

  async readRootIgnoreBlob(vaultId: string, commit: string): Promise<RootIgnoreBlob> {
    return await this.readRootIgnoreBlobInRepo(this.repoPath(vaultId), commit);
  }

  private async readRootIgnoreBlobInRepo(repo: string, commit: string, alternateObjectStore?: string): Promise<RootIgnoreBlob> {
    const { stdout } = await this.exec(repo, ['ls-tree', '-l', '-z', commit, '--', '.gitignore'], undefined, undefined, {
      encoding: 'buffer',
      allowedAlternateObjectStore: alternateObjectStore
    });
    const entries = (Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout)).toString('utf8').split('\0').filter(Boolean);
    if (entries.length === 0) return { oid: null, bytes: null };
    const match = /^(100644|100755) blob ([0-9a-f]{40,64})\s+(\d+)\t\.gitignore$/u.exec(entries[0] ?? '');
    if (entries.length !== 1 || !match?.[2] || !match[3]) {
      throw new PathPolicyViolation('invalid_root_ignore', 'Root .gitignore must be a regular blob.');
    }
    const size = Number(match[3]);
    if (!Number.isSafeInteger(size) || size > MAX_ROOT_IGNORE_BYTES) {
      throw new PathPolicyViolation('policy_too_large', 'Root .gitignore exceeds the byte limit.');
    }
    const oid = match[2];
    const result = await this.exec(repo, ['cat-file', 'blob', oid], undefined, undefined, {
      encoding: 'buffer',
      maxBuffer: MAX_ROOT_IGNORE_BYTES,
      allowedAlternateObjectStore: alternateObjectStore
    });
    const bytes = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout);
    if (bytes.length !== size) throw new GitCommandError('Root .gitignore blob size does not match its tree entry.', '');
    return { oid, bytes };
  }

  async validateTreeRootIgnorePolicy(vaultId: string, commit: string, maxBlobBytes = Number.POSITIVE_INFINITY): Promise<string | null> {
    return await this.validateTreeRootIgnorePolicyInRepo(this.repoPath(vaultId), commit, maxBlobBytes);
  }

  private async validateTreeRootIgnorePolicyInRepo(
    repo: string,
    commit: string,
    maxBlobBytes = Number.POSITIVE_INFINITY,
    alternateObjectStore?: string
  ): Promise<string | null> {
    await this.validateTreePathPolicyInRepo(repo, commit, maxBlobBytes, alternateObjectStore);
    const { oid, bytes } = await this.readRootIgnoreBlobInRepo(repo, commit, alternateObjectStore);
    const policy = createRootIgnorePolicy(bytes);
    for (const path of await this.listTreePathsInRepo(repo, commit, alternateObjectStore)) {
      if (policy.ignores(path)) {
        throw new PathPolicyViolation('excluded_root_ignore_path', 'Vault path is excluded by root .gitignore.', {
          path,
          root_ignore_oid: oid
        });
      }
    }
    return oid;
  }

  private async validateTreePathPolicyInRepo(
    repo: string,
    commit: string,
    maxBlobBytes = Number.POSITIVE_INFINITY,
    alternateObjectStore?: string
  ): Promise<void> {
    const entries = await this.listTreeEntriesInRepo(repo, commit, alternateObjectStore);
    assertSyncableTreePaths(entries.map((entry) => entry.path));
    for (const entry of entries) {
      if (entry.type !== 'blob' || entry.mode === '120000' || entry.mode === '160000') {
        throw new PathPolicyViolation(
          'unsupported_file_mode',
          'Git tree entries must be regular files; symlinks and submodules cannot be synced.'
        );
      }
      if (entry.size === null || !Number.isSafeInteger(entry.size) || entry.size < 0) {
        throw new PathPolicyViolation('invalid_blob_size', 'Git tree entries must expose a valid blob size.');
      }
      if (entry.size > maxBlobBytes) {
        throw new PathPolicyViolation('file_too_large', 'A file exceeds the configured upload byte limit.', {
          max_upload_bytes: maxBlobBytes
        });
      }
    }
  }

  async changedPaths(vaultId: string, base: string, commit: string): Promise<GitDiffEntry[]> {
    return await this.changedPathsInRepo(this.repoPath(vaultId), base, commit);
  }

  private async changedPathsInRepo(repo: string, base: string, commit: string, alternateObjectStore?: string): Promise<GitDiffEntry[]> {
    if (alternateObjectStore !== undefined) return await this.readChangedPaths(repo, base, commit, alternateObjectStore);
    return await this.memoizedObjectRead(this.changedPathsCache, `${repo}\0${base}\0${commit}`,
      async () => await this.readChangedPaths(repo, base, commit, undefined));
  }

  private async readChangedPaths(repo: string, base: string, commit: string, alternateObjectStore?: string): Promise<GitDiffEntry[]> {
    const { stdout } = await this.exec(repo, ['diff', '--name-status', '-M', '-z', base, commit], undefined, undefined, {
      encoding: 'buffer',
      allowedAlternateObjectStore: alternateObjectStore
    });
    const parts = splitNul(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout)).filter((entry) => entry.length > 0);
    const entries: GitDiffEntry[] = [];
    for (let index = 0; index < parts.length; index += 1) {
      const status = parts[index] ?? '';
      if (status.startsWith('R') || status.startsWith('C')) {
        const oldPath = parts[index + 1];
        const path = parts[index + 2];
        if (oldPath === undefined || path === undefined) {
          throw new GitCommandError('Malformed git diff output.', '');
        }
        entries.push({ status, oldPath, path });
        index += 2;
      } else {
        const path = parts[index + 1];
        if (path === undefined) {
          throw new GitCommandError('Malformed git diff output.', '');
        }
        entries.push({ status, path });
        index += 1;
      }
    }
    return entries;
  }

  async createOverlayMergeCommit(
    vaultId: string,
    base: string,
    currentMain: string,
    deviceCommit: string,
    deviceChanges: GitDiffEntry[],
    mergeSequence: number
  ): Promise<string> {
    const commit = await this.createOverlayMergeCommitObject(vaultId, base, currentMain, deviceCommit, deviceChanges, mergeSequence);
    await this.updateRef(vaultId, 'refs/heads/main', commit, currentMain);
    return commit;
  }

  async createOverlayMergeCommitObject(
    vaultId: string,
    base: string,
    currentMain: string,
    deviceCommit: string,
    deviceChanges: GitDiffEntry[],
    mergeSequence: number,
    deviceId?: string
  ): Promise<string> {
    const repo = this.repoPath(vaultId);
    const tree = await this.createOverlayTree(vaultId, currentMain, deviceCommit, deviceChanges, new Map());
    if (await this.canReuseDeviceCommit(vaultId, currentMain, deviceCommit, tree)) return deviceCommit;
    return asText(
      await this.exec(
        repo,
        [
          'commit-tree',
          tree,
          '-p',
          currentMain,
          '-p',
          deviceCommit,
          '-m',
          `obts: merge device changes\n\nmerge_sequence=${mergeSequence}\nbase=${base}${deviceId ? `\ndevice_id=${deviceId}` : ''}`
        ],
        undefined,
        serverGitEnv('obts-merge')
      ).then((result) => result.stdout)
    ).trim();
  }

  private async createOverlayTree(
    vaultId: string,
    currentMain: string,
    deviceCommit: string,
    deviceChanges: GitDiffEntry[],
    contentOverrides: Map<string, Buffer>
  ): Promise<string> {
    const repo = this.repoPath(vaultId);
    const tempRoot = join(this.config.tempDir, `merge-${vaultId}-${randomBytes(8).toString('hex')}`);
    const workTree = join(tempRoot, 'worktree');
    const indexFile = join(tempRoot, 'index');
    await mkdir(workTree, { recursive: true, mode: 0o700 });
    await writeFile(join(tempRoot, '.obts-owner.json'), `${JSON.stringify({ vault_id: vaultId })}\n`, { mode: 0o600 });

    try {
      const env = { ...process.env, GIT_INDEX_FILE: indexFile };
      await this.exec(repo, ['read-tree', currentMain], undefined, env);
      await this.exec(repo, ['--work-tree', workTree, 'checkout-index', '-a', '-f', '--prefix', `${workTree}/`], undefined, env);

      for (const entry of deviceChanges) {
        if (entry.oldPath !== undefined && entry.oldPath !== entry.path) {
          await rm(join(workTree, entry.oldPath), { recursive: true, force: true });
        }
        if (entry.status.startsWith('D')) {
          await rm(join(workTree, entry.path), { recursive: true, force: true });
        } else {
          const content = contentOverrides.get(entry.path) ?? (await this.readBlobAtPath(vaultId, deviceCommit, entry.path));
          const absolutePath = join(workTree, entry.path);
          await mkdir(dirname(absolutePath), { recursive: true, mode: 0o700 });
          await writeFile(absolutePath, content);
        }
      }
      for (const [path, content] of contentOverrides) {
        if (deviceChanges.some((entry) => entry.path === path && !entry.status.startsWith('D'))) {
          continue;
        }
        const absolutePath = join(workTree, path);
        await mkdir(dirname(absolutePath), { recursive: true, mode: 0o700 });
        await writeFile(absolutePath, content);
      }

      await this.exec(repo, ['--work-tree', workTree, 'add', '-A', '--', '.'], undefined, env);
      return asText(await this.exec(repo, ['write-tree'], undefined, env).then((result) => result.stdout)).trim();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }

  async tryPolicyMergeTree(
    vaultId: string,
    base: string,
    currentMain: string,
    deviceCommit: string,
    deviceChanges: GitDiffEntry[],
    mergedTextPaths: string[],
    authoredBase = base,
    mainRenames: GitMergeRename[] = [],
    metadataRules: MetadataConflictRule[] = [],
    renamePairs: RenamePair[] = []
  ): Promise<MergeTreeResult | null> {
    const repo = this.repoPath(vaultId);
    let tree: string;
    // The explicit ancestor supplies content, not the device delta. Project only
    // K->D onto that ancestor so merge-tree cannot reinterpret inherited history.
    let mergeDevice = deviceCommit;
    if (authoredBase !== base) {
      const proposalTree = await this.createDisjointMergeTree(vaultId, authoredBase, base, deviceCommit);
      mergeDevice = asText((await this.exec(repo, [
        'commit-tree', proposalTree, '-p', base, '-m', 'obts: projected proposal ancestor'
      ], undefined, serverGitEnv('obts-merge'))).stdout).trim();
    }
    if (renamePairs.length > 0) {
      const [mappedBaseTree, mappedMainTree, mappedDeviceTree] = await Promise.all([
        this.createMovedTree(vaultId, base, renamePairs),
        this.createMovedTree(vaultId, currentMain, renamePairs),
        this.createMovedTree(vaultId, mergeDevice, renamePairs)
      ]);
      const mappedBase = await this.createSyntheticCommit(vaultId, mappedBaseTree, base);
      const mappedMain = await this.createSyntheticCommit(vaultId, mappedMainTree, mappedBase);
      const mappedDevice = await this.createSyntheticCommit(vaultId, mappedDeviceTree, mappedBase);
      base = mappedBase;
      currentMain = mappedMain;
      mergeDevice = mappedDevice;
      deviceCommit = mappedDevice;
      deviceChanges = await this.changedPaths(vaultId, base, deviceCommit);
      mergedTextPaths = mergedTextPaths.map((path) => renamePairs.find((pair) => pair.source_path === path)?.destination_path ?? path);
    }
    // `merge-tree --merge-base` needs Git 2.40, above the ADR 0005 baseline. Re-parent both
    // sides onto the explicit ancestor so their only merge base is exactly `base`.
    const [mergeMain, mergeProposal] = await Promise.all([
      this.createMergeSide(vaultId, currentMain, base),
      this.createMergeSide(vaultId, mergeDevice, base)
    ]);
    try {
      const { stdout } = await this.exec(repo, ['merge-tree', '--write-tree', '--no-messages', mergeMain, mergeProposal]);
      tree = asText(stdout).trim();
    } catch (error) {
      if (error instanceof GitDurabilityError) throw error;
      return await this.trySemanticOverlayMergeTree(vaultId, base, authoredBase, currentMain, deviceCommit, deviceChanges, mergedTextPaths, metadataRules);
    }

    if (!/^[0-9a-f]{40}$/u.test(tree)) {
      return await this.trySemanticOverlayMergeTree(vaultId, base, authoredBase, currentMain, deviceCommit, deviceChanges, mergedTextPaths, metadataRules);
    }

    let validation: { contentOverrides: Map<string, Buffer>; semanticKinds: Set<string>; timestampFields: Array<{ path: string; field: string; winner: 'server' | 'device' | 'tie_server' }> };
    try {
      await this.validateTreePathPolicy(vaultId, tree);
      validation = await this.validateMergedTextPaths(vaultId, {
        tree,
        base,
        naturalBase: authoredBase,
        currentMain,
        deviceCommit: renamePairs.length > 0 ? mergeDevice : deviceCommit,
        paths: mergedTextPaths,
        metadataRules
      });
      if (validation.contentOverrides.size > 0) {
        tree = await this.createTreeWithFileContents(vaultId, tree, validation.contentOverrides);
        await this.validateTreePathPolicy(vaultId, tree);
      }
    } catch (error) {
      if (error instanceof GitDurabilityError) throw error;
      return await this.trySemanticOverlayMergeTree(vaultId, base, authoredBase, currentMain, deviceCommit, deviceChanges, mergedTextPaths, metadataRules);
    }

    if (authoredBase !== base) {
      const authoredPaths = new Set(deviceChanges.flatMap((entry) => entry.oldPath ? [entry.oldPath, entry.path] : [entry.path]));
      const authorizedPaths = new Set(authoredPaths);
      // Pairs are confirmed against K, not the older content ancestor. Only
      // modifications/deletions of K-existing sources can follow those renames;
      // additions/resurrections must never authorize an inherited destination.
      const changedExistingSources = new Set(deviceChanges.flatMap((entry) =>
        entry.status.startsWith('R') && entry.oldPath ? [entry.oldPath]
          : entry.status.startsWith('M') || entry.status.startsWith('D') ? [entry.path] : []));
      for (const rename of mainRenames) {
        if (changedExistingSources.has(rename.sourcePath)) authorizedPaths.add(rename.targetPath);
      }
      const nativeTree = tree;
      tree = await this.createDisjointMergeTree(vaultId, currentMain, currentMain, nativeTree, authorizedPaths);
      // Never settle D as a parent while silently dropping an unexplained native
      // result. Include the authored sources so conflict recovery owns their bytes.
      const [nativeChanges, droppedChanges] = await Promise.all([
        this.changedPaths(vaultId, currentMain, nativeTree),
        this.changedPaths(vaultId, tree, nativeTree)
      ]);
      const outsidePaths = nativeChanges
        .flatMap((entry) => entry.oldPath ? [entry.oldPath, entry.path] : [entry.path])
        .filter((path) => !authorizedPaths.has(path));
      if (outsidePaths.length > 0 || droppedChanges.length > 0) {
        const droppedPaths = droppedChanges.flatMap((entry) => entry.oldPath ? [entry.oldPath, entry.path] : [entry.path]);
        throw new GitMergeOwnershipError([...new Set([...authoredPaths, ...outsidePaths, ...droppedPaths])].sort());
      }
    }
    return {
      tree,
      validatorResults: {
        native_git_merge: 'clean',
        conflict_markers: 'absent',
        overlapping_path_count: mergedTextPaths.length,
        ...(validation.semanticKinds.size > 0
          ? { semantic_merge_kinds: [...validation.semanticKinds].sort() }
          : {}),
        ...(validation.timestampFields.length > 0 ? { metadata_timestamp_fields: validation.timestampFields } : {})
      }
    };
  }

  private async createSyntheticCommit(vaultId: string, tree: string, parent: string): Promise<string> {
    const repo = this.repoPath(vaultId);
    return asText((await this.exec(repo, ['commit-tree', tree, '-p', parent, '-m', 'obts: mapped rename proposal'],
      undefined, serverGitEnv('obts-merge'))).stdout).trim();
  }

  private async createMergeSide(vaultId: string, commit: string, base: string): Promise<string> {
    return asText((await this.exec(this.repoPath(vaultId), ['commit-tree', `${commit}^{tree}`, '-p', base, '-m', 'obts: explicit-base merge side'],
      undefined, serverGitEnv('obts-merge'))).stdout).trim();
  }

  private async createMovedTree(vaultId: string, commit: string, pairs: RenamePair[]): Promise<string> {
    const repo = this.repoPath(vaultId);
    const entries = await this.listTreeEntries(vaultId, commit, true);
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    const sourceDeletions: string[] = [];
    const moved: Array<{ mode: string; oid: string; path: string }> = [];
    for (const pair of pairs) {
      const source = byPath.get(pair.source_path);
      if (!source) continue;
      if (byPath.has(pair.destination_path)) throw new GitCommandError('Rename destination is occupied.', '');
      sourceDeletions.push(pair.source_path);
      moved.push({ mode: source.mode, oid: source.oid, path: pair.destination_path });
    }
    if (sourceDeletions.length === 0) return await this.treeHash(vaultId, commit);
    const tempRoot = join(this.config.tempDir, `rename-tree-${vaultId}-${randomBytes(8).toString('hex')}`);
    const indexFile = join(tempRoot, 'index');
    const env = { GIT_INDEX_FILE: indexFile };
    await mkdir(tempRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(tempRoot, '.obts-owner.json'), `${JSON.stringify({ vault_id: vaultId })}\n`, { mode: 0o600 });
    try {
      await this.exec(repo, ['read-tree', commit], undefined, env);
      const updates = [
        ...sourceDeletions.map((path) => `0 ${ZERO_OID}\t${path}\0`),
        ...moved.map((entry) => `${entry.mode} ${entry.oid}\t${entry.path}\0`)
      ];
      await this.exec(repo, ['update-index', '-z', '--index-info'], Buffer.from(updates.join(''), 'utf8'), env);
      return asText((await this.exec(repo, ['write-tree'], undefined, env)).stdout).trim();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }

  async createDisjointMergeTree(
    vaultId: string,
    base: string,
    currentMain: string,
    deviceCommit: string,
    selectedPaths?: Set<string>
  ): Promise<string> {
    const repo = this.repoPath(vaultId);
    const tempRoot = join(this.config.tempDir, `merge-${vaultId}-${randomBytes(8).toString('hex')}`);
    const indexFile = join(tempRoot, 'index');
    const env = { GIT_INDEX_FILE: indexFile };
    await mkdir(tempRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(tempRoot, '.obts-owner.json'), `${JSON.stringify({ vault_id: vaultId })}\n`, { mode: 0o600 });
    try {
      await this.exec(repo, ['read-tree', currentMain], undefined, env);
      const { stdout } = await this.exec(
        repo,
        ['diff-tree', '-r', '--raw', '-z', '--no-renames', base, deviceCommit],
        undefined,
        undefined,
        { encoding: 'buffer' }
      );
      const parts = splitNul(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      if (parts.at(-1) === '') parts.pop();
      if (parts.length % 2 !== 0) throw new GitCommandError('Malformed raw Git tree diff.', '');
      const indexEntries: Buffer[] = [];
      for (let index = 0; index < parts.length; index += 2) {
        const header = parts[index] ?? '';
        const path = parts[index + 1];
        const match = /^:\d{6} (\d{6}) [0-9a-f]{40} ([0-9a-f]{40}) ([A-Z])$/u.exec(header);
        if (!match?.[1] || !match[2] || !match[3] || path === undefined || path.length === 0) {
          throw new GitCommandError('Malformed raw Git tree diff.', '');
        }
        if (selectedPaths && !selectedPaths.has(path)) continue;
        const entry = match[3] === 'D'
          ? `0 ${ZERO_OID}\t${path}\0`
          : `${match[1]} ${match[2]}\t${path}\0`;
        indexEntries.push(Buffer.from(entry, 'utf8'));
      }
      if (indexEntries.length > 0) {
        await this.exec(repo, ['update-index', '-z', '--index-info'], Buffer.concat(indexEntries), env);
      }
      const tree = asText((await this.exec(repo, ['write-tree'], undefined, env)).stdout).trim();
      if (!/^[0-9a-f]{40}$/u.test(tree)) throw new GitCommandError('Git did not produce a disjoint merge tree.', '');
      await this.validateTreePathPolicy(vaultId, tree);
      return tree;
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }

  async createMergeCommitFromTree(input: {
    vaultId: string;
    tree: string;
    base: string;
    currentMain: string;
    deviceCommit: string;
    mergeSequence: number;
    strategy: 'disjoint_overlay' | 'native_clean' | 'semantic_clean';
  }): Promise<string> {
    const commit = await this.createMergeCommitObjectFromTree(input);
    await this.updateRef(input.vaultId, 'refs/heads/main', commit, input.currentMain);
    return commit;
  }

  async createMergeCommitObjectFromTree(input: {
    vaultId: string;
    tree: string;
    base: string;
    currentMain: string;
    deviceCommit: string;
    mergeSequence: number;
    deviceId?: string;
    strategy: 'disjoint_overlay' | 'native_clean' | 'semantic_clean';
  }): Promise<string> {
    const repo = this.repoPath(input.vaultId);
    if (await this.canReuseDeviceCommit(input.vaultId, input.currentMain, input.deviceCommit, input.tree)) return input.deviceCommit;
    return asText(
      await this.exec(
        repo,
        [
          'commit-tree',
          input.tree,
          '-p',
          input.currentMain,
          '-p',
          input.deviceCommit,
          '-m',
          `obts: merge device changes\n\nmerge_sequence=${input.mergeSequence}\nbase=${input.base}\nstrategy=${input.strategy}${input.deviceId ? `\ndevice_id=${input.deviceId}` : ''}`
        ],
        undefined,
        serverGitEnv('obts-merge')
      ).then((result) => result.stdout)
    ).trim();
  }

  private async canReuseDeviceCommit(vaultId: string, currentMain: string, deviceCommit: string, integratedTree: string): Promise<boolean> {
    // Selection happens after policy integration computes its tree. The caller
    // still validates the target and journals it before the ordinary main CAS.
    const { stdout } = await this.exec(this.repoPath(vaultId), ['show', '-s', '--format=%T%n%P', deviceCommit]);
    const [tree, parents] = asText(stdout).trim().split('\n');
    return tree === integratedTree && parents === currentMain;
  }

  async createTreeFromCommitWithChanges(input: {
    vaultId: string;
    sourceCommit: string;
    writes: Map<string, Buffer>;
    deletes?: string[];
  }): Promise<string> {
    const sourceTree = await this.treeHash(input.vaultId, input.sourceCommit);
    return await this.createTreeWithFileContents(input.vaultId, sourceTree, input.writes, input.deletes ?? []);
  }

  async createTreeFromCommitWithOverlayChanges(input: {
    vaultId: string;
    sourceCommit: string;
    deviceCommit: string;
    deviceChanges: GitDiffEntry[];
  }): Promise<string> {
    return await this.createOverlayTree(input.vaultId, input.sourceCommit, input.deviceCommit, input.deviceChanges, new Map());
  }

  async createTreeFromTreeWithChanges(input: {
    vaultId: string;
    sourceTree: string;
    writes: Map<string, Buffer>;
    deletes?: string[];
  }): Promise<string> {
    return await this.createTreeWithFileContents(input.vaultId, input.sourceTree, input.writes, input.deletes ?? []);
  }

  async createResolutionMergeCommitObject(input: {
    vaultId: string;
    tree: string;
    expectedMain: string;
    deviceCommit: string;
    conflictId: string;
    resolutionKind: string;
    deviceId?: string;
    userId?: string;
  }): Promise<string> {
    const repo = this.repoPath(input.vaultId);
    return asText(
      await this.exec(
        repo,
        [
          'commit-tree',
          input.tree,
          '-p',
          input.expectedMain,
          '-p',
          input.deviceCommit,
          '-m',
          `obts: resolve conflict ${input.conflictId}\n\nconflict_id=${input.conflictId}\nresolution=${input.resolutionKind}${input.deviceId ? `\ndevice_id=${input.deviceId}` : ''}${input.userId ? `\nuser_id=${input.userId}` : ''}`
        ],
        undefined,
        serverGitEnv('obts-resolution')
      ).then((result) => result.stdout)
    ).trim();
  }

  async readBlobAtPath(vaultId: string, commit: string, path: string): Promise<Buffer> {
    const repo = this.repoPath(vaultId);
    const { stdout } = await this.exec(repo, ['show', `${commit}:${path}`], undefined, undefined, {
      encoding: 'buffer',
      maxBuffer: 512 * 1024 * 1024
    });
    return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  }

  async readBlobsByOid(vaultId: string, oids: string[]): Promise<Map<string, Buffer>> {
    const unique = [...new Set(oids)];
    const blobs = new Map<string, Buffer>();
    if (unique.length === 0) return blobs;
    const repo = this.repoPath(vaultId);
    const { stdout } = await this.exec(repo, ['cat-file', '--batch'], Buffer.from(`${unique.join('\n')}\n`, 'utf8'), undefined, {
      encoding: 'buffer',
      maxBuffer: 1024 * 1024 * 1024
    });
    const data = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
    let offset = 0;
    while (offset < data.length) {
      const newline = data.indexOf(0x0a, offset);
      if (newline < 0) throw new GitCommandError('Malformed git cat-file output.', '');
      const match = /^([0-9a-f]+) blob (\d+)$/u.exec(data.subarray(offset, newline).toString('utf8'));
      if (!match?.[1] || !match[2]) throw new GitCommandError('Expected git blob object.', '');
      const size = Number.parseInt(match[2], 10);
      blobs.set(match[1], data.subarray(newline + 1, newline + 1 + size));
      offset = newline + 1 + size + 1;
    }
    return blobs;
  }

  /**
   * Reads the requested blobs in bulk, omitting missing, non-blob, and over-`maxBytes` objects.
   * Callers treat an omitted object the same as an unreadable path.
   */
  async readBlobsByOidIfPresent(
    vaultId: string,
    oids: string[],
    options: { maxBytes?: number } = {}
  ): Promise<Map<string, Buffer>> {
    const unique = [...new Set(oids)];
    const blobs = new Map<string, Buffer>();
    if (unique.length === 0) return blobs;
    const repo = this.repoPath(vaultId);
    let selected = unique;
    if (options.maxBytes !== undefined) {
      const maxBytes = options.maxBytes;
      const { stdout } = await this.exec(repo, ['cat-file', '--batch-check'], Buffer.from(`${unique.join('\n')}\n`, 'utf8'));
      const lines = (Buffer.isBuffer(stdout) ? stdout.toString('utf8') : stdout).split('\n');
      const eligible: string[] = [];
      for (const line of lines) {
        const match = /^([0-9a-f]+) blob (\d+)$/u.exec(line);
        if (!match?.[1] || match[2] === undefined) continue;
        const size = Number.parseInt(match[2], 10);
        if (Number.isSafeInteger(size) && size <= maxBytes) eligible.push(match[1]);
      }
      selected = eligible;
      if (selected.length === 0) return blobs;
    }
    const { stdout } = await this.exec(repo, ['cat-file', '--batch'], Buffer.from(`${selected.join('\n')}\n`, 'utf8'), undefined, {
      encoding: 'buffer',
      maxBuffer: 1024 * 1024 * 1024
    });
    const data = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
    let offset = 0;
    while (offset < data.length) {
      const newline = data.indexOf(0x0a, offset);
      if (newline < 0) throw new GitCommandError('Malformed git cat-file output.', '');
      const header = data.subarray(offset, newline).toString('utf8');
      const match = /^([0-9a-f]+) (blob|tree|commit|tag) (\d+)$/u.exec(header);
      if (match?.[1] && match[2] && match[3] !== undefined) {
        const size = Number.parseInt(match[3], 10);
        const contentStart = newline + 1;
        const contentEnd = contentStart + size;
        if (!Number.isSafeInteger(size) || contentEnd > data.length) {
          throw new GitCommandError('Malformed git cat-file output.', '');
        }
        if (match[2] === 'blob') blobs.set(match[1], data.subarray(contentStart, contentEnd));
        offset = contentEnd + 1;
        continue;
      }
      if (header.endsWith(' missing') || header.endsWith(' ambiguous')) {
        offset = newline + 1;
        continue;
      }
      throw new GitCommandError('Malformed git cat-file output.', '');
    }
    return blobs;
  }

  /** Builds a tree from `sourceCommit` by removing paths and staging exact entries without a worktree. */
  async createTreeFromIndexEntries(input: {
    vaultId: string;
    sourceCommit: string;
    deletes: string[];
    entries: Array<{ path: string; mode: string; oid?: string; content?: Buffer }>;
  }): Promise<string> {
    const repo = this.repoPath(input.vaultId);
    const tempRoot = join(this.config.tempDir, `index-tree-${input.vaultId}-${randomBytes(8).toString('hex')}`);
    const env = { GIT_INDEX_FILE: join(tempRoot, 'index') };
    await mkdir(tempRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(tempRoot, '.obts-owner.json'), `${JSON.stringify({ vault_id: input.vaultId })}\n`, { mode: 0o600 });
    try {
      await this.exec(repo, ['read-tree', input.sourceCommit], undefined, env);
      const updates = input.deletes.map((path) => `0 ${ZERO_OID}\t${path}\0`);
      for (const entry of input.entries) {
        const oid = entry.content === undefined
          ? entry.oid
          : asText((await this.exec(repo, ['hash-object', '-w', '--stdin'], entry.content)).stdout).trim();
        if (!oid || !/^[0-9a-f]{40}$/u.test(oid)) throw new GitCommandError('Index entry has no object identity.', '');
        updates.push(`${entry.mode} ${oid}\t${entry.path}\0`);
      }
      if (updates.length > 0) {
        await this.exec(repo, ['update-index', '-z', '--index-info'], Buffer.from(updates.join(''), 'utf8'), env);
      }
      return asText((await this.exec(repo, ['write-tree'], undefined, env)).stdout).trim();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }

  async readBlobAtPathIfPresent(vaultId: string, commit: string, path: string): Promise<Buffer | null> {
    try {
      return await this.readBlobAtPath(vaultId, commit, path);
    } catch (error) {
      if (error instanceof GitDurabilityError) throw error;
      return null;
    }
  }

  async sourceDiffForPath(vaultId: string, leftCommit: string | null, rightCommit: string, path: string): Promise<string> {
    const repo = this.repoPath(vaultId);
    const args =
      leftCommit === null
        ? ['show', '--format=', '--no-ext-diff', rightCommit, '--', path]
        : ['diff', '--no-ext-diff', leftCommit, rightCommit, '--', path];
    try {
      const { stdout } = await this.exec(repo, args, undefined, undefined, {
        maxBuffer: 16 * 1024 * 1024
      });
      return asText(stdout);
    } catch (error) {
      if (error instanceof GitDurabilityError) throw error;
      return '';
    }
  }

  async historyForPath(vaultId: string, commit: string, path: string, limit: number): Promise<GitHistoryCommit[]> {
    const repo = this.repoPath(vaultId);
    const format = '%H%x1f%P%x1f%T%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b%x1e';
    const { stdout } = await this.exec(
      repo,
      ['log', '--follow', `--max-count=${limit}`, `--format=${format}`, commit, '--', path],
      undefined,
      undefined,
      { maxBuffer: 16 * 1024 * 1024 }
    );
    return parseHistoryOutput(asText(stdout), path);
  }

  async firstParentHistory(vaultId: string, commit: string): Promise<GitHistoryCommit[]> {
    const repo = this.repoPath(vaultId);
    const format = '%H%x1f%P%x1f%T%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b%x1e';
    const { stdout } = await this.exec(
      repo,
      ['log', '--first-parent', `--format=${format}`, commit],
      undefined,
      undefined,
      { maxBuffer: 64 * 1024 * 1024 }
    );
    return parseHistoryOutput(asText(stdout), null);
  }

  async firstParentOf(vaultId: string, commit: string): Promise<string | null> {
    const repo = this.repoPath(vaultId);
    const { stdout } = await this.exec(repo, ['show', '-s', '--format=%P', commit]);
    return asText(stdout).trim().split(/\s+/u).filter(Boolean)[0] ?? null;
  }

  /**
   * One page of canonical first-parent history, newest first. `before` continues a page strictly below that
   * commit so the dashboard can page the commit list without loading the whole log.
   */
  async firstParentPage(vaultId: string, options: { before?: string | null; limit: number }): Promise<GitHistoryCommit[]> {
    const repo = this.repoPath(vaultId);
    const format = '%H%x1f%P%x1f%T%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b%x1e';
    const { stdout } = await this.exec(
      repo,
      [
        'log',
        '--first-parent',
        `--max-count=${options.limit}`,
        ...(options.before ? ['--skip=1'] : []),
        `--format=${format}`,
        options.before ?? 'refs/heads/main'
      ],
      undefined,
      undefined,
      { maxBuffer: 64 * 1024 * 1024 }
    );
    return parseHistoryOutput(asText(stdout), null);
  }

  /** One commit's identity, subject and trailers; null when the object is not a commit in this vault. */
  async commitDetails(vaultId: string, commit: string): Promise<GitHistoryCommit | null> {
    const repo = this.repoPath(vaultId);
    const format = '%H%x1f%P%x1f%T%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b%x1e';
    try {
      const { stdout } = await this.exec(repo, ['show', '-s', `--format=${format}`, commit]);
      return parseHistoryOutput(asText(stdout), null)[0] ?? null;
    } catch (error) {
      if (error instanceof GitDurabilityError) throw error;
      return null;
    }
  }

  async createMainCommitFromTree(input: {
    vaultId: string;
    tree: string;
    parentMain: string;
    subject: string;
    body: string;
    actor: string;
  }): Promise<string> {
    const repo = this.repoPath(input.vaultId);
    return asText(
      await this.exec(
        repo,
        ['commit-tree', input.tree, '-p', input.parentMain, '-m', `${input.subject}\n\n${input.body}`],
        undefined,
        serverGitEnv(input.actor)
      ).then((result) => result.stdout)
    ).trim();
  }

  async createHistoryRestoreMergeCommitObject(input: {
    vaultId: string;
    tree: string;
    expectedMain: string;
    sourceCommit: string;
    path: string;
    sourcePath: string;
    userId?: string;
  }): Promise<string> {
    const repo = this.repoPath(input.vaultId);
    return asText(
      await this.exec(
        repo,
        [
          'commit-tree',
          input.tree,
          '-p',
          input.expectedMain,
          '-p',
          input.sourceCommit,
          '-m',
          [
            `obts: restore ${input.path}`,
            '',
            `source_commit=${input.sourceCommit}`,
            `path=${input.path}`,
            `source_path=${input.sourcePath}`,
            ...(input.userId ? [`user_id=${input.userId}`] : [])
          ].join('\n')
        ],
        undefined,
        serverGitEnv('obts-history')
      ).then((result) => result.stdout)
    ).trim();
  }

  /**
   * The forward commit that reverts an earlier one. The reverted commit becomes the second parent, exactly as
   * restore and resolution pin their source commit, so the reverted tree stays reachable and reverting a
   * revert stays an ordinary revert.
   */
  async createRevertMergeCommitObject(input: {
    vaultId: string;
    tree: string;
    expectedMain: string;
    revertedCommit: string;
    subject: string;
    resolutionKind: string;
    userId?: string;
  }): Promise<string> {
    const repo = this.repoPath(input.vaultId);
    return asText(
      await this.exec(
        repo,
        [
          'commit-tree',
          input.tree,
          '-p',
          input.expectedMain,
          '-p',
          input.revertedCommit,
          '-m',
          [
            input.subject,
            '',
            `revert_of=${input.revertedCommit}`,
            `revert_kind=${input.resolutionKind}`,
            ...(input.userId ? [`user_id=${input.userId}`] : [])
          ].join('\n')
        ],
        undefined,
        serverGitEnv('obts-revert')
      ).then((result) => result.stdout)
    ).trim();
  }

  /**
   * Incrementally consolidates packs and refreshes the commit-graph without making any reachability
   * decision, so it can never drop an object the store holds (OBTS-PER-MAINT-001).
   *
   * Git 2.39 accepts `--geometric` only without `-a`/`-A`: geometric repacking is not driven by
   * reachability. It rolls the packs below the geometric cut plus every loose object into replacement
   * packs, and, with `-d`, deletes exactly those superseded packs whose complete object set the
   * replacement pack already contains (`prune-packed` likewise removes only loose objects a pack holds).
   * Unreachable objects -- conflict/device history, quarantine-only material, objects no ref reaches
   * yet -- therefore survive. `-c core.fsync=all` hardens the replacement packs and index before Git
   * removes the packs they supersede; the trailing tree sync keeps the repository's own durability
   * barrier. Removing unreachable objects stays the explicit `runMaintenance` action.
   */
  async compactRepository(vaultId: string): Promise<{ repackMs: number; commitGraphMs: number }> {
    this.assertDurabilityAvailable();
    const repo = this.repoPath(vaultId);
    const harden = ['-c', 'core.fsync=all', '-c', 'core.fsyncMethod=fsync'];
    const repackStarted = Date.now();
    await this.exec(repo, [...harden, 'repack', '-d', '--geometric=2', '-q'], undefined, undefined, {
      maxBuffer: 16 * 1024 * 1024
    });
    const repackMs = Date.now() - repackStarted;
    const commitGraphStarted = Date.now();
    await this.exec(repo, [...harden, 'commit-graph', 'write', '--reachable', '--no-progress'], undefined, undefined, {
      maxBuffer: 16 * 1024 * 1024
    });
    const commitGraphMs = Date.now() - commitGraphStarted;
    await this.fsyncTree(repo);
    return { repackMs, commitGraphMs };
  }

  /**
   * Explicit owner-initiated maintenance: verify, repack everything into one pack, and prune
   * unreachable objects. This is the only server path allowed to remove unreachable objects; the
   * automatic consolidation (`compactRepository`) deliberately never does (OBTS-PER-MAINT-001).
   */
  async runMaintenance(vaultId: string): Promise<string> {
    this.assertDurabilityAvailable();
    const repo = this.repoPath(vaultId);
    await this.exec(repo, ['fsck', '--strict', '--no-dangling'], undefined, undefined, { maxBuffer: 16 * 1024 * 1024 });
    await this.exec(repo, ['repack', '-A', '-d'], undefined, undefined, { maxBuffer: 16 * 1024 * 1024 });
    await this.exec(repo, ['prune', '--expire=now'], undefined, undefined, { maxBuffer: 16 * 1024 * 1024 });
    await this.exec(repo, ['fsck', '--strict', '--no-dangling'], undefined, undefined, { maxBuffer: 16 * 1024 * 1024 });
    await this.fsyncTree(repo);
    return 'Git integrity verification, repack, and unreachable-object pruning completed.';
  }

  async treeHash(vaultId: string, commit: string): Promise<string> {
    const repo = this.repoPath(vaultId);
    const { stdout } = await this.exec(repo, ['show', '-s', '--format=%T', commit]);
    return asText(stdout).trim();
  }

  async objectSize(vaultId: string, oid: string): Promise<number> {
    return await this.objectSizeInRepo(this.repoPath(vaultId), oid);
  }

  private async objectSizeInRepo(repo: string, oid: string): Promise<number> {
    const { stdout } = await this.exec(repo, ['cat-file', '-s', oid]);
    return Number.parseInt(asText(stdout).trim(), 10);
  }

  private async createTreeWithFileContents(
    vaultId: string,
    sourceTree: string,
    files: Map<string, Buffer>,
    deletes: string[] = []
  ): Promise<string> {
    const repo = this.repoPath(vaultId);
    const tempRoot = join(this.config.tempDir, `semantic-merge-${vaultId}-${randomBytes(8).toString('hex')}`);
    const workTree = join(tempRoot, 'worktree');
    const indexFile = join(tempRoot, 'index');
    await mkdir(workTree, { recursive: true, mode: 0o700 });
    await writeFile(join(tempRoot, '.obts-owner.json'), `${JSON.stringify({ vault_id: vaultId })}\n`, { mode: 0o600 });

    try {
      const env = { ...process.env, GIT_INDEX_FILE: indexFile };
      await this.exec(repo, ['read-tree', sourceTree], undefined, env);
      await this.exec(repo, ['--work-tree', workTree, 'checkout-index', '-a', '-f', '--prefix', `${workTree}/`], undefined, env);
      for (const path of deletes) {
        await rm(join(workTree, path), { recursive: true, force: true });
      }
      for (const [path, content] of files) {
        const absolutePath = join(workTree, path);
        await mkdir(dirname(absolutePath), { recursive: true, mode: 0o700 });
        await writeFile(absolutePath, content);
      }
      // Stage the requested tree even if its own .gitignore excludes a write; the caller validates the complete result.
      await this.exec(repo, ['--work-tree', workTree, 'add', '-f', '-A', '--', '.'], undefined, env);
      return asText((await this.exec(repo, ['write-tree'], undefined, env)).stdout).trim();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }

  private async fsyncTree(path: string): Promise<void> {
    try {
      await fsyncDurableTree(path, this.persistence);
    } catch (error) {
      this.durabilityUncertain = true;
      throw new GitDurabilityError('Git repository durability could not be confirmed.', { cause: error });
    }
  }

  private async fsyncDirectory(path: string): Promise<void> {
    try {
      await fsyncDurableDirectory(path, this.persistence);
    } catch (error) {
      this.durabilityUncertain = true;
      throw new GitDurabilityError('Git repository parent durability could not be confirmed.', { cause: error });
    }
  }

  async exec(
    repo: string,
    args: string[],
    input?: Buffer,
    extraEnv?: NodeJS.ProcessEnv,
    options: { encoding?: BufferEncoding | 'buffer'; maxBuffer?: number; allowedAlternateObjectStore?: string | undefined } = {}
  ): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> {
    this.assertDurabilityAvailable();
    const { allowedAlternateObjectStore, encoding, maxBuffer } = options;
    await this.assertSafeRepositoryPath(repo, allowedAlternateObjectStore);
    return this.execRaw(
      ['--git-dir', repo, ...args],
      input,
      extraEnv,
      {
        ...(encoding === undefined ? {} : { encoding }),
        ...(maxBuffer === undefined ? {} : { maxBuffer })
      }
    );
  }

  private async assertSafeRepositoryPath(repo: string, alternateObjectStore?: string): Promise<void> {
    this.assertDurabilityAvailable();
    const info = await lstat(repo);
    if (info.isSymbolicLink() || !info.isDirectory() || !(await this.isBareRepositoryShapeInRepo(repo, alternateObjectStore ?? null))) {
      throw new GitCommandError('Git repository is not a safe bare repository.', '');
    }
  }

  private async isBareRepositoryShapeInRepo(repo: string, alternateObjectStore: string | null): Promise<boolean> {
    try {
      if (await this.containsSymbolicLink(repo)) return false;
      const required = [
        { name: 'HEAD', directory: false },
        { name: 'config', directory: false },
        { name: 'objects', directory: true },
        { name: 'refs', directory: true }
      ];
      for (const entry of required) {
        const info = await lstat(join(repo, entry.name));
        if (info.isSymbolicLink() || info.isDirectory() !== entry.directory || (!entry.directory && !info.isFile())) return false;
      }
      return await this.hasSafeAlternates(repo, alternateObjectStore);
    } catch {
      return false;
    }
  }

  private async hasSafeAlternates(repo: string, alternateObjectStore: string | null): Promise<boolean> {
    const alternatesPath = join(repo, 'objects', 'info', 'alternates');
    let info;
    try {
      info = await lstat(alternatesPath);
    } catch (error) {
      return isMissing(error);
    }
    if (info.isSymbolicLink() || !info.isFile()) return false;
    const content = await readFile(alternatesPath);
    if (content.byteLength > 64 * 1024) return false;
    const expectedPath = resolve(alternateObjectStore ?? join(repo, 'objects'));
    const expectedRealPath = await realpath(expectedPath);
    for (const line of content.toString('utf8').split(/\r?\n/u)) {
      const alternate = line.trim();
      if (alternate.length === 0 || alternate.includes('\u0000')) continue;
      if (await realpath(resolve(dirname(alternatesPath), alternate)) !== expectedRealPath) return false;
    }
    return true;
  }

  private async containsSymbolicLink(path: string): Promise<boolean> {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return true;
    if (!info.isDirectory()) return false;
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) return true;
      if (!entry.isDirectory()) continue;
      try {
        if (await this.containsSymbolicLink(join(path, entry.name))) return true;
      } catch (error) {
        // A concurrent Git command removes object and ref directories. One that
        // was listed and is gone now is not a symlink.
        if (!isMissing(error)) throw error;
      }
    }
    return false;
  }

  private async execRaw(
    args: string[],
    input?: Buffer,
    extraEnv?: NodeJS.ProcessEnv,
    options: { encoding?: BufferEncoding | 'buffer'; maxBuffer?: number } = {},
    allowWhenDurabilityUncertain = false
  ): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> {
    if (!allowWhenDurabilityUncertain) this.assertDurabilityAvailable();
    const maxBuffer = options.maxBuffer ?? 64 * 1024 * 1024;
    const subcommand = gitSubcommandName(args.slice(args[0] === '--git-dir' ? 2 : 0));
    return await observeGitCommand(async () => await new Promise<{ stdout: string | Buffer; stderr: string | Buffer }>((resolve, reject) => {
      const child = spawn(this.config.gitBinary, args, {
        env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
        stdio: ['pipe', 'pipe', 'pipe']
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;

      const fail = (error: Error): void => {
        if (!settled) {
          settled = true;
          child.kill('SIGKILL');
          reject(error);
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes > maxBuffer) {
          fail(new GitCommandError(`git ${args.join(' ')} exceeded stdout buffer`, ''));
          return;
        }
        stdoutChunks.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.byteLength;
        if (stderrBytes <= maxBuffer) {
          stderrChunks.push(chunk);
        }
      });
      child.on('error', fail);
      child.on('close', (code) => {
        if (settled) {
          return;
        }
        settled = true;
        const stdout = Buffer.concat(stdoutChunks);
        const stderr = Buffer.concat(stderrChunks);
        if (code !== 0) {
          reject(new GitCommandError(`git ${args.join(' ')} failed`, stderr.toString('utf8'), code));
          return;
        }
        if (options.encoding === 'buffer') {
          resolve({ stdout, stderr });
        } else {
          const encoding = options.encoding ?? 'utf8';
          resolve({ stdout: stdout.toString(encoding), stderr: stderr.toString(encoding) });
        }
      });

      if (input !== undefined) {
        child.stdin.end(input);
      } else {
        child.stdin.end();
      }
    }), subcommand);
  }

  private async validateMergedTextPaths(
    vaultId: string,
    input: { tree: string; base: string; naturalBase: string; currentMain: string; deviceCommit: string; paths: string[]; metadataRules: MetadataConflictRule[] }
  ): Promise<{ contentOverrides: Map<string, Buffer>; semanticKinds: Set<string>; timestampFields: Array<{ path: string; field: string; winner: 'server' | 'device' | 'tie_server' }> }> {
    const contentOverrides = new Map<string, Buffer>();
    const semanticKinds = new Set<string>();
    const timestampFields: Array<{ path: string; field: string; winner: 'server' | 'device' | 'tie_server' }> = [];
    const candidatePaths = new Set((await this.listTreeEntries(vaultId, input.tree)).map((entry) => entry.path));
    for (const path of input.paths) {
      if (!candidatePaths.has(path)) continue;
      const mergedText = await this.readTextAtPathIfPresent(vaultId, input.tree, path);
      if (mergedText === null) {
        if (path.endsWith('.md')) throw new GitCommandError('Overlapping Markdown candidate is not valid UTF-8.', '');
        continue;
      }
      const text = mergedText;
      if (text.includes('<<<<<<<') || text.includes('=======') || text.includes('>>>>>>>')) {
        throw new GitCommandError('Merged text contains conflict markers.', '');
      }
      const baseText = await this.readTextAtPathIfPresent(vaultId, input.base, path);
      const currentText = await this.readTextAtPathIfPresent(vaultId, input.currentMain, path);
      const deviceText = await this.readTextAtPathIfPresent(vaultId, input.deviceCommit, path);
      if (path.endsWith('.md') && (baseText === null || currentText === null || deviceText === null)) {
        throw new GitCommandError('Overlapping Markdown inputs are absent or unreadable.', '');
      }
      if (path.endsWith('.md') && baseText !== null && currentText !== null && deviceText !== null) {
        const timestampMerge = mergeLatestTimestampFrontmatter(currentText, deviceText, input.metadataRules);
        assertMarkdownMergeAllowed(
          baseText,
          currentText,
          deviceText,
          timestampMerge ? new Set(input.metadataRules.map((rule) => rule.field)) : new Set()
        );
        if (timestampMerge) {
          contentOverrides.set(path, Buffer.from(timestampMerge.content, 'utf8'));
          semanticKinds.add('markdown_frontmatter_timestamp');
          timestampFields.push(...timestampMerge.fields.map((field) => ({ path, ...field })));
        }
      }
      if (path.endsWith('.canvas')) {
        assertValidJsonCanvas(text);
        if (baseText !== null && currentText !== null && deviceText !== null) {
          const naturalText = await this.readTextAtPathIfPresent(vaultId, input.naturalBase, path);
          contentOverrides.set(path, Buffer.from(semanticMergeFile(path, { baseText, naturalText, currentText, deviceText }), 'utf8'));
          semanticKinds.add('json_canvas');
        }
      }
      if (path.endsWith('.base') && baseText !== null && currentText !== null && deviceText !== null) {
        const naturalText = await this.readTextAtPathIfPresent(vaultId, input.naturalBase, path);
        contentOverrides.set(path, Buffer.from(semanticMergeFile(path, { baseText, naturalText, currentText, deviceText }), 'utf8'));
        semanticKinds.add('obsidian_bases');
      }
    }
    return { contentOverrides, semanticKinds, timestampFields };
  }

  private async readTextAtPathIfPresent(vaultId: string, treeish: string, path: string): Promise<string | null> {
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
        .decode(await this.readBlobAtPath(vaultId, treeish, path));
    } catch (error) {
      if (error instanceof GitDurabilityError) throw error;
      return null;
    }
  }

  private async trySemanticOverlayMergeTree(
    vaultId: string,
    base: string,
    naturalBase: string,
    currentMain: string,
    deviceCommit: string,
    deviceChanges: GitDiffEntry[],
    overlappingPaths: string[],
    metadataRules: MetadataConflictRule[] = []
  ): Promise<MergeTreeResult | null> {
    const contentOverrides = new Map<string, Buffer>();
    const semanticKinds = new Set<string>();
    const timestampFields: Array<{ path: string; field: string; winner: 'server' | 'device' | 'tie_server' }> = [];
    try {
      for (const path of overlappingPaths) {
        const baseText = await this.readTextAtPathIfPresent(vaultId, base, path);
        const currentText = await this.readTextAtPathIfPresent(vaultId, currentMain, path);
        const deviceText = await this.readTextAtPathIfPresent(vaultId, deviceCommit, path);
        if (baseText === null || currentText === null || deviceText === null) {
          return null;
        }
        if (path.endsWith('.canvas') || path.endsWith('.base')) {
          const naturalText = await this.readTextAtPathIfPresent(vaultId, naturalBase, path);
          contentOverrides.set(path, Buffer.from(semanticMergeFile(path, { baseText, naturalText, currentText, deviceText }), 'utf8'));
          semanticKinds.add(path.endsWith('.canvas') ? 'json_canvas' : 'obsidian_bases');
        } else if (path.endsWith('.md')) {
          const timestampMerge = mergeLatestTimestampFrontmatter(currentText, deviceText, metadataRules);
          if (!timestampMerge) return null;
          assertMarkdownMergeAllowed(
            baseText,
            currentText,
            deviceText,
            new Set(metadataRules.map((rule) => rule.field))
          );
          contentOverrides.set(path, Buffer.from(timestampMerge.content, 'utf8'));
          semanticKinds.add('markdown_frontmatter_timestamp');
          timestampFields.push(...timestampMerge.fields.map((field) => ({ path, ...field })));
        } else {
          return null;
        }
      }
      const tree = await this.createOverlayTree(vaultId, currentMain, deviceCommit, deviceChanges, contentOverrides);
      await this.validateTreePathPolicy(vaultId, tree);
      return {
        tree,
        validatorResults: {
          native_git_merge: 'conflicted',
          semantic_merge: 'clean',
          semantic_merge_kinds: [...semanticKinds].sort(),
          ...(timestampFields.length > 0 ? { metadata_timestamp_fields: timestampFields } : {}),
          conflict_markers: 'absent',
          overlapping_path_count: overlappingPaths.length
        }
      };
    } catch (error) {
      if (error instanceof GitDurabilityError) throw error;
      return null;
    }
  }
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function splitNul(data: Buffer): string[] {
  return data.toString('utf8').split('\0');
}

function asText(value: string | Buffer): string {
  return Buffer.isBuffer(value) ? value.toString('utf8') : value;
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function parseHistoryOutput(output: string, path: string | null): GitHistoryCommit[] {
  return output
    .split('\x1e')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [hash, parents, tree, authorName, authorEmail, authorDate, subject, body = ''] = entry.split('\x1f');
      if (!hash || !tree || !authorDate) {
        throw new GitCommandError('Malformed git history output.', '');
      }
      return {
        commit: hash,
        parentCommit: parents ? parents.split(/\s+/u)[0] ?? null : null,
        tree,
        path: path ?? '',
        previousPath: null,
        authorName: authorName ?? '',
        authorEmail: authorEmail ?? '',
        authorDate,
        subject: subject ?? '',
        body
      };
    });
}

function serverGitEnv(actor: string): NodeJS.ProcessEnv {
  const date = new Date().toISOString();
  return {
    GIT_AUTHOR_NAME: actor,
    GIT_AUTHOR_EMAIL: `${actor}@obts.local`,
    GIT_COMMITTER_NAME: 'obts-server',
    GIT_COMMITTER_EMAIL: 'server@obts.local',
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date
  };
}

type JsonCanvasObject = {
  nodes: Map<string, Record<string, unknown>>;
  edges: Map<string, Record<string, unknown>>;
  nodeOrder: string[];
  edgeOrder: string[];
};

function assertValidJsonCanvas(text: string): JsonCanvasObject {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new GitCommandError('Merged canvas must be a JSON object.', '');
  }
  const record = parsed as { nodes?: unknown; edges?: unknown };
  if (!Array.isArray(record.nodes) || !Array.isArray(record.edges)) {
    throw new GitCommandError('Merged canvas must contain nodes and edges arrays.', '');
  }
  const nodeIds = new Set<string>();
  const nodes = new Map<string, Record<string, unknown>>();
  const nodeOrder: string[] = [];
  for (const node of record.nodes) {
    if (typeof node !== 'object' || node === null || Array.isArray(node)) {
      throw new GitCommandError('Merged canvas node must be an object.', '');
    }
    const nodeRecord = node as Record<string, unknown> & { id?: unknown };
    assertValidCanvasNode(nodeRecord);
    const id = nodeRecord.id;
    if (typeof id !== 'string' || nodeIds.has(id)) {
      throw new GitCommandError('Merged canvas node IDs must be unique strings.', '');
    }
    nodeIds.add(id);
    nodes.set(id, nodeRecord);
    nodeOrder.push(id);
  }
  const edgeIds = new Set<string>();
  const edges = new Map<string, Record<string, unknown>>();
  const edgeOrder: string[] = [];
  for (const edge of record.edges) {
    if (typeof edge !== 'object' || edge === null || Array.isArray(edge)) {
      throw new GitCommandError('Merged canvas edge must be an object.', '');
    }
    const edgeRecord = edge as Record<string, unknown> & {
      id?: unknown;
      fromNode?: unknown;
      fromSide?: unknown;
      toNode?: unknown;
      toSide?: unknown;
    };
    if (typeof edgeRecord.id !== 'string' || edgeIds.has(edgeRecord.id)) {
      throw new GitCommandError('Merged canvas edge IDs must be unique strings.', '');
    }
    if (
      typeof edgeRecord.fromNode !== 'string' ||
      typeof edgeRecord.fromSide !== 'string' ||
      typeof edgeRecord.toNode !== 'string' ||
      typeof edgeRecord.toSide !== 'string'
    ) {
      throw new GitCommandError('Merged canvas edges must contain required endpoint fields.', '');
    }
    if (!nodeIds.has(edgeRecord.fromNode) || !nodeIds.has(edgeRecord.toNode)) {
      throw new GitCommandError('Merged canvas edges must reference existing nodes.', '');
    }
    edgeIds.add(edgeRecord.id);
    edges.set(edgeRecord.id, edgeRecord);
    edgeOrder.push(edgeRecord.id);
  }
  return { nodes, edges, nodeOrder, edgeOrder };
}

function assertValidCanvasNode(node: Record<string, unknown>): void {
  if (typeof node.id !== 'string' || typeof node.type !== 'string') {
    throw new GitCommandError('Canvas nodes must contain string id and type fields.', '');
  }
  for (const field of ['x', 'y', 'width', 'height']) {
    if (typeof node[field] !== 'number' || !Number.isFinite(node[field])) {
      throw new GitCommandError(`Canvas nodes must contain numeric ${field} fields.`, '');
    }
  }
}

function assertMarkdownMergeAllowed(
  baseText: string,
  currentText: string,
  deviceText: string,
  resolvedTimestampFields: Set<string> = new Set()
): void {
  const base = parseFrontmatter(baseText);
  const current = parseFrontmatter(currentText);
  const device = parseFrontmatter(deviceText);
  if (!base.ok || !current.ok || !device.ok) {
    throw new GitCommandError('Markdown frontmatter could not be validated for semantic merge.', '');
  }
  const currentChanged = changedFrontmatterKeys(base.keys, current.keys);
  const deviceChanged = changedFrontmatterKeys(base.keys, device.keys);
  for (const key of currentChanged) {
    if (deviceChanged.has(key) && current.keys.get(key) !== device.keys.get(key) && !resolvedTimestampFields.has(key)) {
      throw new GitCommandError('Markdown frontmatter same-key edits require review.', '');
    }
  }
}

function parseFrontmatter(text: string): { ok: true; keys: Map<string, string> } | { ok: false } {
  const normalized = text.replace(/\r\n/gu, '\n');
  const lines = normalized.split('\n');
  if (lines[0] !== '---') {
    return { ok: true, keys: new Map() };
  }
  const end = lines.findIndex((line, index) => index > 0 && (line === '---' || line === '...'));
  if (end < 0) {
    return { ok: false };
  }
  const keys = new Map<string, string>();
  let currentKey: string | null = null;
  let currentValueLines: string[] = [];
  const finishKey = (): boolean => {
    if (currentKey === null) {
      return true;
    }
    if (keys.has(currentKey)) {
      return false;
    }
    keys.set(currentKey, currentValueLines.join('\n'));
    currentKey = null;
    currentValueLines = [];
    return true;
  };
  for (const line of lines.slice(1, end)) {
    const topLevel = /^([A-Za-z0-9_-]+):(.*)$/u.exec(line);
    if (topLevel?.[1] !== undefined && !line.startsWith(' ') && !line.startsWith('\t')) {
      if (!finishKey()) {
        return { ok: false };
      }
      currentKey = topLevel[1];
      currentValueLines = [topLevel[2] ?? ''];
      continue;
    }
    if (currentKey === null) {
      if (line.trim() === '' || line.trimStart().startsWith('#')) {
        continue;
      }
      return { ok: false };
    }
    currentValueLines.push(line);
  }
  if (!finishKey()) {
    return { ok: false };
  }
  return { ok: true, keys };
}

function changedFrontmatterKeys(base: Map<string, string>, side: Map<string, string>): Set<string> {
  const changed = new Set<string>();
  for (const key of new Set([...base.keys(), ...side.keys()])) {
    if ((base.get(key) ?? null) !== (side.get(key) ?? null)) {
      changed.add(key);
    }
  }
  return changed;
}

function assertCanvasMergeAllowed(
  base: JsonCanvasObject,
  current: JsonCanvasObject,
  device: JsonCanvasObject,
  merged: JsonCanvasObject
): void {
  assertCanvasCollectionMergeAllowed(base.nodes, current.nodes, device.nodes, 'node');
  assertCanvasCollectionMergeAllowed(base.edges, current.edges, device.edges, 'edge');
  assertCanvasOrderMergeAllowed(base.nodeOrder, current.nodeOrder, device.nodeOrder, merged.nodeOrder, 'node');
  assertCanvasOrderMergeAllowed(base.edgeOrder, current.edgeOrder, device.edgeOrder, merged.edgeOrder, 'edge');
}

function assertCanvasCollectionMergeAllowed(
  base: Map<string, Record<string, unknown>>,
  current: Map<string, Record<string, unknown>>,
  device: Map<string, Record<string, unknown>>,
  label: string
): void {
  for (const id of new Set([...base.keys(), ...current.keys(), ...device.keys()])) {
    const baseValue = base.get(id);
    const currentValue = current.get(id);
    const deviceValue = device.get(id);
    if (baseValue && currentValue === undefined && deviceValue && objectChanged(baseValue, deviceValue)) {
      throw new GitCommandError(`Canvas ${label} delete-vs-edit requires review.`, '');
    }
    if (baseValue && deviceValue === undefined && currentValue && objectChanged(baseValue, currentValue)) {
      throw new GitCommandError(`Canvas ${label} edit-vs-delete requires review.`, '');
    }
    if (!currentValue || !deviceValue) {
      continue;
    }
    const currentChanged = changedObjectKeys(baseValue, currentValue);
    const deviceChanged = changedObjectKeys(baseValue, deviceValue);
    for (const key of currentChanged) {
      if (deviceChanged.has(key) && stableJson(currentValue[key]) !== stableJson(deviceValue[key])) {
        throw new GitCommandError(`Canvas ${label} same-field edits require review.`, '');
      }
    }
  }
}

function assertCanvasOrderMergeAllowed(
  baseOrder: string[],
  currentOrder: string[],
  deviceOrder: string[],
  mergedOrder: string[],
  label: string
): void {
  const baseIds = new Set(baseOrder);
  const baseExistingOrder = orderOf(baseOrder, baseIds);
  const currentExistingOrder = orderOf(currentOrder, baseIds);
  const deviceExistingOrder = orderOf(deviceOrder, baseIds);
  const mergedExistingOrder = orderOf(mergedOrder, baseIds);
  if (
    currentExistingOrder !== baseExistingOrder &&
    deviceExistingOrder !== baseExistingOrder &&
    currentExistingOrder !== deviceExistingOrder
  ) {
    throw new GitCommandError(`Canvas ${label} concurrent order changes require review.`, '');
  }
  if (
    mergedExistingOrder !== currentExistingOrder &&
    mergedExistingOrder !== deviceExistingOrder &&
    mergedExistingOrder !== baseExistingOrder
  ) {
    throw new GitCommandError(`Canvas ${label} order merge could not be validated.`, '');
  }
}

/** OBTS-SYNC-FORMAT-001. `naturalText` is the file at the natural merge base, null when that base has none. */
function semanticMergeFile(
  path: string,
  { baseText, naturalText, currentText, deviceText }: { baseText: string; naturalText: string | null; currentText: string; deviceText: string }
): string {
  const canvas = path.endsWith('.canvas');
  const parse = canvas ? JSON.parse : basesContent;
  // A file the device only reformatted carries no edit, although the proposal may declare an older base.
  const ancestor = naturalText !== null && sameParsedContent(naturalText, deviceText, parse) ? naturalText : baseText;
  const merged = (canvas ? semanticMergeCanvasFile : semanticMergeBasesFile)(ancestor, currentText, deviceText);
  // New bytes for a value the device already holds would make it upload that value again.
  return [deviceText, currentText].find((side) => sameParsedContent(side, merged, parse)) ?? merged;
}

/** The merge writes an empty collection back where a side dropped it, so an empty one and an absent one compare equal. */
function basesContent(text: string): PlainRecord {
  const collections = new Set<string>([...BASE_MAP_FIELDS, 'views']);
  return Object.fromEntries(Object.entries(parseBasesDocument(text).root)
    .filter(([field, value]) => !collections.has(field) || Object.keys(value as object).length > 0));
}

function sameParsedContent(left: string, right: string, parse: (text: string) => unknown): boolean {
  try {
    return stableJson(parse(left)) === stableJson(parse(right));
  } catch {
    return false;
  }
}

function semanticMergeCanvasFile(baseText: string, currentText: string, deviceText: string): string {
  const base = assertValidJsonCanvas(baseText);
  const current = assertValidJsonCanvas(currentText);
  const device = assertValidJsonCanvas(deviceText);
  const mergedNodes = mergeCanvasCollection(base.nodes, current.nodes, device.nodes, 'node');
  const mergedEdges = mergeCanvasCollection(base.edges, current.edges, device.edges, 'edge');
  const nodeOrder = mergeCanvasOrder(base.nodeOrder, current.nodeOrder, device.nodeOrder, new Set(mergedNodes.keys()), 'node');
  const edgeOrder = mergeCanvasOrder(base.edgeOrder, current.edgeOrder, device.edgeOrder, new Set(mergedEdges.keys()), 'edge');
  const root = mergeCanvasRootFields(
    JSON.parse(baseText) as Record<string, unknown>,
    JSON.parse(currentText) as Record<string, unknown>,
    JSON.parse(deviceText) as Record<string, unknown>
  );
  const result: Record<string, unknown> = {
    nodes: nodeOrder.map((id) => canonicalizeCanvasEntry(requiredCanvasEntry(mergedNodes, id), 'node')),
    edges: edgeOrder.map((id) => canonicalizeCanvasEntry(requiredCanvasEntry(mergedEdges, id), 'edge'))
  };
  for (const key of Object.keys(root).sort()) {
    if (key !== 'nodes' && key !== 'edges') {
      result[key] = canonicalizeForJson(root[key]);
    }
  }
  const text = `${JSON.stringify(result, null, 2)}\n`;
  assertCanvasMergeAllowed(base, current, device, assertValidJsonCanvas(text));
  return text;
}

function mergeCanvasRootFields(
  base: Record<string, unknown>,
  current: Record<string, unknown>,
  device: Record<string, unknown>
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const keys = [...new Set([...Object.keys(base), ...Object.keys(current), ...Object.keys(device)])]
    .filter((key) => key !== 'nodes' && key !== 'edges')
    .sort();
  for (const key of keys) {
    const merged = mergeAtomicField(
      `Canvas top-level field ${key}`,
      fieldState(base, key),
      fieldState(current, key),
      fieldState(device, key)
    );
    if (merged.present) {
      result[key] = merged.value;
    }
  }
  return result;
}

function mergeCanvasCollection(
  base: Map<string, Record<string, unknown>>,
  current: Map<string, Record<string, unknown>>,
  device: Map<string, Record<string, unknown>>,
  label: string
): Map<string, Record<string, unknown>> {
  const result = new Map<string, Record<string, unknown>>();
  const ids = [...new Set([...base.keys(), ...current.keys(), ...device.keys()])].sort();
  for (const id of ids) {
    const merged = mergeCanvasEntry(label, id, base.get(id), current.get(id), device.get(id));
    if (merged) {
      result.set(id, merged);
    }
  }
  return result;
}

function mergeCanvasEntry(
  label: string,
  id: string,
  base: Record<string, unknown> | undefined,
  current: Record<string, unknown> | undefined,
  device: Record<string, unknown> | undefined
): Record<string, unknown> | null {
  if (!base) {
    if (current && device && stableJson(current) !== stableJson(device)) {
      throw new GitCommandError(`Canvas ${label} ${id} concurrent additions require review.`, '');
    }
    return current ?? device ?? null;
  }
  if (!current && !device) {
    return null;
  }
  if (!current) {
    if (device && objectChanged(base, device)) {
      throw new GitCommandError(`Canvas ${label} ${id} delete-vs-edit requires review.`, '');
    }
    return null;
  }
  if (!device) {
    if (objectChanged(base, current)) {
      throw new GitCommandError(`Canvas ${label} ${id} edit-vs-delete requires review.`, '');
    }
    return null;
  }
  if (stableJson(current) === stableJson(base)) {
    return device;
  }
  if (stableJson(device) === stableJson(base)) {
    return current;
  }
  if (stableJson(current) === stableJson(device)) {
    return current;
  }

  const merged: Record<string, unknown> = {};
  const keys = [...new Set([...Object.keys(base), ...Object.keys(current), ...Object.keys(device)])].sort();
  for (const key of keys) {
    const currentChanged = stableJson(base[key]) !== stableJson(current[key]);
    const deviceChanged = stableJson(base[key]) !== stableJson(device[key]);
    if (currentChanged && deviceChanged && stableJson(current[key]) !== stableJson(device[key])) {
      throw new GitCommandError(`Canvas ${label} ${id} same-field edits require review.`, '');
    }
    if (deviceChanged) {
      merged[key] = device[key];
    } else if (currentChanged) {
      merged[key] = current[key];
    } else if (Object.prototype.hasOwnProperty.call(base, key)) {
      merged[key] = base[key];
    }
  }
  if (label === 'node') {
    assertValidCanvasNode(merged);
  }
  return merged;
}

function mergeCanvasOrder(
  baseOrder: string[],
  currentOrder: string[],
  deviceOrder: string[],
  mergedIds: Set<string>,
  label: string
): string[] {
  const survivingBaseIds = new Set(baseOrder.filter((id) => mergedIds.has(id)));
  const baseExistingOrder = orderOf(baseOrder, survivingBaseIds);
  const currentExistingOrder = orderOf(currentOrder, survivingBaseIds);
  const deviceExistingOrder = orderOf(deviceOrder, survivingBaseIds);
  if (
    currentExistingOrder !== baseExistingOrder &&
    deviceExistingOrder !== baseExistingOrder &&
    currentExistingOrder !== deviceExistingOrder
  ) {
    throw new GitCommandError(`Canvas ${label} concurrent order changes require review.`, '');
  }
  const orderedExisting =
    currentExistingOrder !== baseExistingOrder
      ? currentOrder.filter((id) => survivingBaseIds.has(id))
      : deviceExistingOrder !== baseExistingOrder
        ? deviceOrder.filter((id) => survivingBaseIds.has(id))
        : baseOrder.filter((id) => survivingBaseIds.has(id));
  const baseIds = new Set(baseOrder);
  const result = [...orderedExisting];
  integrateCanvasAdditions(result, currentOrder, baseIds, mergedIds);
  integrateCanvasAdditions(result, deviceOrder, baseIds, mergedIds);
  return result.filter((id, index) => mergedIds.has(id) && result.indexOf(id) === index);
}

function integrateCanvasAdditions(
  result: string[],
  sideOrder: string[],
  baseIds: Set<string>,
  mergedIds: Set<string>
): void {
  for (let index = 0; index < sideOrder.length; index += 1) {
    const id = sideOrder[index];
    if (id === undefined || baseIds.has(id) || !mergedIds.has(id) || result.includes(id)) {
      continue;
    }
    const before = nearestPreviousPresent(sideOrder, index, result);
    if (before) {
      result.splice(result.indexOf(before) + 1, 0, id);
      continue;
    }
    const after = nearestNextPresent(sideOrder, index, result);
    if (after) {
      result.splice(result.indexOf(after), 0, id);
      continue;
    }
    result.push(id);
  }
}

function nearestPreviousPresent(order: string[], start: number, candidates: string[]): string | null {
  for (let index = start - 1; index >= 0; index -= 1) {
    const id = order[index];
    if (id !== undefined && candidates.includes(id)) {
      return id;
    }
  }
  return null;
}

function nearestNextPresent(order: string[], start: number, candidates: string[]): string | null {
  for (let index = start + 1; index < order.length; index += 1) {
    const id = order[index];
    if (id !== undefined && candidates.includes(id)) {
      return id;
    }
  }
  return null;
}

function requiredCanvasEntry(entries: Map<string, Record<string, unknown>>, id: string): Record<string, unknown> {
  const entry = entries.get(id);
  if (!entry) {
    throw new GitCommandError('Merged Canvas order references a missing entry.', '');
  }
  return entry;
}

function canonicalizeCanvasEntry(entry: Record<string, unknown>, kind: 'node' | 'edge'): Record<string, unknown> {
  const preferred =
    kind === 'node' ? ['id', 'type', 'x', 'y', 'width', 'height'] : ['id', 'fromNode', 'fromSide', 'toNode', 'toSide'];
  const result: Record<string, unknown> = {};
  for (const key of preferred) {
    if (Object.prototype.hasOwnProperty.call(entry, key)) {
      result[key] = canonicalizeForJson(entry[key]);
    }
  }
  for (const key of Object.keys(entry).filter((candidate) => !preferred.includes(candidate)).sort()) {
    result[key] = canonicalizeForJson(entry[key]);
  }
  return result;
}

type PlainRecord = Record<string, unknown>;
type FieldState = { present: false } | { present: true; value: unknown };
type ViewCollection = {
  present: boolean;
  byKey: Map<string, PlainRecord>;
  order: string[];
};

const BASE_MAP_FIELDS = ['formulas', 'properties', 'summaries'] as const;
const BASE_TOP_LEVEL_ORDER = ['filters', 'formulas', 'properties', 'summaries', 'views'] as const;
const VIEW_KEY_SEPARATOR = '\u0000';
const RESTRICTED_CONCURRENT_VIEW_KEYS = new Set(['type', 'name', 'filters', 'order']);
const KNOWN_VIEW_KEYS = new Set([
  'type',
  'name',
  'filters',
  'order',
  'sort',
  'limit',
  'columns',
  'properties',
  'formulas',
  'summaries',
  'group',
  'groupBy',
  'image',
  'display'
]);

function semanticMergeBasesFile(baseText: string, currentText: string, deviceText: string): string {
  const base = parseBasesDocument(baseText);
  const current = parseBasesDocument(currentText);
  const device = parseBasesDocument(deviceText);
  const merged = new Map<string, FieldState>();

  merged.set(
    'filters',
    mergeAtomicField(
      'Bases filters',
      fieldState(base.root, 'filters'),
      fieldState(current.root, 'filters'),
      fieldState(device.root, 'filters')
    )
  );

  for (const field of BASE_MAP_FIELDS) {
    merged.set(field, mergeNamedMapField(field, base.root, current.root, device.root));
  }
  merged.set('views', mergeViews(base.views, current.views, device.views));

  const knownTopLevel = new Set<string>(BASE_TOP_LEVEL_ORDER);
  const otherFields = [...new Set([...Object.keys(base.root), ...Object.keys(current.root), ...Object.keys(device.root)])]
    .filter((field) => !knownTopLevel.has(field))
    .sort();
  for (const field of otherFields) {
    merged.set(
      field,
      mergeAtomicField(
        `Bases top-level field ${field}`,
        fieldState(base.root, field),
        fieldState(current.root, field),
        fieldState(device.root, field)
      )
    );
  }

  const result: PlainRecord = {};
  for (const field of [...BASE_TOP_LEVEL_ORDER, ...otherFields]) {
    const value = merged.get(field);
    if (value?.present) {
      result[field] = field === 'views' ? canonicalizeViews(value.value) : canonicalizeForYaml(value.value);
    }
  }
  const output = stringifyYaml(result, { lineWidth: 0 });
  return output.endsWith('\n') ? output : `${output}\n`;
}

function parseBasesDocument(text: string): { root: PlainRecord; views: ViewCollection } {
  let parsed: unknown;
  try {
    parsed = parseYaml(text) ?? {};
  } catch {
    throw new GitCommandError('Obsidian Bases YAML could not be parsed.', '');
  }
  if (!isPlainRecord(parsed)) {
    throw new GitCommandError('Obsidian Bases YAML must be a mapping.', '');
  }
  for (const field of BASE_MAP_FIELDS) {
    readOptionalPlainMap(parsed, field);
  }
  const views = parseViews(parsed);
  return { root: parsed, views };
}

function mergeNamedMapField(field: string, base: PlainRecord, current: PlainRecord, device: PlainRecord): FieldState {
  const baseMap = readOptionalPlainMap(base, field);
  const currentMap = readOptionalPlainMap(current, field);
  const deviceMap = readOptionalPlainMap(device, field);
  if (!baseMap.present && !currentMap.present && !deviceMap.present) {
    return { present: false };
  }
  const result: PlainRecord = {};
  const keys = [
    ...new Set([
      ...Object.keys(fieldMapValue(baseMap)),
      ...Object.keys(fieldMapValue(currentMap)),
      ...Object.keys(fieldMapValue(deviceMap))
    ])
  ].sort();
  for (const key of keys) {
    const merged = mergeMapEntry(
      `Bases ${field}.${key}`,
      fieldState(fieldMapValue(baseMap), key),
      fieldState(fieldMapValue(currentMap), key),
      fieldState(fieldMapValue(deviceMap), key)
    );
    if (merged.present) {
      result[key] = canonicalizeForYaml(merged.value);
    }
  }
  return { present: true, value: result };
}

function mergeMapEntry(label: string, base: FieldState, current: FieldState, device: FieldState): FieldState {
  if (fieldStatesEqual(current, base)) {
    return device;
  }
  if (fieldStatesEqual(device, base)) {
    return current;
  }
  if (fieldStatesEqual(current, device)) {
    return current;
  }
  if (!base.present) {
    throw new GitCommandError(`${label} concurrent additions require review.`, '');
  }
  if (!current.present || !device.present) {
    throw new GitCommandError(`${label} delete-vs-edit requires review.`, '');
  }
  if (isPlainRecord(base.value) && isPlainRecord(current.value) && isPlainRecord(device.value)) {
    return mergeNestedObject(label, base.value, current.value, device.value);
  }
  throw new GitCommandError(`${label} concurrent edits require review.`, '');
}

function mergeNestedObject(label: string, base: PlainRecord, current: PlainRecord, device: PlainRecord): FieldState {
  const result: PlainRecord = {};
  const keys = [...new Set([...Object.keys(base), ...Object.keys(current), ...Object.keys(device)])].sort();
  for (const key of keys) {
    const merged = mergeAtomicField(
      `${label}.${key}`,
      fieldState(base, key),
      fieldState(current, key),
      fieldState(device, key)
    );
    if (merged.present) {
      result[key] = canonicalizeForYaml(merged.value);
    }
  }
  return { present: true, value: result };
}

function mergeAtomicField(label: string, base: FieldState, current: FieldState, device: FieldState): FieldState {
  if (fieldStatesEqual(current, base)) {
    return device;
  }
  if (fieldStatesEqual(device, base)) {
    return current;
  }
  if (fieldStatesEqual(current, device)) {
    return current;
  }
  throw new GitCommandError(`${label} concurrent edits require review.`, '');
}

function parseViews(root: PlainRecord): ViewCollection {
  const views = fieldState(root, 'views');
  if (!views.present) {
    return { present: false, byKey: new Map(), order: [] };
  }
  if (!Array.isArray(views.value)) {
    throw new GitCommandError('Obsidian Bases views must be a sequence.', '');
  }
  const byKey = new Map<string, PlainRecord>();
  const order: string[] = [];
  for (const value of views.value) {
    if (!isPlainRecord(value) || typeof value.type !== 'string' || typeof value.name !== 'string') {
      throw new GitCommandError('Obsidian Bases views must have string type and name fields.', '');
    }
    const key = viewKey(value);
    if (byKey.has(key)) {
      throw new GitCommandError('Obsidian Bases views must not duplicate a type/name pair.', '');
    }
    byKey.set(key, value);
    order.push(key);
  }
  return { present: true, byKey, order };
}

function mergeViews(base: ViewCollection, current: ViewCollection, device: ViewCollection): FieldState {
  if (!base.present && !current.present && !device.present) {
    return { present: false };
  }
  assertNoViewReorder(base, current, 'current main');
  assertNoViewReorder(base, device, 'device commit');
  const baseKeys = new Set(base.order);
  const additionKeys = [
    ...new Set([...current.order, ...device.order].filter((key) => !baseKeys.has(key)))
  ].sort();
  const result: PlainRecord[] = [];
  for (const key of [...base.order, ...additionKeys]) {
    const merged = mergeViewEntry(
      key,
      viewState(base, key),
      viewState(current, key),
      viewState(device, key)
    );
    if (merged.present) {
      if (!isPlainRecord(merged.value)) {
        throw new GitCommandError('Merged Obsidian Bases view must be a mapping.', '');
      }
      result.push(canonicalizeView(merged.value));
    }
  }
  return { present: true, value: result };
}

function mergeViewEntry(key: string, base: FieldState, current: FieldState, device: FieldState): FieldState {
  if (fieldStatesEqual(current, base)) {
    return device;
  }
  if (fieldStatesEqual(device, base)) {
    return current;
  }
  if (fieldStatesEqual(current, device)) {
    return current;
  }
  if (!base.present) {
    throw new GitCommandError('Obsidian Bases concurrent view additions require review.', '');
  }
  if (!current.present || !device.present) {
    throw new GitCommandError('Obsidian Bases view delete-vs-edit requires review.', '');
  }
  if (isPlainRecord(base.value) && isPlainRecord(current.value) && isPlainRecord(device.value)) {
    return mergeViewObject(key, base.value, current.value, device.value);
  }
  throw new GitCommandError('Obsidian Bases concurrent view edits require review.', '');
}

function mergeViewObject(key: string, base: PlainRecord, current: PlainRecord, device: PlainRecord): FieldState {
  const currentChanged = changedFieldKeys(base, current);
  const deviceChanged = changedFieldKeys(base, device);
  if (currentChanged.size > 0 && deviceChanged.size > 0) {
    const changed = new Set([...currentChanged, ...deviceChanged]);
    for (const field of changed) {
      if (!KNOWN_VIEW_KEYS.has(field)) {
        throw new GitCommandError('Obsidian Bases concurrent unknown view-key edits require review.', '');
      }
    }
    for (const field of RESTRICTED_CONCURRENT_VIEW_KEYS) {
      if (changed.has(field)) {
        throw new GitCommandError(`Obsidian Bases same-view ${field} edits require review.`, '');
      }
    }
  }
  return mergeNestedObject(`Obsidian Bases view ${key.replace(VIEW_KEY_SEPARATOR, '/')}`, base, current, device);
}

function assertNoViewReorder(base: ViewCollection, side: ViewCollection, label: string): void {
  const baseKeys = new Set(base.order);
  const expected = base.order.filter((key) => side.byKey.has(key));
  const actual = side.order.filter((key) => baseKeys.has(key));
  if (!arraysEqual(expected, actual)) {
    throw new GitCommandError(`Obsidian Bases ${label} view reorder requires review.`, '');
  }
}

function readOptionalPlainMap(root: PlainRecord, field: string): FieldState {
  const value = fieldState(root, field);
  if (!value.present) {
    return value;
  }
  if (!isPlainRecord(value.value)) {
    throw new GitCommandError(`Obsidian Bases ${field} must be a mapping.`, '');
  }
  return value;
}

function fieldMapValue(field: FieldState): PlainRecord {
  return field.present && isPlainRecord(field.value) ? field.value : {};
}

function viewState(views: ViewCollection, key: string): FieldState {
  const value = views.byKey.get(key);
  return value === undefined ? { present: false } : { present: true, value };
}

function viewKey(view: PlainRecord): string {
  return `${String(view.type)}${VIEW_KEY_SEPARATOR}${String(view.name)}`;
}

function fieldState(record: PlainRecord, field: string): FieldState {
  return Object.prototype.hasOwnProperty.call(record, field) ? { present: true, value: record[field] } : { present: false };
}

function fieldStatesEqual(left: FieldState, right: FieldState): boolean {
  if (!left.present || !right.present) {
    return left.present === right.present;
  }
  return stableJson(left.value) === stableJson(right.value);
}

function changedFieldKeys(base: PlainRecord, side: PlainRecord): Set<string> {
  const changed = new Set<string>();
  for (const key of new Set([...Object.keys(base), ...Object.keys(side)])) {
    if (!fieldStatesEqual(fieldState(base, key), fieldState(side, key))) {
      changed.add(key);
    }
  }
  return changed;
}

function canonicalizeViews(value: unknown): unknown {
  return Array.isArray(value) ? value.map((entry) => (isPlainRecord(entry) ? canonicalizeView(entry) : canonicalizeForYaml(entry))) : value;
}

function canonicalizeView(view: PlainRecord): PlainRecord {
  const ordered: PlainRecord = {};
  for (const key of ['type', 'name']) {
    if (Object.prototype.hasOwnProperty.call(view, key)) {
      ordered[key] = canonicalizeForYaml(view[key]);
    }
  }
  for (const key of Object.keys(view).filter((field) => field !== 'type' && field !== 'name').sort()) {
    ordered[key] = canonicalizeForYaml(view[key]);
  }
  return ordered;
}

function canonicalizeForYaml(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeForYaml);
  }
  if (isPlainRecord(value)) {
    const ordered: PlainRecord = {};
    for (const key of Object.keys(value).sort()) {
      ordered[key] = canonicalizeForYaml(value[key]);
    }
    return ordered;
  }
  return value;
}

function canonicalizeForJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeForJson);
  }
  if (isPlainRecord(value)) {
    const ordered: PlainRecord = {};
    for (const key of Object.keys(value).sort()) {
      ordered[key] = canonicalizeForJson(value[key]);
    }
    return ordered;
  }
  return value;
}

function isPlainRecord(value: unknown): value is PlainRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function arraysEqual(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function changedObjectKeys(base: Record<string, unknown> | undefined, side: Record<string, unknown>): Set<string> {
  const changed = new Set<string>();
  for (const key of new Set([...(base ? Object.keys(base) : []), ...Object.keys(side)])) {
    if (stableJson(base?.[key]) !== stableJson(side[key])) {
      changed.add(key);
    }
  }
  return changed;
}

function objectChanged(base: Record<string, unknown>, side: Record<string, unknown>): boolean {
  return changedObjectKeys(base, side).size > 0;
}

function orderOf(order: string[], ids: Set<string>): string {
  return order.filter((id) => ids.has(id)).join('\0');
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`;
  }
  // JSON writes NaN and the infinities as null.
  return typeof value === 'number' ? String(value) : JSON.stringify(value);
}
