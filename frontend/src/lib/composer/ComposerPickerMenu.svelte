<script lang="ts">
  // The trigger dropdown above the textarea: `/` lists commands & skills,
  // `@` lists project files. Keyboard navigation lives in CommandInput's
  // keydown handler; this is only the menu surface.
  import type { ComposerPicker } from './picker.svelte';

  interface Props {
    picker: ComposerPicker;
  }

  let { picker }: Props = $props();
</script>

{#if picker.open}
  <div
    class="mb-3 overflow-hidden rounded-xl border"
    style="background: var(--color-surface-2); border-color: var(--color-border);"
  >
    <div
      class="px-3 py-2 text-xs font-medium"
      style="color: var(--color-text-muted); border-bottom: 1px solid var(--color-border);"
    >
      {picker.trigger?.trigger === '/' ? 'Commands & skills' : 'Files'}
    </div>
    <div class="py-1 max-h-56 overflow-y-auto">
      {#if picker.items.length === 0}
        <div class="px-3 py-2 text-xs" style="color: var(--color-text-muted);">
          {picker.trigger?.trigger === '@'
            ? 'Loading project files…'
            : picker.skillsLoading
              ? 'Loading skills…'
              : picker.skillsError
                ? `Skills unavailable: ${picker.skillsError}`
                : 'No matches'}
        </div>
      {:else}
        {#each picker.items as item, index (item.key)}
          <button
            type="button"
            class="flex w-full items-start justify-between gap-3 px-3 py-2 text-left transition-colors {index ===
            picker.selectedIndex
              ? 'bg-[var(--color-surface-3)]'
              : 'hover:bg-[var(--color-surface-3)]'}"
            onclick={() => void picker.apply(item)}
          >
            <div class="min-w-0">
              <div class="text-sm font-medium" style="color: var(--color-text-primary);">
                {item.type === 'command'
                  ? `/${item.value}`
                  : item.type === 'skill'
                    ? `/skill ${item.value}`
                    : `@${item.label}`}
              </div>
              <div class="truncate text-xs" style="color: var(--color-text-muted);">
                {item.description}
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
                  >{item.invocationMode === 'user-invoked' ? 'manual' : 'automatic'}</span
                >
                <span
                  class="rounded-full border px-1.5 py-0.5 text-[10px]"
                  style="border-color: var(--color-border); color: var(--color-text-muted);"
                  title={item.collision
                    ? 'Personal and project versions share this name; this is the current default or saved source choice'
                    : undefined}
                  >{item.bundled ? 'built-in' : item.source}</span
                >
              </div>
            {:else}
              <div class="shrink-0 text-xs" style="color: var(--color-text-muted);">
                {item.type}
              </div>
            {/if}
          </button>
        {/each}
      {/if}
    </div>
  </div>
{/if}
