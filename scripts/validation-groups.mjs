export const fastTests = [
  'tests/conflict-diff.test.ts',
  'tests/conflict-decisions.test.ts',
  'tests/conflict-review-similarity.test.ts',
  'tests/dashboard-presentation.test.ts',
  'tests/dashboard-router.test.ts',
  'tests/dashboard-live-updates.test.ts',
  'tests/dashboard-refresh-scheduler.test.ts',
  'tests/headless-protocol.test.ts',
  'tests/headless-transport-deadlines.test.ts',
  'tests/plugin-mobile-fs.test.ts',
  'tests/work-pool.test.ts',
  'tests/path-mutation-gate.test.ts',
  'tests/conflict-workbench-ui.test.ts',
  'tests/dashboard-deletion-ui.test.ts',
  'tests/dashboard-live-status.test.ts',
  'tests/openapi-contract.test.ts',
  'tests/name-portability.test.ts',
  'tests/link-rewrite-parity.test.ts',
  'tests/bridge-batch-queue.test.ts',
  'tests/commit-provenance.test.ts',
  'tests/uid-format.test.ts',
  'tests/uid-assign-predicate.test.ts',
  'tests/git-ancestry.test.ts'
];

export const pluginTests = [
  'tests/plugin-in-place-apply.test.ts',
  'tests/plugin-ref-only-apply.test.ts',
  'tests/plugin-hinted-capture.test.ts',
  'tests/sync-delta-catchup.test.ts',
  'tests/plugin-background-catchup.test.ts',
  'tests/plugin-mobile-suspension.test.ts',
  'tests/plugin-ancestry-memo.test.ts',
  'tests/plugin-ancestry-cost.test.ts',
  'tests/plugin-apply-progress.test.ts',
  'tests/plugin-committed-tail-recovery.test.ts',
  'tests/plugin-apply-journal-heal.test.ts',
  'tests/plugin-apply-tail-cost.test.ts',
  'tests/plugin-committed-tail-racy-clean.test.ts',
  'tests/plugin-settings-status.test.ts',
  'tests/plugin-status-bar-steady.test.ts',
  'tests/plugin-sync-timing-flush.test.ts',
  'tests/plugin-request-deadline.test.ts',
  'tests/plugin-adapter-write-gate.test.ts',
  'tests/plugin-stale-proposal.test.ts',
  'tests/plugin-stale-directory-obligation.test.ts',
  'tests/plugin-folder-delete-apply.test.ts',
  'tests/plugin-upload-recovery.test.ts',
  'tests/plugin-mobile-build.test.ts',
  'tests/plugin-packaged-client.test.ts',
  'tests/plugin-root-ignore-scan.test.ts',
  'tests/plugin-uid-bulk.test.ts',
  'tests/plugin-uid-reference.test.ts',
  'tests/plugin-uid-created.test.ts',
  'tests/plugin-canvas-tags.test.ts',
  'tests/plugin-root-ignore-apply.test.ts',
  'tests/managed-headless-ownership.test.ts',
  'tests/managed-headless-reporting.test.ts',
  'tests/client-state-authority.test.ts',
  'tests/applied-ack-barrier.test.ts',
  'tests/plugin-pending-ack-lost-update.test.ts',
  'tests/git-object-cache.test.ts',
  'tests/git-pack-consolidation.test.ts',
  'tests/name-repair-flow.test.ts',
  'tests/onboarding-setup-scan.test.ts',
  'tests/android-request-framing.test.ts'
];

export const dashboardTests = ['tests/vault-deletion.test.ts'];

export const checkerTests = [
  'tests/formal-checker.test.ts',
  'tests/formal-bounded-body.test.ts',
  'tests/formal-embedding-worker.test.ts',
  'tests/formal-deletion-checker.test.ts',
  'tests/formal-dashboard-protocols.test.ts',
  'tests/formal-external-protocol-tooling.test.ts',
  'tests/validation-selection.test.ts'
];

export const formalFamilies = [
  'sync', 'bridge-body', 'workers', 'deletion', 'bridge-protocol', 'onboarding', 'diagnostics', 'client-state', 'vault-settings', 'headless-ownership', 'atomic-rename', 'operation-history', 'dashboard-protocols', 'name-portability'
];
