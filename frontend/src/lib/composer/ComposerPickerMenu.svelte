<script lang="ts">
  // The trigger dropdown above the textarea: `/` lists commands & skills,
  // `@` lists files, windows and browser tabs. CommandInput handles keyboard navigation.
  import SkillPreviewBadge from '../components/SkillPreviewBadge.svelte';
  import Scan from 'lucide-svelte/icons/scan';
  import ComposerWindowPreview from './ComposerWindowPreview.svelte';
  import type { ComposerPicker } from './picker.svelte';

  interface Props {
    picker: ComposerPicker;
  }

  let { picker }: Props = $props();
  let list = $state<HTMLDivElement>();
  let previewKey = $state<string>();
  const previewItem = $derived(
    picker.open && previewKey
      ? picker.items.find((item) => item.type === 'window' && item.key === previewKey)
      : undefined,
  );

  $effect(() => {
    if (previewKey && !previewItem) previewKey = undefined;
  });

  $effect(() => {
    const index = picker.selectedIndex;
    if (index > 0) list?.children[index]?.scrollIntoView?.({ block: 'nearest' });
    else if (list) list.scrollTop = 0;
  });
</script>

{#if picker.open}
  <div class="mb-2 overflow-hidden rounded-lg bg-[var(--color-surface-2)]">
    {#if picker.trigger?.trigger === '/' || picker.discovery === 'loading' || picker.discovery === 'failed'}
      <div class="px-3 pb-1 pt-2 text-xs text-[var(--color-text-muted)]" role="status">
        {#if picker.trigger?.trigger === '/'}
          Commands & skills
          {#if picker.items.some(item=>item.type==='skill'&&item.preview)}<span class="ml-2">V0.5 Preview</span>{/if}
        {:else if picker.discovery === 'loading'}
          Finding windows and tabs…
        {:else}
          Window discovery unavailable
        {/if}
      </div>
    {/if}
    <div bind:this={list} class="max-h-56 overflow-y-auto p-1">
      {#if picker.items.length === 0 && picker.discovery !== 'loading'}
        <div class="px-3 py-2 text-xs" style="color: var(--color-text-muted);">
          {picker.trigger?.trigger === '@'
            ? 'No matches'
            : picker.skillsLoading
              ? 'Loading skills…'
              : picker.skillsError
                ? `Skills unavailable: ${picker.skillsError}`
                : 'No matches'}
        </div>
      {:else}
        {#each picker.items as item, index (item.key)}
          {@const preview = item.type === 'window' ? picker.windowPreview(item) : undefined}
          <div
            class="flex items-center rounded-md transition-colors {index === picker.selectedIndex
              ? 'bg-[var(--color-surface-3)]'
              : 'hover:bg-[var(--color-surface-3)] focus-within:bg-[var(--color-surface-3)]'}"
          >
            <button
              type="button"
              class="flex min-w-0 flex-1 items-start justify-between gap-3 rounded-md px-2.5 py-1.5 text-left focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--color-accent)]"
              title={item.type === 'skill' && item.preview ? item.preview.reasons.join(' · ') : item.type === 'tab' ? item.description : undefined}
              disabled={item.type==='skill'&&item.preview?.automaticAllowed===false}
              onclick={() => void picker.apply(item)}
            >
              <div class="min-w-0">
                <div class="truncate text-sm font-medium text-[var(--color-text-primary)]">
                  {item.type === 'command'
                    ? `/${item.value}`
                    : item.type === 'skill'
                      ? `/skill ${item.value}`
                      : `@${item.label}`}
                </div>
                <div class="truncate text-xs" style="color: var(--color-text-muted);">
                  {item.type === 'window' ? `${item.label} screenshot` : item.description}
                </div>
              </div>
              {#if item.type === 'skill'}
                <div class="flex shrink-0 items-center gap-1">
                  <span
                    class="rounded-full border px-1.5 py-0.5 text-[10px] font-medium"
                    style="border-color: color-mix(in srgb, var(--color-accent) 45%, var(--color-border)); color: var(--color-accent); background: color-mix(in srgb, var(--color-accent) 8%, transparent);"
                    >Skill</span
                  >
                  <span
                    class="rounded-full border px-1.5 py-0.5 text-[10px]"
                    style="border-color: var(--color-border); color: var(--color-text-muted);"
                    >{item.preview?.automaticAllowed===false?'unavailable':item.invocationMode === 'user-invoked' ? 'manual' : 'automatic'}</span
                  >
                  <span
                    class="rounded-full border px-1.5 py-0.5 text-[10px]"
                    style="border-color: var(--color-border); color: var(--color-text-muted);"
                    title={item.collision
                      ? 'Personal and project versions share this name; this is the current default or saved source choice'
                      : undefined}>{item.bundled ? 'built-in' : item.source}</span
                  >
                  {#if item.preview}<SkillPreviewBadge preview={item.preview} version={item.version}/>{/if}
                </div>
              {:else}
                <div class="shrink-0 text-[11px] text-[var(--color-text-muted)]">
                  {item.type === 'tab' || item.type === 'window' ? 'Computer use' : item.type}
                </div>
              {/if}
            </button>
            {#if item.type === 'window'}
              <button
                type="button"
                data-window-preview={item.key}
                class="m-1.5 ml-0 flex h-9 w-16 shrink-0 items-center justify-center overflow-hidden rounded bg-[var(--color-surface-1)] text-[var(--color-text-muted)] transition-[filter] hover:brightness-110 focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--color-accent)]"
                aria-haspopup="dialog"
                aria-label={`Preview ${item.label} window`}
                title={`${item.label} screenshot`}
                aria-busy={preview?.loading || undefined}
                onclick={() => {
                  previewKey = item.key;
                  void picker.requestWindowPreview(item);
                }}
              >
                {#if preview?.src}
                  <img src={preview.src} alt="" class="size-full object-contain" />
                {:else if preview?.loading}
                  <span
                    class="size-full animate-pulse bg-[var(--color-surface-3)]"
                    aria-hidden="true"
                  ></span>
                {:else}
                  <Scan size={15} aria-hidden="true" />
                {/if}
              </button>
            {/if}
          </div>
        {/each}
      {/if}
    </div>
  </div>
{/if}

{#if previewItem?.type === 'window'}
  {@const item = previewItem}
  <ComposerWindowPreview
    label={item.label}
    preview={picker.windowPreview(item)}
    onclose={() => (previewKey = undefined)}
    onretry={() => picker.requestWindowPreview(item)}
    onattach={() => picker.attachWindowPreview(item)}
  />
{/if}
