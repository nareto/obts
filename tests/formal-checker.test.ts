import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { spawnToCompletion } from './helpers/childProcess.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const checker = join(root, 'scripts', 'check-formal-model.mjs');
const formalDir = join(root, 'architecture', 'models', 'formal');
const checksPath = join(formalDir, 'checks.json');
const transitionMapPath = join(formalDir, 'trace', 'transition-map.json');
const temporaryDirectories: string[] = [];

// Outside test mode the checker accepts only a manifest inside its own model directory. The
// strict cases therefore mutate a private copy of the tree, never architecture/ itself: other
// test files copy architecture/ in parallel, and a temporary directory removed under that
// copy aborted the vitest worker (obts#87). The copied checker resolves its root to the copy.
let strictTree: string;

beforeAll(() => {
  strictTree = mkdtempSync(join(tmpdir(), 'obts-formal-checker-tree-'));
  cpSync(join(root, 'architecture'), join(strictTree, 'architecture'), { recursive: true });
  mkdirSync(join(strictTree, 'scripts'));
  cpSync(checker, join(strictTree, 'scripts', 'check-formal-model.mjs'));
});

afterAll(() => {
  rmSync(strictTree, { recursive: true, force: true });
});

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function temporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'obts-formal-checker-'));
  temporaryDirectories.push(directory);
  return directory;
}

// The matrix case runs the whole model matrix (TLC, minutes on a shared host), so it goes
// through the non-blocking helper: a synchronous child would hold this worker's event loop
// past vitest's 60 s worker-RPC deadline and fail the run with a reporting timeout.
async function run(args: string[] = ['--validate-only'], env: Record<string, string> = {}, tree = root) {
  return await spawnToCompletion(process.execPath, [join(tree, 'scripts', 'check-formal-model.mjs'), ...args], {
    cwd: tree,
    env: { ...process.env, ...env }
  });
}

function mutateManifest(mutator: (manifest: any) => void, testMode = false) {
  const manifest = JSON.parse(readFileSync(checksPath, 'utf8'));
  mutator(manifest);
  const tree = testMode ? root : strictTree;
  const path = testMode
    ? join(temporaryDirectory(), 'checks.json')
    : join(strictTree, 'architecture', 'models', 'formal', 'checks.json');
  writeFileSync(path, `${JSON.stringify(manifest)}\n`);
  return { tree, env: { FORMAL_CHECKS_MANIFEST: path, ...(testMode ? { FORMAL_TEST_MODE: '1' } : {}) } };
}

function mutateMap(mutator: (map: any) => void) {
  const directory = temporaryDirectory();
  const map = JSON.parse(readFileSync(transitionMapPath, 'utf8'));
  mutator(map);
  const path = join(directory, 'transition-map.json');
  writeFileSync(path, `${JSON.stringify(map)}\n`);
  return path;
}

async function fixtureRun(options: {
  kind?: string;
  output: string;
  status?: number;
  timedOut?: boolean;
  check?: Record<string, unknown>;
}) {
  const directory = temporaryDirectory();
  const fixtureDirectory = join(directory, 'fixtures');
  const id = 'fixture-check';
  const manifest = JSON.parse(readFileSync(checksPath, 'utf8'));
  manifest.architectureStatus = 'accepted';
  manifest.sanyModules = [];
  manifest.checks = [{
    id,
    model: 'OBTSDistributedSync',
    config: 'configs/apply-refinement.cfg',
    kind: options.kind ?? 'positive-safety',
    timeoutMs: 1000,
    heapMb: 128,
    maximumDistinctStates: 100,
    maximumDepth: 20,
    ...options.check
  }];
  const manifestPath = join(directory, 'checks.json');
  writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`);
  mkdirSync(fixtureDirectory);
  writeFileSync(join(fixtureDirectory, `${id}.json`), `${JSON.stringify({ status: options.status ?? 0, timedOut: options.timedOut ?? false, output: options.output })}\n`);
  return await run([], { FORMAL_TEST_MODE: '1', FORMAL_CHECKS_MANIFEST: manifestPath, FORMAL_FIXTURE_DIR: fixtureDirectory });
}

const stats = '10 states generated, 8 distinct states found, 0 states left on queue.\nThe depth of the complete state graph search is 5.\n';
const positive = `TLC2 Version test\nModel checking completed. No error has been found.\n${stats}`;
const counterexample = (invariant = 'ExpectedInvariant', witness = 'WitnessAction', states = 3) =>
  `TLC2 Version test\nError: Invariant ${invariant} is violated.\nError: The behavior up to this point is:\n` +
  Array.from({ length: states }, (_, index) => `State ${index + 1}: <${index + 1 === states ? witness : 'SetupAction'} line 1, col 1 to line 1, col 2 of module Fixture>`).join('\n') +
  `\n${stats}`;

describe('formal manifest and traceability validation', () => {
  it('accepts the exact required matrix and complete source map', async () => {
    const result = await run();
    expect(result.status, result.stderr).toBe(0);
    const checks = JSON.parse(readFileSync(checksPath, 'utf8')).checks as unknown[];
    expect(result.stdout).toContain(`${checks.length} required checks`);
  });

  it('rejects required check removal', async () => {
    const fixture = mutateManifest((manifest) => manifest.checks.splice(0, 1));
    const result = await run(['--validate-only'], fixture.env, fixture.tree);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Required formal check removed');
  });

  it('rejects root-ignore negative-control removal', async () => {
    const fixture = mutateManifest((manifest) => {
      manifest.checks = manifest.checks.filter((check: { id: string }) => check.id !== 'fm002-root-ignore-bridge-race-negative');
    });
    const result = await run(['--validate-only'], fixture.env, fixture.tree);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Required formal check removed: fm002-root-ignore-bridge-race-negative');
  });

  it('rejects candidate/accepted mismatch', async () => {
    const fixture = mutateManifest((manifest) => { manifest.architectureStatus = 'candidate'; });
    const result = await run(['--validate-only'], fixture.env, fixture.tree);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('disagrees with architecture/manifest.yaml');
  });

  it('rejects path traversal', async () => {
    const fixture = mutateManifest((manifest) => { manifest.checks[0].config = '../escape.cfg'; }, true);
    const result = await run(['--validate-only'], fixture.env, fixture.tree);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('escapes its allowed directory');
  });

  it('rejects invalid source ranges', async () => {
    const map = mutateMap((value) => { value.actions.ObservePluginEdit.code[0] = 'obsidian-plugin/src/main.cjs:1-999999'; });
    const result = await run(['--validate-only'], { FORMAL_TEST_MODE: '1', FORMAL_TRANSITION_MAP: map });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('invalid source range');
  });

  it('rejects an unmapped or unknown root action', async () => {
    const map = mutateMap((value) => {
      delete value.actions.CommitCASMetadata;
      value.actions.UnknownRuntimeAction = value.actions.ObservePluginEdit;
    });
    const result = await run(['--validate-only'], { FORMAL_TEST_MODE: '1', FORMAL_TRANSITION_MAP: map });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('unmapped root actions: CommitCASMetadata');
    expect(result.stderr).toContain('unknown mapped actions: UnknownRuntimeAction');
  });
});

describe('TLC result gates', () => {
  it('accepts a positive result', async () => {
    const result = await fixtureRun({ output: positive });
    expect(result.status, result.stderr).toBe(0);
  });

  it('rejects timeout', async () => {
    const result = await fixtureRun({ output: '', status: 1, timedOut: true });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('timed out');
  });

  it.each(['Parse Error', 'Semantic errors:', 'Error: Evaluating expression'])('rejects parse or semantic failure: %s', async (error) => {
    const result = await fixtureRun({ output: error, status: 1 });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('failed to parse or evaluate');
  });

  it('rejects deadlock', async () => {
    const result = await fixtureRun({ output: `Deadlock reached.\n${stats}`, status: 12 });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('reached a deadlock');
  });

  it('rejects wrong invariant and missing witness', async () => {
    const wrong = await fixtureRun({ kind: 'negative-control', output: counterexample('WrongInvariant'), status: 12,
      check: { expectedInvariant: 'ExpectedInvariant', requiredWitness: 'WitnessAction', minimumTraceDepth: 3 } });
    expect(wrong.status).not.toBe(0);
    expect(wrong.stderr).toContain('instead of exactly ExpectedInvariant');
    const missing = await fixtureRun({ kind: 'negative-control', output: counterexample('ExpectedInvariant', 'OtherAction'), status: 12,
      check: { expectedInvariant: 'ExpectedInvariant', requiredWitness: 'WitnessAction', minimumTraceDepth: 3 } });
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain('lacks witness action');
  });

  it('rejects state and depth budget excess', async () => {
    const statesResult = await fixtureRun({ output: positive, check: { maximumDistinctStates: 8 } });
    expect(statesResult.status).not.toBe(0);
    expect(statesResult.stderr).toContain('distinct-state budget');
    const depthResult = await fixtureRun({ output: positive, check: { maximumDepth: 4 } });
    expect(depthResult.status).not.toBe(0);
    expect(depthResult.stderr).toContain('above budget');
  });

  it('rejects state-space collapse', async () => {
    const result = await fixtureRun({ output: positive, check: { baseline: { generated: 20, distinct: 16, depth: 10, minGenerated: 15, minDistinct: 12, minDepth: 8 } } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('state space collapsed');
  });

  it('rejects a shallow negative witness', async () => {
    const result = await fixtureRun({ kind: 'negative-control', output: counterexample(), status: 12,
      check: { expectedInvariant: 'ExpectedInvariant', requiredWitness: 'WitnessAction', minimumTraceDepth: 4 } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('below required meaningful prefix');
  });

  it('rejects stale candidate evidence', async () => {
    const result = await fixtureRun({ kind: 'candidate-counterexample', output: counterexample('ExpectedInvariant', 'WitnessAction', 3), status: 12,
      check: { expectedInvariant: 'ExpectedInvariant', requiredWitness: 'WitnessAction', minimumTraceDepth: 3,
        evidence: 'checks.json', implementationDiscrepancy: 'fixture discrepancy' } });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('evidence is stale or unrelated');
  });
});
