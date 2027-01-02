<script lang="ts">
  import { onMount } from 'svelte';
  import X from 'lucide-svelte/icons/x';

  let {
    label,
    preview,
    onclose,
    onretry,
    onattach,
  }: {
    label: string;
    preview?: { src?: string; loading: boolean; error?: string };
    onclose: () => void;
    onretry: () => Promise<void>;
    onattach: () => Promise<boolean>;
  } = $props();

  let dialog: HTMLDialogElement;
  let closeButton: HTMLButtonElement;
  let attaching = $state(false);

  onMount(() => {
    const previous = document.activeElement;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.open = true;
    closeButton.focus();
    return () => {
      if (dialog.open) dialog.close?.();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  });

  async function attach() {
    if (!preview?.src || attaching) return;
    attaching = true;
    try {
      if (await onattach()) onclose();
    } finally {
      attaching = false;
    }
  }
</script>

<dialog
  bind:this={dialog}
  class="window-preview-dialog"
  aria-label={`${label} window preview`}
  aria-modal="true"
  oncancel={(event) => {
    event.preventDefault();
    onclose();
  }}
  onclick={(event) => {
    if (event.target === event.currentTarget) onclose();
  }}
  onkeydown={(event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onclose();
    }
  }}
>
  {#if preview?.src}
    <img class="window-image" src={preview.src} alt={`${label} window`} />
  {:else}
    <div class="preview-placeholder">
      {#if preview?.error}
        <p role="status">{preview.error}</p>
        <button type="button" class="mt-2 text-[var(--color-accent)] underline" onclick={onretry}>
          Try again
        </button>
      {:else}
        <p role="status">Loading preview…</p>
      {/if}
    </div>
  {/if}
  <div class="mt-2 flex justify-end gap-2">
    <button
      bind:this={closeButton}
      type="button"
      class="rounded-md bg-[var(--color-surface-2)] p-2 text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-3)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-accent)]"
      aria-label="Close window preview"
      onclick={onclose}
    >
      <X size={16} aria-hidden="true" />
    </button>
    {#if preview?.src}
      <button
        type="button"
        class="rounded-md bg-[var(--color-surface-2)] px-3 py-1.5 text-sm text-[var(--color-accent)] hover:bg-[var(--color-surface-3)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-accent)] disabled:opacity-60"
        aria-label="Attach window screenshot"
        disabled={attaching}
        onclick={attach}
      >
        {attaching ? 'Attaching…' : 'Attach'}
      </button>
    {/if}
  </div>
</dialog>

<style>
  .window-preview-dialog {
    inset: 0;
    margin: auto;
    max-inline-size: min(90vw, 84rem);
    max-block-size: calc(100dvh - 2rem);
    border: 0;
    padding: 0;
    overflow: visible;
    background: transparent;
  }

  .window-preview-dialog::backdrop {
    background: rgb(0 0 0 / 70%);
  }

  .window-image {
    display: block;
    max-inline-size: min(90vw, 84rem);
    max-block-size: calc(100dvh - 5rem);
    border-radius: var(--radius-lg);
    object-fit: contain;
  }

  .preview-placeholder {
    max-inline-size: min(90vw, 30rem);
    border-radius: var(--radius-lg);
    padding: 1rem;
    background: var(--color-surface-2);
    color: var(--color-text-secondary);
    font-size: 0.875rem;
  }
</style>
