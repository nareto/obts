import { defineConfig } from 'vitest/config';
import { checkerTests, dashboardTests, fastTests, pluginTests } from './scripts/validation-groups.mjs';

const group = process.env.VITEST_GROUP;
const scopedTests = group === 'plugin' ? [...fastTests, ...pluginTests] : group === 'dashboard' ? [...fastTests, ...dashboardTests] : group === 'checker' ? checkerTests : undefined;
const excludedTests = group === 'integration' ? fastTests : group === 'ci-all' ? checkerTests : undefined;

export default defineConfig({
  test: {
    include: scopedTests ?? (group === 'fast' ? fastTests : ['tests/**/*.test.ts']),
    exclude: excludedTests,
    // A hang guard, not a deadline: a case here drives a real server, a Git repository and a
    // second device over HTTP, so its cost depends on the host and on what else that host runs.
    // A case that never finishes should be reported instead of hanging the worker forever, and a
    // slow host may make a case take longer, never make it fail. No case may wait for this value.
    testTimeout: 180_000,
    // Same value, same purpose: a fixture whose teardown hangs is reported rather than kept alive.
    hookTimeout: 180_000,
    // Test files run in parallel in every group. Sequential execution made the
    // whole suite cost the sum of every file (over an hour on four cores), while
    // the files themselves spend most of their time waiting on a fixture's server
    // and Git, so several files overlap almost for free.
    fileParallelism: true,
    ...(group === 'fast' ? { maxWorkers: 2 } : {})
  }
});
