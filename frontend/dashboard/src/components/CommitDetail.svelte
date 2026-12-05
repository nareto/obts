<script lang="ts">
  import ConflictWorkbench from './ConflictWorkbench.svelte';
  import type {
    CommitDetailResponse,
    CommitRevertPackage,
    ConflictResolutionPreview,
    ConflictResolutionSubmission
  } from '../api/types';
  import { exactTime, shortId } from '../presentation';

  export let detail: CommitDetailResponse | null = null;
  export let review: CommitRevertPackage | null = null;
  export let loading = false;
  export let error = '';
  export let onSubmit: (submission: ConflictResolutionSubmission, expectedTree?: string) => Promise<void> = async () => {};
  export let onPreview: (submission: ConflictResolutionSubmission) => Promise<ConflictResolutionPreview> = async () => {
    throw new Error('Revert preview is unavailable.');
  };
  export let onRefresh: () => Promise<void> = async () => {};
  export let onRevealSensitive: () => Promise<void> = async () => {};
  export let onDirtyChange: (dirty: boolean) => void = () => {};

  const CHANGE_LABELS: Record<CommitDetailResponse['changes'][number]['status'], string> = {
    added: 'Added',
    modified: 'Modified',
    deleted: 'Deleted',
    renamed: 'Renamed'
  };
</script>

<section class="commit-detail" aria-labelledby="commit-detail-title">
  {#if error}
    <p class="inline-error" role="alert">{error}</p>
  {/if}

  {#if loading && !detail}
    <p class="loading-state-inline" aria-live="polite">Loading commit…</p>
  {:else if detail}
    <header class="commit-detail-header">
      <p class="eyebrow">Canonical commit</p>
      <h2 id="commit-detail-title">{detail.subject || 'No description'}</h2>
      <dl class="commit-provenance">
        <div><dt>Commit</dt><dd><code title={detail.sha}>{detail.sha}</code></dd></div>
        <div><dt>Origin</dt><dd>{detail.origin.label}</dd></div>
        <div><dt>Recorded</dt><dd>{exactTime(detail.committed_at)}</dd></div>
        <div><dt>Changed</dt><dd>{detail.changed_file_count} file{detail.changed_file_count === 1 ? '' : 's'}</dd></div>
        <div>
          <dt>Before</dt>
          <dd>
            {#if detail.first_parent}<code title={detail.first_parent}>{shortId(detail.first_parent)}</code>{:else}First commit in this vault{/if}
          </dd>
        </div>
        <div><dt>Current main</dt><dd><code title={detail.current_main}>{shortId(detail.current_main)}</code></dd></div>
      </dl>
      {#if detail.origin.batch || detail.origin.trailer_origin}
        <p class="commit-trailers">
          {#if detail.origin.batch}<span>Batch <code>{detail.origin.batch}</code></span>{/if}
          {#if detail.origin.trailer_origin}<span>{detail.origin.trailer_origin}</span>{/if}
        </p>
      {/if}
    </header>

    <details class="commit-changes" open={detail.changed_file_count <= 50}>
      <summary>Files this commit changed ({detail.changed_file_count})</summary>
      {#if detail.directory_outcomes_available && detail.directory_outcomes.length > 0}
        <p class="muted">
          Folder outcomes recorded with this commit:
          {detail.directory_outcomes.map((outcome) => `${outcome.root} (${outcome.action === 'remove' ? 'removed' : 'recreated'})`).join(', ')}
        </p>
      {/if}
      <ul>
        {#each detail.changes as change (change.path)}
          <li>
            <span class="commit-change-status" data-status={change.status}>{CHANGE_LABELS[change.status]}</span>
            <code title={change.path}>{change.path}</code>
            {#if change.old_path}<small>from <code>{change.old_path}</code></small>{/if}
          </li>
        {/each}
      </ul>
    </details>

    {#if review}
      <ConflictWorkbench
        review={review}
        mode="revert"
        sides={review.sides}
        conflictType={`Revert ${review.revert.short_sha}`}
        directoryOutcomes={review.directory_outcomes}
        directoryOutcomesAvailable={review.directory_outcomes_available}
        sensitiveRedacted={review.sensitive_content_redacted}
        {onSubmit}
        {onPreview}
        {onRefresh}
        {onRevealSensitive}
        {onDirtyChange}
      />
    {:else if !detail.revert.supported}
      <section class="panel full commit-not-revertible">
        <h3>Nothing to revert</h3>
        <p class="muted">This commit changed no paths, so reverting it would not change the vault.</p>
      </section>
    {:else if loading}
      <p class="loading-state-inline" aria-live="polite">Loading review…</p>
    {/if}
  {:else}
    <div class="empty-state">
      <strong>Select a commit</strong>
      <p class="muted">Choose a canonical commit to review and revert it.</p>
    </div>
  {/if}
</section>
