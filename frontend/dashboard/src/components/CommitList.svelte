<script lang="ts">
  import type { CommitListResponse, CommitSummary } from '../api/types';
  import { exactTime, shortId } from '../presentation';

  export let list: CommitListResponse | null = null;
  export let loading = false;
  export let error = '';
  export let selectedSha = '';
  export let batchState: { batch: string; found: boolean; exhausted: boolean } | null = null;
  export let onSelect: (sha: string) => void | Promise<void> = () => {};
  export let onLoadMore: () => void | Promise<void> = () => {};
  export let onClearBatch: () => void | Promise<void> = () => {};

  const OPERATION_LABELS: Record<CommitSummary['origin']['kind'], string> = {
    device: 'Device',
    merge: 'Merge',
    conflict_resolution: 'Conflict',
    restore: 'Restore',
    revert: 'Revert',
    name_repair: 'Name repair',
    sync_settings: 'Settings',
    unknown: 'Unknown'
  };

  function originLabel(commit: CommitSummary): string {
    return commit.origin.label || OPERATION_LABELS[commit.origin.kind];
  }
</script>

<section class="commit-list" aria-label="Canonical commits" aria-labelledby="commit-list-title">
  <div class="section-heading">
    <div>
      <p class="eyebrow">Canonical record</p>
      <h2 id="commit-list-title">Commits</h2>
    </div>
    {#if list}<span class="section-count">{list.commits.length}{list.next_cursor ? '+' : ''}</span>{/if}
  </div>

  {#if batchState}
    <div class="commit-batch-note" class:hit={batchState.found} role="status">
      {#if batchState.found}
        <span>Showing the commit carrying batch <code>{batchState.batch}</code>.</span>
        <button class="link-button" on:click={() => onClearBatch()}>Back to recent commits</button>
      {:else if batchState.exhausted}
        <span>No commit carries batch <code>{batchState.batch}</code> in this vault's history.</span>
        <button class="link-button" on:click={() => onClearBatch()}>Back to recent commits</button>
      {:else}
        <span>Batch <code>{batchState.batch}</code> is not in recent history yet; it may still be syncing.</span>
        <button class="link-button" on:click={() => onLoadMore()}>Check again</button>
      {/if}
    </div>
  {/if}

  {#if error}
    <p class="inline-error" role="alert">{error}</p>
  {/if}

  {#if loading && !list}
    <p class="loading-state-inline" aria-live="polite">Loading commits…</p>
  {:else if list}
    {#each list.commits as commit (commit.sha)}
      <article
        class="commit-row"
        class:active={selectedSha === commit.sha}
        aria-current={selectedSha === commit.sha ? 'true' : undefined}
      >
        <button type="button" class="commit-row-main" on:click={() => onSelect(commit.sha)}>
          <span class="commit-row-head">
            <strong data-origin={commit.origin.kind}>{originLabel(commit)}</strong>
            <time datetime={commit.committed_at} title={exactTime(commit.committed_at)}>{new Date(commit.committed_at).toLocaleString()}</time>
          </span>
          <span class="commit-subject">{commit.subject || 'No description'}</span>
          <span class="commit-meta">
            <span>{commit.changed_file_count} file{commit.changed_file_count === 1 ? '' : 's'} changed</span>
            {#if commit.origin.batch}<small>Batch {commit.origin.batch}</small>{/if}
            {#if commit.origin.trailer_origin}<small>{commit.origin.trailer_origin}</small>{/if}
            {#if commit.origin.kind === 'revert'}<small class="commit-revert-chip">Reversion</small>{/if}
          </span>
          <code title={commit.sha}>{shortId(commit.sha)}</code>
        </button>
        {#if commit.changed_file_count > 0}
          <button
            type="button"
            class="secondary commit-revert-action"
            on:click={() => onSelect(commit.sha)}
            aria-label={`Revert ${commit.short_sha}`}
          >Revert…</button>
        {/if}
      </article>
    {:else}
      <div class="empty-state">
        <strong>No commits yet</strong>
        <p class="muted">Canonical commits appear here as soon as this vault has history.</p>
      </div>
    {/each}
    {#if list.next_cursor}
      <button class="secondary commit-load-more" disabled={loading} on:click={() => onLoadMore()}>
        {loading ? 'Loading…' : 'Load more commits'}
      </button>
    {/if}
  {:else}
    <div class="empty-state"><strong>No commits loaded</strong><p class="muted">Open the Commits tab to list canonical history.</p></div>
  {/if}
</section>
