<script lang="ts">
  import { filterSettingsCatalog, settingsSearchDestination, SETTINGS_CATALOG, SETTINGS_GROUPS, type SettingsPrimaryTab, type SettingsTab } from '$lib/utils/settings-catalog';
  import Key from 'lucide-svelte/icons/key';
  import Palette from 'lucide-svelte/icons/palette';
  import Keyboard from 'lucide-svelte/icons/keyboard';
  import X from 'lucide-svelte/icons/x';
  import Search from 'lucide-svelte/icons/search';
  import CreditCard from 'lucide-svelte/icons/credit-card';
  import Brain from 'lucide-svelte/icons/brain';
  import Bot from 'lucide-svelte/icons/bot';
  import Shield from 'lucide-svelte/icons/shield';
  import AudioLines from 'lucide-svelte/icons/audio-lines';
  import Film from 'lucide-svelte/icons/film';
  import ImageIcon from 'lucide-svelte/icons/image';
  import Plug from 'lucide-svelte/icons/plug';
  import House from 'lucide-svelte/icons/house';
  import StickyNote from 'lucide-svelte/icons/sticky-note';
  import FolderOpen from 'lucide-svelte/icons/folder-open';
  import Archive from 'lucide-svelte/icons/archive';
  import CalendarClock from 'lucide-svelte/icons/calendar-clock';
  import MonitorSmartphone from 'lucide-svelte/icons/monitor-smartphone';
  import Layers from 'lucide-svelte/icons/layers';
  import Users from 'lucide-svelte/icons/users';
  import MessageCircle from 'lucide-svelte/icons/message-circle';
  let {activeTab,settingsSearch=$bindable(''),settingsSearchInput=$bindable(null),onSelect} = $props<{
    activeTab:SettingsPrimaryTab;settingsSearch?:string;settingsSearchInput?:HTMLInputElement|null;
    onSelect:(tab:SettingsTab,fromSearch:boolean)=>void;
  }>();
  const filteredSettingsCatalog=$derived(filterSettingsCatalog(SETTINGS_CATALOG,settingsSearch));
  const settingsIcons: Record<SettingsPrimaryTab, typeof Key> = {
    project: FolderOpen,
    devices: MonitorSmartphone,
    providers: Key,
    agent: Bot,
    chat: MessageCircle,
    memory: Brain,
    notes: StickyNote,
    skills: Layers,
    archived: Archive,
    schedules: CalendarClock,
    appearance: Palette,
    welcome: House,
    shortcuts: Keyboard,
    voice: AudioLines,
    teams: Users,
    billing: CreditCard,
    experimental: Shield,
    images: ImageIcon,
    video: Film,
    mcp: Plug,
  };
</script>
      <aside
        class="settings-navigation flex w-16 shrink-0 flex-col border-r border-[var(--color-border)] bg-[var(--color-surface-0)] sm:w-60"
        aria-label="Settings navigation"
      >
        <div class="hidden p-3 pb-1 sm:block">
          <label for="settings-search" class="sr-only">Search settings</label>
          <div class="relative">
            <Search
              size={13}
              class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)]"
            />
            <input
              bind:this={settingsSearchInput}
              id="settings-search"
              type="search"
              bind:value={settingsSearch}
              placeholder="Search settings"
              class="h-9 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-1)] pl-8 pr-8 text-xs text-[var(--color-text-primary)] outline-none placeholder:text-[var(--color-text-muted)] hover:border-[var(--color-border-bright)] focus-visible:border-[var(--color-accent)]"
            />
            {#if settingsSearch}
              <button
                type="button"
                aria-label="Clear settings search"
                onclick={() => (settingsSearch = '')}
                class="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-[var(--color-text-muted)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/60"
              >
                <X size={12} />
              </button>
            {/if}
          </div>
        </div>

        <nav class="min-h-0 flex-1 overflow-y-auto px-2 py-2" aria-label="Settings sections">
          {#each SETTINGS_GROUPS as group (group)}
            {@const groupEntries = filteredSettingsCatalog.filter((entry) => entry.group === group)}
            {#if groupEntries.length}
              <div class="mb-2">
                <div
                  class="hidden px-2.5 pb-1 pt-3 text-xs font-medium text-[var(--color-text-muted)] sm:block"
                >
                  {group}
                </div>
                <div class="space-y-px">
                  {#each groupEntries as entry (entry.id)}
                    {@const Icon = settingsIcons[entry.id]}
                    <button
                      type="button"
                      class="settings-tab flex h-9 w-full items-center justify-center gap-2.5 rounded-lg px-2.5 text-left focus-visible:outline-none sm:justify-start focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-accent)]/65 {activeTab ===
                      entry.id
                        ? 'settings-tab-active'
                        : ''}"
                      aria-current={activeTab === entry.id ? 'page' : undefined}
                      title={entry.description}
                      data-tooltip-placement="right"
                      aria-label={entry.label}
                      onclick={() => onSelect(settingsSearchDestination(entry.id,settingsSearch),!!settingsSearch.trim())}
                    >
                      <span
                        class="settings-tab-icon flex h-5 w-5 shrink-0 items-center justify-center"
                        aria-hidden="true"><Icon size={15} /></span
                      >
                      <span class="hidden min-w-0 flex-1 truncate text-[13px] sm:block"
                        >{entry.label}</span
                      >
                      <span class="sr-only">{entry.scope}</span>
                    </button>
                  {/each}
                </div>
              </div>
            {/if}
          {/each}
          {#if filteredSettingsCatalog.length === 0}
            <div
              class="m-2 rounded-xl border border-dashed border-[var(--color-border)] px-3 py-5 text-center"
            >
              <p class="text-xs font-medium text-[var(--color-text-secondary)]">
                No settings found
              </p>
              <p class="mt-1 text-[11px] leading-relaxed text-[var(--color-text-muted)]">
                Try a feature, outcome, or scope.
              </p>
              <button
                type="button"
                class="mt-3 min-h-9 rounded-lg px-3 text-[11px] font-medium text-[var(--color-accent)] hover:bg-[var(--color-surface-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/60"
                onclick={() => (settingsSearch = '')}>Clear search</button
              >
            </div>
          {/if}
        </nav>
      </aside>


<style>
  .settings-navigation {
    border-right-color: color-mix(in srgb, var(--color-text-muted) 14%, transparent);
  }
  /* Keep tab paint independent from a dynamically assembled utility class.
   * In the desktop webview that class could leave the old tab's filled layer
   * behind while Billing was mounting. */
  .settings-tab {
    color: var(--color-text-secondary);
    background: transparent;
    transition:
      color 150ms ease,
      background-color 150ms ease;
  }
  .settings-tab .settings-tab-icon {
    color: var(--color-text-muted);
    transition: color 150ms ease;
  }
  .settings-tab:hover {
    color: var(--color-text-primary);
    background: var(--color-surface-2);
  }
  .settings-tab:hover .settings-tab-icon {
    color: var(--color-text-secondary);
  }
  .settings-tab.settings-tab-active {
    color: var(--color-text-primary);
    background: var(--color-surface-3);
    font-weight: 500;
  }
  .settings-tab.settings-tab-active .settings-tab-icon {
    color: var(--color-accent);
  }

</style>
