<script lang="ts">
  import type { Snippet } from 'svelte';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  interface Props { name: string; tokens: string; children: Snippet; }
  let { name, tokens, children }: Props = $props();
</script>

<details class="usage-model-disclosure">
  <summary class="flex min-w-0 cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-xs hover:bg-[var(--color-surface-3)]">
    <span class="min-w-0 flex-1 break-words font-medium text-[var(--color-text-primary)]">{name}</span>
    <span class="shrink-0 whitespace-nowrap font-mono tabular-nums text-[var(--color-text-muted)]">{tokens} tokens</span>
    <ChevronDown size={14} class="usage-disclosure-chevron shrink-0 text-[var(--color-text-muted)]" />
  </summary>
  <div class="space-y-1 border-t border-[var(--color-border)]/60 px-3 py-2 text-[11px] text-[var(--color-text-muted)]">
    {@render children()}
  </div>
</details>

<style>
  .usage-model-disclosure { min-width: 0; border-radius: 0.6rem; background: var(--color-surface-1); }
  summary { list-style: none; }
  summary::-webkit-details-marker { display: none; }
  summary:focus-visible { outline: 2px solid var(--color-accent); outline-offset: -2px; }
  details[open] :global(.usage-disclosure-chevron) { transform: rotate(180deg); }
</style>
