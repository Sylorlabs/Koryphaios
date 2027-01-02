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
  const isJump = (id: string) => /^jump_to_chat_[1-9]$/.test(id);
  const jumps = $derived(shortcutStore.list.filter(s => isJump(s.id)).sort((a,b) => a.id.localeCompare(b.id)));
  const ordinary = $derived(shortcutStore.list.filter(s => !isJump(s.id)));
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
            <section class="jump-group" aria-label="Jump to chat shortcuts">
              <h3>Jump to chat</h3>
              <p>Open one of the nine most recent chats in the project on screen.</p>
              <div class="jump-strip" data-testid="jump-shortcut-strip">
                {#each jumps as shortcut (shortcut.id)}
                  <div class="jump-cell" data-testid="shortcut-row" data-shortcut-id={shortcut.id}>
                    <span class="jump-number" aria-hidden="true">{shortcut.id.slice(-1)}</span>
                    <button type="button" class="keycap" class:recording={shortcutsPane.editingShortcutId === shortcut.id}
                      aria-label={shortcut.action + ': ' + formatChord(...shortcut.keys)}
                      onclick={() => shortcutsPane.startEditShortcut(shortcut.id)}>
                      {shortcutsPane.editingShortcutId === shortcut.id ? 'Press keys' : formatChord(...shortcut.keys)}
                    </button>
                  </div>
                {/each}
              </div>
            </section>
            <section class="ordinary-group" aria-label="Other shortcuts">
              <h3>Other shortcuts</h3>
              {#each ordinary as shortcut (shortcut.id)}
                <div class="ordinary-row" data-testid="shortcut-row" data-shortcut-id={shortcut.id}>
                  <div class="shortcut-description">
                    <div class="action">{shortcut.action}</div>
                    <div class="detail">{shortcut.description}</div>
                  </div>
                  <button type="button" class="keycap" class:recording={shortcutsPane.editingShortcutId === shortcut.id}
                    aria-label={shortcut.action + ': ' + formatChord(...shortcut.keys)}
                    onclick={() => shortcutsPane.startEditShortcut(shortcut.id)}>
                    {shortcutsPane.editingShortcutId === shortcut.id ? 'Waiting for keys...' : formatChord(...shortcut.keys)}
                  </button>
                </div>
              {/each}
            </section>
          </SettingsPage>
        </div>

<style>
  h3 {font-size:14px;font-weight:600;color:var(--color-text-primary);margin:0 0 4px}
  p,.detail {font-size:12px;line-height:1.4;color:var(--color-text-muted);margin:0}
  .jump-group {min-width:0;margin-bottom:24px}
  .jump-strip {display:grid;grid-template-columns:repeat(9,minmax(56px,1fr));gap:6px;overflow-x:auto;min-width:0;padding:10px 2px 8px}
  .jump-cell {display:grid;gap:5px;min-width:0;text-align:center;align-content:start}
  .jump-number {font-size:12px;color:var(--color-text-muted);font-variant-numeric:tabular-nums}
  .keycap {padding:7px 9px;border:1px solid var(--color-border);background:var(--color-surface-1);
    color:var(--color-text-secondary);border-radius:6px;font-size:12px;font-family:monospace;overflow-wrap:anywhere;
    min-width:0;transition:background .15s,border-color .15s}
  .keycap:hover,.keycap:focus-visible {color:var(--color-text-primary);background:var(--color-surface-3)}
  .keycap.recording {border-color:var(--color-accent);color:var(--color-accent);outline:1px solid var(--color-accent)}
  .ordinary-group {max-width:44rem;min-width:0}
  .ordinary-row {display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 8px;
    border-radius:7px;min-width:0}
  .ordinary-row:hover {background:var(--color-surface-2)}
  .shortcut-description {min-width:0;flex:1}
  .ordinary-row .keycap {flex:0 1 auto;max-width:45%}
  .action {font-size:13px;font-weight:500;color:var(--color-text-primary);margin-bottom:2px}
</style>
