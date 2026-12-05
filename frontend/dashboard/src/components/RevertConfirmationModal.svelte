<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte';

  /** A revert of this many files is big enough that a mistyped apply would be expensive to notice. */
  export let fileCount = 0;
  export let commitSubject = '';
  export let commitSha = '';
  export let busy = false;
  export let error = '';
  export let onSubmit: () => void | Promise<void> = () => {};
  export let onCancel: () => void | Promise<void> = () => {};

  let dialog: HTMLElement | null = null;
  let confirmationInput: HTMLInputElement | null = null;
  let previousFocus: HTMLElement | null = null;
  let closing = false;
  let confirmation = '';

  $: expectedCount = String(fileCount);

  function focusableElements() {
    return [...(dialog?.querySelectorAll<HTMLElement>('button, input, select, textarea, [href], [tabindex]:not([tabindex="-1"])') ?? [])]
      .filter((element) => !element.hasAttribute('disabled') && element.getClientRects().length > 0);
  }

  async function cancel() {
    if (closing || busy) return;
    closing = true;
    await onCancel();
    await tick();
    restoreFocus();
  }

  function restoreFocus() {
    const target = previousFocus?.isConnected && previousFocus.getClientRects().length > 0 && !previousFocus.closest('[inert]') && !previousFocus.hasAttribute('disabled')
      ? previousFocus
      : document.querySelector<HTMLElement>('.app-header h1, .connection-panel h1');
    target?.focus();
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!busy) void cancel();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = focusableElements();
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  onMount(() => {
    previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    void tick().then(() => confirmationInput?.focus());
    document.addEventListener('keydown', handleKeydown);
  });

  onDestroy(() => {
    document.removeEventListener('keydown', handleKeydown);
    if (!closing) restoreFocus();
  });
</script>

<div class="modal" aria-hidden="false">
  <div bind:this={dialog} class="dialog revert-confirmation" role="dialog" aria-modal="true" aria-labelledby="revert-confirmation-title" aria-describedby="revert-confirmation-description" tabindex="-1">
    <p class="eyebrow">Large revert</p>
    <h2 id="revert-confirmation-title">Revert {fileCount.toLocaleString()} files?</h2>
    <p id="revert-confirmation-description">
      This one commit reverts <strong>{fileCount.toLocaleString()} files</strong> on <strong>{commitSubject || 'this commit'}</strong>.
      Nothing is rewritten: obts writes one new commit that restores the bytes from before it, and that commit can be reverted again.
    </p>
    <dl class="revert-confirmation-facts">
      <div><dt>Commit</dt><dd><code>{commitSha}</code></dd></div>
      <div><dt>Files</dt><dd>{fileCount.toLocaleString()}</dd></div>
    </dl>
    <form on:submit|preventDefault={() => onSubmit()}>
      <label>Type the number of files, <code>{expectedCount}</code>, to confirm
        <input bind:this={confirmationInput} bind:value={confirmation} aria-label={`Type ${expectedCount} to confirm`} inputmode="numeric" autocomplete="off" autocapitalize="off" spellcheck="false" disabled={busy} />
      </label>
      {#if error}<p class="error" role="alert">{error}</p>{/if}
      <div class="actions">
        <button type="button" class="secondary" disabled={busy} on:click={() => void cancel()}>Cancel</button>
        <button class="primary" disabled={busy || confirmation.trim() !== expectedCount}>Apply revert</button>
      </div>
    </form>
  </div>
</div>
