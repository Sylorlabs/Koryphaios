<script lang="ts">
  /**
   * Keyboard-shortcut settings pane: the recorder table plus the
   * reset-to-defaults action. Key capture is orchestrated by
   * `shortcutsPane` + the drawer's window-level keydown wiring.
   */
  import SettingsPage from '../SettingsPage.svelte';
  import { shortcutsPane } from './shortcuts-pane-state.svelte';
  import { shortcutStore } from '$lib/stores/shortcuts.svelte';
  import { formatChord } from '$lib/utils/platform';
  import RotateCcw from 'lucide-svelte/icons/rotate-ccw';

  interface Props {
    active: boolean;
  }

  let { active }: Props = $props();
</script>

        <!-- Shortcuts Tab -->
        <div
          class={active
            ? 'flex-1 min-h-0 overflow-y-auto overflow-x-hidden'
            : 'hidden'}
        >
          <SettingsPage
            width="wide"
            title="Keyboard Shortcuts"
            description="Customizable global key bindings"
          >
            {#snippet actions()}
              <button
                type="button"
                onclick={shortcutsPane.resetShortcuts}
                class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[var(--color-border)] text-[var(--color-text-secondary)] text-xs font-medium hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)] transition-colors"
              >
                <RotateCcw size={12} /> Reset to defaults
              </button>
            {/snippet}
            <div class="grid grid-cols-1 gap-x-6 gap-y-1 md:grid-cols-2">
              {#each shortcutStore.list as shortcut (shortcut.id)}
                <div
                  class="group flex items-center justify-between gap-4 rounded-lg px-3 py-2.5 transition-colors hover:bg-[var(--color-surface-2)]"
                  data-testid="shortcut-row"
                  data-shortcut-id={shortcut.id}
                >
                  <div class="min-w-0">
                    <div class="text-[13px] font-medium text-[var(--color-text-primary)]">
                      {shortcut.action}
                    </div>
                    <div class="text-xs text-[var(--color-text-muted)]">{shortcut.description}</div>
                  </div>
                  <button
                    type="button"
                    onclick={() => shortcutsPane.startEditShortcut(shortcut.id)}
                    class="flex shrink-0 items-center gap-1 px-2.5 py-1.5 rounded-md border bg-[var(--color-surface-1)] text-xs font-mono transition-colors
                         {shortcutsPane.editingShortcutId === shortcut.id
                      ? 'ring-2 ring-[var(--color-accent)] border-[var(--color-accent)] text-[var(--color-accent)]'
                      : 'border-[var(--color-border)] text-[var(--color-text-secondary)] group-hover:border-[var(--color-border-bright)] group-hover:text-[var(--color-text-primary)]'}"
                  >
                    {#if shortcutsPane.editingShortcutId === shortcut.id}
                      <span class="animate-pulse">Waiting for keys...</span>
                    {:else}
                      <span>{formatChord(...shortcut.keys)}</span>
                    {/if}
                  </button>
                </div>
              {/each}
            </div>
          </SettingsPage>
        </div>

