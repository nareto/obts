<script lang="ts">
  import type { DashboardConflict } from '../api/types';
  import Status from './Status.svelte';

  export let conflicts: DashboardConflict[] = [];
  /** The conflict whose review is loading, so a still-visible row shows progress instead of inviting another click. */
  export let openingConflictId = '';
  export let onOpen: (conflict: DashboardConflict) => void | Promise<void> = () => {};

  let resolvedOpen = false;

  $: openConflicts = conflicts.filter((conflict) => conflict.status === 'open');
  $: resolvedConflicts = conflicts.filter((conflict) => conflict.status !== 'open');

  function actionLabel(conflict: DashboardConflict): string {
    if (conflict.status !== 'open') return 'View';
    return conflict.stale ? 'Refresh' : 'Review';
  }

  function isOpening(conflict: DashboardConflict): boolean {
    return openingConflictId === conflict.conflict_id;
  }
</script>

<section class="panel conflict-queue-list" aria-labelledby="conflict-queue-list-title">
  <div class="queue-list-heading">
    <h2 id="conflict-queue-list-title">All conflicts</h2>
    <span class="muted">Review status and provenance before opening a package.</span>
  </div>

  {#if openConflicts.length === 0}
    <p class="empty-state conflict-empty-state">No open conflicts.</p>
  {:else}
    <div class="conflict-queue-group" data-group="open">
      <div class="conflict-queue-table">
        <table>
          <thead><tr><th scope="col">Path</th><th scope="col">Device</th><th scope="col">Conflict type</th><th scope="col">Created</th><th scope="col">Status</th><th scope="col">Action</th></tr></thead>
          <tbody>
            {#each openConflicts as conflict (conflict.conflict_id)}
              <tr>
                <td data-label="Path"><code title={conflict.affected_paths[0] ?? ''}>{conflict.affected_paths[0] ?? '-'}</code>{#if conflict.affected_path_count > 1}<small class="queue-more-paths">+{conflict.affected_path_count - 1} more path{conflict.affected_path_count === 2 ? '' : 's'}</small>{/if}</td>
                <td data-label="Device">{conflict.device_name}</td>
                <td data-label="Conflict type">{conflict.conflict_type}</td>
                <td data-label="Created"><time datetime={conflict.created_at}>{new Date(conflict.created_at).toLocaleString()}</time></td>
                <td data-label="Status"><Status label={conflict.status_label} /></td>
                <td data-label="Action">
                  {#if isOpening(conflict)}
                    <button class="secondary" disabled aria-busy="true"><span class="spinner" aria-hidden="true"></span>Opening…</button>
                  {:else}
                    <button class="secondary" on:click={() => onOpen(conflict)}>{actionLabel(conflict)}</button>
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      <div class="conflict-queue-cards">
        {#each openConflicts as conflict (conflict.conflict_id)}
          <article class="conflict-queue-card">
            <div class="queue-card-heading"><code title={conflict.affected_paths[0] ?? ''}>{conflict.affected_paths[0] ?? 'Path conflict'}</code><Status label={conflict.status_label} /></div>
            {#if conflict.affected_path_count > 1}<small class="queue-more-paths">+{conflict.affected_path_count - 1} more path{conflict.affected_path_count === 2 ? '' : 's'}</small>{/if}
            <dl>
              <div><dt>Device</dt><dd>{conflict.device_name}</dd></div>
              <div><dt>Type</dt><dd>{conflict.conflict_type}</dd></div>
              <div><dt>Created</dt><dd><time datetime={conflict.created_at}>{new Date(conflict.created_at).toLocaleString()}</time></dd></div>
            </dl>
            {#if isOpening(conflict)}
              <button class="secondary" disabled aria-busy="true"><span class="spinner" aria-hidden="true"></span>Opening…</button>
            {:else}
              <button class="secondary" on:click={() => onOpen(conflict)}>{actionLabel(conflict)}</button>
            {/if}
          </article>
        {/each}
      </div>
    </div>
  {/if}

  {#if resolvedConflicts.length > 0}
    <div class="queue-resolved-controls">
      <button
        class="secondary queue-resolved-toggle"
        aria-expanded={resolvedOpen}
        aria-controls="conflict-resolved-list"
        on:click={() => (resolvedOpen = !resolvedOpen)}
      >{resolvedOpen ? 'Hide resolved' : `Show resolved (${resolvedConflicts.length})`}</button>
    </div>
    {#if resolvedOpen}
      <div id="conflict-resolved-list" class="conflict-queue-group" data-group="resolved">
        <div class="conflict-queue-table">
          <table>
            <thead><tr><th scope="col">Path</th><th scope="col">Device</th><th scope="col">Conflict type</th><th scope="col">Created</th><th scope="col">Status</th><th scope="col">Action</th></tr></thead>
            <tbody>
              {#each resolvedConflicts as conflict (conflict.conflict_id)}
                <tr>
                  <td data-label="Path"><code title={conflict.affected_paths[0] ?? ''}>{conflict.affected_paths[0] ?? '-'}</code>{#if conflict.affected_path_count > 1}<small class="queue-more-paths">+{conflict.affected_path_count - 1} more path{conflict.affected_path_count === 2 ? '' : 's'}</small>{/if}</td>
                  <td data-label="Device">{conflict.device_name}</td>
                  <td data-label="Conflict type">{conflict.conflict_type}</td>
                  <td data-label="Created"><time datetime={conflict.created_at}>{new Date(conflict.created_at).toLocaleString()}</time></td>
                  <td data-label="Status"><Status label={conflict.status_label} /></td>
                  <td data-label="Action">
                    {#if isOpening(conflict)}
                      <button class="secondary" disabled aria-busy="true"><span class="spinner" aria-hidden="true"></span>Opening…</button>
                    {:else}
                      <button class="secondary" on:click={() => onOpen(conflict)}>View</button>
                    {/if}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
        <div class="conflict-queue-cards">
          {#each resolvedConflicts as conflict (conflict.conflict_id)}
            <article class="conflict-queue-card">
              <div class="queue-card-heading"><code title={conflict.affected_paths[0] ?? ''}>{conflict.affected_paths[0] ?? 'Path conflict'}</code><Status label={conflict.status_label} /></div>
              {#if conflict.affected_path_count > 1}<small class="queue-more-paths">+{conflict.affected_path_count - 1} more path{conflict.affected_path_count === 2 ? '' : 's'}</small>{/if}
              <dl>
                <div><dt>Device</dt><dd>{conflict.device_name}</dd></div>
                <div><dt>Type</dt><dd>{conflict.conflict_type}</dd></div>
                <div><dt>Created</dt><dd><time datetime={conflict.created_at}>{new Date(conflict.created_at).toLocaleString()}</time></dd></div>
              </dl>
              {#if isOpening(conflict)}
                <button class="secondary" disabled aria-busy="true"><span class="spinner" aria-hidden="true"></span>Opening…</button>
              {:else}
                <button class="secondary" on:click={() => onOpen(conflict)}>View</button>
              {/if}
            </article>
          {/each}
        </div>
      </div>
    {/if}
  {/if}
</section>
