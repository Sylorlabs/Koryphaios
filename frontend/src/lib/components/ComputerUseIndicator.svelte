<script lang="ts">
  import { computerUseLive as live } from '$lib/stores/computer-use-live.svelte';

  let { tabId }: { tabId: string } = $props();
  const owner = $derived(live.browserOwner(tabId));
</script>

{#if owner}
  <div class="computer-indicator">
    <span role="status">Koryphaios is working in this window</span>
    <button type="button" onclick={() => live.openChat(owner)}>Open chat</button>
    <button
      type="button"
      aria-label="Stop computer use"
      disabled={live.stopping}
      onclick={() => void live.stop(owner)}
    >
      {live.stopping ? 'Stopping…' : 'Stop'}
    </button>
    {#if live.stopError(owner)}<span role="alert">{live.stopError(owner)}</span>{/if}
  </div>
{/if}

<style>
  .computer-indicator {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    align-items: center;
    padding: 5px 8px;
    color: var(--color-text-primary);
    background: color-mix(in srgb, var(--color-accent) 10%, var(--color-surface-1));
  }
  [role='status'] {
    flex: 1 1 155px;
  }
  [role='status']::before {
    content: '';
    display: inline-block;
    width: 7px;
    height: 7px;
    margin-inline: 2px 8px;
    border-radius: 50%;
    background: var(--color-accent);
    box-shadow: 0 0 7px var(--color-accent);
  }
  button {
    padding: 4px 8px;
    border-radius: var(--radius-sm);
    background: var(--color-surface-2);
    font-weight: 600;
  }
  button:hover {
    background: var(--color-surface-3);
  }
  [role='alert'] {
    width: 100%;
    color: var(--color-error);
  }
</style>
