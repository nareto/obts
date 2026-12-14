import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

describe('conflict workbench UI contract', () => {
  it('keeps the diff dominant and removes the clipped three-rail layout', async () => {
    const [app, component, queue, styles] = await Promise.all([
      readFile('frontend/dashboard/src/App.svelte', 'utf8'),
      readFile('frontend/dashboard/src/components/ConflictWorkbench.svelte', 'utf8'),
      readFile('frontend/dashboard/src/components/ConflictQueue.svelte', 'utf8'),
      readFile('frontend/dashboard/src/style.css', 'utf8')
    ]);

    expect(component).toContain('class="conflict-resolution-toolbar"');
    expect(component).toContain('class="conflict-file-navigator"');
    expect(component).toContain('class="diff-hunk-header"');
    expect(component).toContain('class="directory-conflict-panel"');
    expect(component).toContain('Choose the canonical directory outcome');
    expect(component).toContain('No content delta');
    expect(component).toContain("aria-current={activePath === file.path ? 'location' : undefined}");
    expect(component).not.toContain('class="rail right resolution-rail"');
    expect(component).not.toContain('<b>{index + 1}</b>');

    // The Conflicts page is just the list; a conflict route shows only the review with a way back.
    expect(app).not.toContain('conflictListOpen');
    expect(app).not.toContain('Browse queue');
    expect(app).not.toContain('Current review');
    expect(app).not.toContain('Review queue');
    expect(app).toContain('class="conflict-review-nav"');
    expect(app).toContain('← All conflicts');
    expect(app).toContain('conflict-back-link');
    expect(app).toContain('conflictNotFound');
    expect(app).toContain('openingConflictId={reviewLoading?.conflictId');
    expect(queue).not.toContain('conflict-queue-toolbar');
    expect(queue).not.toContain('<select');
    expect(queue).toContain('class="conflict-queue-cards"');
    expect(queue).toContain('Show resolved');
    expect(queue).toContain('Hide resolved');
    expect(queue).toContain('aria-expanded');
    expect(queue).toContain('No open conflicts.');
    expect(queue).toContain('Opening…');
    expect(queue).toContain('aria-busy="true"');
    expect(queue).toContain("conflict.stale ? 'Refresh' : 'Review'");
    expect(queue).toContain('>View</button>');

    // Opening a review shows progress immediately, dedupes requests, and fails inline with retry.
    expect(app).toContain('reviewRequests');
    expect(app).toContain('reviewLoading');
    expect(app).toContain('Loading review…');
    expect(app).toContain('Still loading… {reviewLoadingSeconds} s. Large changes can take a while to analyse.');
    expect(app).toContain('role="alert"');
    expect(app).toContain('role="status"');
    expect(app).toContain('aria-live="polite"');
    expect(app).toContain('Try again');
    expect(app).toContain('conflict-error');
    expect(app).toContain('conflict-loading');

    expect(styles).toContain('grid-template-columns: 240px minmax(0, 1fr)');
    expect(styles).toContain('@container (max-width: 1150px)');
    expect(styles).toContain('.directory-conflict-panel');
    expect(styles).toContain('.conflict-review-body');
    expect(styles).toContain('grid-template-columns: 280px minmax(0, 1fr)');
    expect(styles).not.toContain('.conflict-queue-toolbar');
    expect(styles).toContain('@media (min-width: 701px)');
    expect(styles).toContain('.spinner');
    expect(styles).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.spinner \{\s*animation: none;/u);
    expect(styles).toContain('.conflict-feedback');
  });

  it('requires a reviewed server-derived result before applying a resolution', async () => {
    const [app, component, client, styles] = await Promise.all([
      readFile('frontend/dashboard/src/App.svelte', 'utf8'),
      readFile('frontend/dashboard/src/components/ConflictWorkbench.svelte', 'utf8'),
      readFile('frontend/dashboard/src/api/client.ts', 'utf8'),
      readFile('frontend/dashboard/src/style.css', 'utf8')
    ]);

    expect(component).toContain('class="diff-source-legend"');
    expect(component).toContain("revertMode ? 'Current main' : 'Server main'");
    expect(component).toContain('{beforeSideLabel}');
    expect(component).toContain("Colors identify versions, not which changes you've chosen to keep.");
    expect(component).toContain('class="conflict-view-tabs"');
    expect(component).toContain('>Compare</button>');
    expect(component).toContain('>Result</button>');
    expect(component).toContain('Review result');
    expect(component).toContain('Apply resolution');
    expect(component).toContain('Reviewed result');
    expect(component).toContain('Nothing is applied until you choose');
    expect(component).toContain("revertMode ? 'Apply revert' : 'Apply resolution'");
    expect(component).toContain('class="conflict-result"');
    expect(component).toContain('A deletion is not an empty file.');
    expect(component).toContain('onSubmit(submission, preview.tree)');
    expect(component).not.toContain('>Resolve conflict<');

    expect(app).toContain('onPreview={previewResolution}');
    expect(app).toContain('expectedTree');
    expect(client).toContain('/preview');
    expect(client).toContain('expected_tree');
    expect(styles).toContain('.diff-source-legend');
    expect(styles).toContain('.conflict-result');

    // A disabled Review result explains what is still missing.
    expect(component).toContain('class="resolve-action-area"');
    expect(component).toContain('class="resolution-reason"');
    expect(component).toContain('Decide every file first');
    expect(component).toContain('Choose Server or Device for the whole package');
    expect(component).toContain('reviewResultReason');

    // Network failures and gateway timeouts are typed and explained to the user.
    expect(client).toContain("'network_unreachable'");
    expect(client).toContain("Couldn't reach the server. Check your connection and try again.");
    expect(client).toContain("'server_timeout'");
    expect(client).toContain('The server took too long to answer. It may be busy; try again in a minute.');
  });

  it('reuses one workbench for conflicts and commit reverts without forking the decision model', async () => {
    const [component, detail, history, decisions, styles] = await Promise.all([
      readFile('frontend/dashboard/src/components/ConflictWorkbench.svelte', 'utf8'),
      readFile('frontend/dashboard/src/components/CommitDetail.svelte', 'utf8'),
      readFile('frontend/dashboard/src/components/HistoryPage.svelte', 'utf8'),
      readFile('frontend/dashboard/src/conflictDecisions.ts', 'utf8'),
      readFile('frontend/dashboard/src/style.css', 'utf8')
    ]);

    // Revert mode is a mode of the same component, not a second workbench.
    expect(component).toContain("export let mode: 'conflict' | 'revert' = 'conflict'");
    expect(component).toContain('export let sides:');
    expect(component).toContain('$: revertMode = mode ===');
    expect(component).toContain('Revert review');
    expect(component).toContain('Apply revert');
    expect(component).toContain('Revert all');
    expect(component).toContain("{#if !revertMode}");
    expect(component).toContain('Keep both copies</option>');
    expect(component).toContain('class="revert-directory-panel"');
    expect(component).toContain('class="large-revert-banner"');
    expect(component).toContain('Reveal plugin content');
    expect(component).toContain('onSubmit(submission, preview.tree)');

    // A large review pages its file list and builds diffs per window instead of rendering everything.
    expect(component).toContain('LARGE_REVIEW_FILE_COUNT');
    expect(component).toContain('{#each renderedFiles as file, fileIndex (file.path)}');
    expect(component).toContain('files shown');
    expect(component).toContain('Show {Math.min(FILE_WINDOW_SIZE');

    // Only the hidden paths are restricted, and they are presented as hidden rather than binary.
    expect(component).toContain('decisionCapabilities(unit, diffs)');
    expect(component).not.toContain('{ redacted: revertMode && sensitiveRedacted }');
    expect(component).toContain('Sensitive plugin content stays hidden');
    expect(component).toContain('<b class="file-kind">HIDDEN</b>');

    // The second side is history, so line-level keep-both is not offered in revert mode.
    expect(component).toContain('{#if !revertMode}');
    expect(component).toContain('>Keep both</button>');
    expect(detail).toContain('directoryOutcomes={review.directory_outcomes}');

    // The revert workbench is only ever mounted from the commit detail, in revert mode.
    expect(detail).toContain('<ConflictWorkbench');
    expect(detail).toContain('mode="revert"');
    expect(detail).toContain('sides={review.sides}');
    expect(detail).toContain('conflictType={`Revert ${review.revert.short_sha}`}');
    // The History page offers both tabs and keeps the Files markup.
    expect(history).toContain('role="tablist" aria-label="History views"');
    expect(history).toContain("on:click={() => onSelectTab('commits')}");
    expect(history).toContain('class="tabs history-tabs"');

    expect(decisions).toContain('REVERT_CHOICE_LABELS');
    expect(decisions).toContain("useDevice: 'Revert'");
    expect(decisions).toContain('Sensitive plugin content stays hidden');
    expect(styles).toContain('.commit-list');
    expect(styles).toContain('.revert-directory-panel');
    expect(styles).toContain('.large-revert-banner');
  });

  it('decides every file on its own and keeps the toolbar choice as a bulk action', async () => {
    const [component, styles] = await Promise.all([
      readFile('frontend/dashboard/src/components/ConflictWorkbench.svelte', 'utf8'),
      readFile('frontend/dashboard/src/style.css', 'utf8')
    ]);

    expect(component).toContain('class="file-decision"');
    expect(component).toContain('class="decision-segment"');
    expect(component).toContain('>Line by line</button>');
    expect(component).toContain('Edit final content');
    expect(component).toContain("file{review.files.length === 1 ? '' : 's'} decided");
    expect(component).toContain('Next undecided');
    expect(component).toContain('Set all files');
    expect(component).toContain('One choice covers the complete conflict package.');
    expect(component).toContain('class="file-nav-decision"');
    expect(component).not.toContain('Whole conflict');
    expect(component).not.toContain('One decision applies to the complete conflict package.');
    expect(component).not.toContain('class="resolution-policy"');

    expect(styles).toContain('.file-decision');
    expect(styles).toContain('.decision-segment button.active');
    expect(styles).not.toContain('.resolution-policy');
  });
});
