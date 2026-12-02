import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { spawnToCompletion } from './helpers/childProcess.js';

function toolPresent(tool: string): boolean {
  return spawnSync(tool, ['--help'], { stdio: 'ignore' }).error === undefined;
}

// scripts/check-dashboard-protocols-model.mjs runs SANY and TLC either from TLA2TOOLS_JAR with
// java, or from tla2sany and tlc on PATH (what .github/workflows/formal-model.yml installs). A
// host with neither cannot model-check, so this skips there with that reason and still runs
// unchanged where the tools exist.
const tlaToolsAvailable = process.env.TLA2TOOLS_JAR
  ? existsSync(process.env.TLA2TOOLS_JAR)
  : toolPresent('tla2sany') && toolPresent('tlc');

describe.skipIf(!tlaToolsAvailable)('dashboard protocol formal checker', () => {
  it('explores positive designs, required witnesses, and exact negative controls', async () => {
    // The check runs ~40 TLC invocations in one child, which costs 70 s in CI. It has to
    // run without holding this worker's event loop (helpers/childProcess.ts); the ticker
    // below is the guard that it still does: a synchronous run leaves it at zero.
    const ticks = { count: 0 };
    const ticker = setInterval(() => { ticks.count += 1; }, 100);
    const started = Date.now();
    let result;
    try {
      result = await spawnToCompletion('node', ['scripts/check-dashboard-protocols-model.mjs'], {
        timeoutMs: 180_000,
        maxBufferBytes: 8 * 1024 * 1024
      });
    } finally {
      clearInterval(ticker);
    }
    expect(ticks.count).toBeGreaterThanOrEqual(Math.floor((Date.now() - started) / 1_000));
    const output = `${result.stdout}${result.stderr}`;
    expect(result.error, output).toBeUndefined();
    expect(result.status, output).toBe(0);
    for (const check of [
      'dashboard-positive: PASS',
      'dashboard-reach-sampler: REACHED',
      'dashboard-reach-trailing-refresh: REACHED',
      'dashboard-negative-overlap-sampler: REJECTED',
      'dashboard-negative-liveness-throttle: REJECTED',
      'dashboard-negative-magic-refresh: REJECTED',
      'dashboard-negative-stale-health: REJECTED',
      'dashboard-negative-precommit: REJECTED',
      'dashboard-negative-trailing-refresh: REJECTED',
      'dashboard-negative-owner-isolation: REJECTED',
      'device-removal-positive-covered: PASS',
      'device-removal-positive-unmerged: PASS',
      'device-removal-reach-intent: REACHED',
      'device-removal-reach-covered-success: REACHED',
      'device-removal-reach-discard-success: REACHED',
      'device-removal-reach-retry-intent: REACHED',
      'device-removal-reach-crash-restart: REACHED',
      'device-removal-negative-intent-order: REJECTED',
      'device-removal-negative-drain: REJECTED',
      'device-removal-negative-conflict: REJECTED',
      'device-removal-negative-prepared: REJECTED',
      'device-removal-negative-unmerged-confirmation: REJECTED',
      'device-removal-negative-wrong-cas: REJECTED',
      'device-removal-negative-premature-completion: REJECTED',
      'device-removal-negative-preservation: REJECTED',
      'device-removal-negative-owner-isolation: REJECTED',
      'vault-creation-positive: PASS',
      'vault-creation-reach-skipped: REACHED',
      'vault-creation-reach-recheck: REACHED',
      'vault-creation-reach-orphan: REACHED',
      'vault-creation-negative-no-reservation: REJECTED',
      'vault-creation-negative-no-skip: REJECTED',
      'vault-creation-negative-no-recheck: REJECTED',
      'vault-creation-negative-early-release: REJECTED',
      'vault-creation-negative-leaked-reservation: REJECTED',
      'vault-creation-negative-ignore-unknown: REJECTED'
    ]) expect(output).toContain(check);
  }, 180_000);
});
