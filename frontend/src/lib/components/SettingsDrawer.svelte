<script lang="ts">
  /**
   * Settings drawer shell: navigation rail, open/close orchestration (focus
   * trap, Escape, unsaved-edits confirmation) and the pane host. Feature panes
   * and their dialogs live under `settings/`; per-pane feature state lives in
   * the matching `*-pane-state.svelte.ts` singletons so it survives the
   * drawer's mount boundary exactly as it did when everything was local.
   */
  import { onMount, tick } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import { providersStore } from '$lib/stores/providers.svelte';
  import { memoryStore } from '$lib/stores/memory.svelte';
  import { agentSettingsStore } from '$lib/stores/agent-settings.svelte';
  import { experimentalStore } from '$lib/stores/experimental.svelte';
  import { collaborationStore } from '$lib/stores/collaboration.svelte';
  import { notesStore } from '$lib/stores/notes.svelte';
  import { projectStore } from '$lib/stores/project.svelte';
  import { mcpServersStore } from '$lib/stores/mcp-servers.svelte';
  import {
    readSavedSettingsTab,
    settingsShell,
  } from './settings/settings-shell-state.svelte';
  import { providersPane } from './settings/providers/providers-pane-state.svelte';
  import { shortcutsPane } from './settings/shortcuts/shortcuts-pane-state.svelte';
  import ProvidersSettingsPane from './settings/providers/ProvidersSettingsPane.svelte';
  import ProvidersSettingsOverlays from './settings/providers/ProvidersSettingsOverlays.svelte';
  import ShortcutsSettingsPane from './settings/shortcuts/ShortcutsSettingsPane.svelte';
  import BillingSettingsPane from './settings/billing/BillingSettingsPane.svelte';
  import TeamsSettingsPane from './settings/teams/TeamsSettingsPane.svelte';
  import MemoryEditor from './MemoryEditor.svelte';
  import AgentSettings from './AgentSettings.svelte';
  import ExperimentalSettings from './ExperimentalSettings.svelte';
  import ColorPickerModal from './ColorPickerModal.svelte';
  import AppearanceSettings from './AppearanceSettings.svelte';
  import ConfirmDialog from './ConfirmDialog.svelte';
  import VoiceSettings from './VoiceSettings.svelte';
  import ImageSettings from './ImageSettings.svelte';
  import VideoSettings from './VideoSettings.svelte';
  import WelcomeSettings from './WelcomeSettings.svelte';
  import McpServersSettings from './McpServersSettings.svelte';
  import AgentRegistrySettings from './settings/AgentRegistrySettings.svelte';
  import ArchivedChatsSettings from './ArchivedChatsSettings.svelte';
  import ScheduledTasksSettings from './ScheduledTasksSettings.svelte';
  import LinkDevicePanel from './LinkDevicePanel.svelte';
  import ComputeNodesSettings from './settings/compute/ComputeNodesSettings.svelte';
  import SkillsWorkspace from './SkillsWorkspace.svelte';
  import ProjectIdentitySettings from './settings/ProjectIdentitySettings.svelte';
  import NotesSettings from './settings/NotesSettings.svelte';
  import {
    filterSettingsCatalog,
    resolveSettingsTab,
    SETTINGS_CATALOG,
    SETTINGS_GROUPS,
    type SettingsTab,
  } from '$lib/utils/settings-catalog';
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
  import Cpu from 'lucide-svelte/icons/cpu';

  interface Props {
    open?: boolean;
    initialTab?: SettingsTab | undefined;
    initialAgentSection?: 'permissions';
    voiceSetupRequired?: boolean;
    onClose?: () => void;
  }

  let {
    open = false,
    initialTab,
    initialAgentSection,
    voiceSetupRequired = false,
    onClose,
  }: Props = $props();
  let settingsSearch = $state('');
  const activeTab = $derived(settingsShell.activeTab);
  let wasOpen = $state(false);
  let settingsDialog = $state<HTMLDivElement | null>(null);
  let settingsSearchInput = $state<HTMLInputElement | null>(null);
  let previouslyFocused = $state<HTMLElement | null>(null);
  const settingsIcons: Record<SettingsTab, typeof Key> = {
    project: FolderOpen,
    devices: MonitorSmartphone,
    providers: Key,
    agent: Bot,
    agents: Users,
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
    compute: Cpu,
  };

  const filteredSettingsCatalog = $derived(filterSettingsCatalog(SETTINGS_CATALOG, settingsSearch));
  const settingsEntryDescription = (id: SettingsTab): string | undefined =>
    SETTINGS_CATALOG.find((entry) => entry.id === id)?.description;

  function selectSettingsTab(tab: SettingsTab) {
    settingsShell.selectTab(tab);
  }

  // AppearanceSettings owns the pick targets; the modal renders here at the
  // drawer root like every other overlay.
  let showColorPicker = $state(false);
  let colorPickerTarget = $state<'primary' | 'secondary' | 'theme'>('primary');
  let colorPickerScheme = $state<'dark' | 'light'>('dark');

  let skillsHaveUnsavedChanges = $state(false);
  let agentSettingsHaveUnsavedChanges = $state(false);
  let showUnsavedEditsCloseConfirmation = $state(false);
  let pendingSettingsCloseAction: (() => void) | null = null;

  function finishSettingsClose() {
    const action = pendingSettingsCloseAction;
    pendingSettingsCloseAction = null;
    onClose?.();
    action?.();
  }

  function requestSettingsCloseWith(action: (() => void) | null = null) {
    pendingSettingsCloseAction = action;
    if (skillsHaveUnsavedChanges || agentSettingsHaveUnsavedChanges) {
      showUnsavedEditsCloseConfirmation = true;
      return;
    }
    finishSettingsClose();
  }

  function requestSettingsClose() {
    requestSettingsCloseWith();
  }

  // Apply a requested destination only as the drawer opens. This lets a
  // contextual shortcut (such as Goal settings) land on Advanced without
  // forcing the user back there when they explore another settings tab.
  $effect(() => {
    settingsShell.setOpen(open);
    if (open && !wasOpen) {
      previouslyFocused =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      selectSettingsTab(resolveSettingsTab(initialTab, readSavedSettingsTab()));
      settingsSearch = '';
      memoryStore.setActiveTab('settings');
      agentSettingsStore.setActiveTab('settings');
      void tick().then(() => {
        if (settingsSearchInput?.getClientRects().length) settingsSearchInput.focus();
        else settingsDialog?.focus();
      });
    } else if (!open && wasOpen) {
      // Reopening rebuilds the panes it needs, so nothing stale survives a
      // closed drawer. Every pane is still mounted while it is in use.
      settingsShell.resetVisitedTabs();
      const target = previouslyFocused;
      previouslyFocused = null;
      void tick().then(() => target?.focus());
    }
    wasOpen = open;
  });

  // Mount the pane the user actually opened. Panes that were never opened stay
  // unmounted, so their work never competes with the one that is on screen.
  $effect(() => {
    if (open) settingsShell.markTabVisited(activeTab);
  });

  onMount(() => {
    const openProviderAccounts = () => {
      selectSettingsTab('providers');
      const ambiguous = providersStore.cliAccountSelectionRequired[0];
      if (ambiguous) {
        providersPane.expandedProvider = ambiguous;
        void providersStore.loadProviderAccounts(ambiguous, true);
      }
    };
    window.addEventListener('open-provider-account-settings', openProviderAccounts);
    const trackUnsavedSkills = (event: Event) => {
      skillsHaveUnsavedChanges = (event as CustomEvent<{ dirty?: boolean }>).detail?.dirty === true;
    };
    const trackUnsavedAgentSettings = (event: Event) => {
      agentSettingsHaveUnsavedChanges =
        (event as CustomEvent<{ dirty?: boolean }>).detail?.dirty === true;
    };
    window.addEventListener('koryphaios:skills-dirty', trackUnsavedSkills);
    window.addEventListener('koryphaios:agent-settings-dirty', trackUnsavedAgentSettings);
    // Capture before the page-level shortcut handler. Otherwise assigning a
    // binding such as the primary-modifier chord can trigger the old global
    // action before this
    // drawer has a chance to save the newly captured binding.
    const captureShortcutAssignment = (event: KeyboardEvent) => {
      if (shortcutsPane.editingShortcutId) shortcutsPane.handleShortcutKeydown(event);
    };
    window.addEventListener('keydown', captureShortcutAssignment, { capture: true });
    // macOS never delivers fn/Globe to a webview, so the shell relays it and
    // the editor records it here — otherwise Fn could never be assigned even
    // though the voice binding can be set to it.
    const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
    let unlistenNativeFn: (() => void) | null = null;
    if (inTauri) {
      void import('@tauri-apps/api/event').then(({ listen }) => {
        void listen('voice://fn-down', () => {
          if (!shortcutsPane.editingShortcutId) return;
          shortcutsPane.commitCapturedShortcut(['Fn']);
        }).then((u) => {
          unlistenNativeFn = u;
        });
      });
    }
    return () => {
      window.removeEventListener('open-provider-account-settings', openProviderAccounts);
      window.removeEventListener('koryphaios:skills-dirty', trackUnsavedSkills);
      window.removeEventListener('koryphaios:agent-settings-dirty', trackUnsavedAgentSettings);
      window.removeEventListener('keydown', captureShortcutAssignment, { capture: true });
      unlistenNativeFn?.();
    };
  });

  // Project-scoped panes reload when the project changes while they are open.
  // `loadedAgentProject` keeps an
  // uninitialized sentinel so the first Agent open still loads that scope.
  let loadedNotesProject: string | null = null;
  let loadedAgentProject: string | null | undefined = undefined;
  let loadedAgentSkillsProject: string | null | undefined = undefined;

  $effect(() => {
    const projectPath = projectStore.currentPath;
    if (open && activeTab === 'notes' && loadedNotesProject !== projectPath) {
      loadedNotesProject = projectPath;
      void notesStore.fetchAgentPermissions();
      // Settings are persisted server-side (context injection honors them) —
      // refresh from the source of truth instead of trusting the local mirror.
      void notesStore.fetchSettings();
    }
    if (open && activeTab === 'agent' && loadedAgentProject !== projectPath) {
      loadedAgentProject = projectPath;
      void agentSettingsStore.loadSettingsAndPreferences();
    }
    if (open && activeTab === 'skills' && loadedAgentSkillsProject !== projectPath) {
      loadedAgentSkillsProject = projectPath;
      void agentSettingsStore.loadAll();
    }
  });

  let lastInitializedTab = $state<SettingsTab | null>(null);
  let handledTeamSettingsRequest = 0;

  $effect(() => {
    if (collaborationStore.settingsRequest > handledTeamSettingsRequest) {
      handledTeamSettingsRequest = collaborationStore.settingsRequest;
      selectSettingsTab('teams');
    }
  });

  $effect(() => {
    if (!open) {
      lastInitializedTab = null;
      return;
    }

    if (activeTab === lastInitializedTab) return;
    lastInitializedTab = activeTab;

    // Project-aware effects above own Memory and Agent initialization. Calling
    // them again here caused duplicate requests and visible loading flicker.
    if (activeTab === 'experimental') void experimentalStore.loadAll();
    if (activeTab === 'mcp') void mcpServersStore.loadAll();
  });

  function handleKeydown(e: KeyboardEvent) {
    if (!open || e.defaultPrevented) return;
    if (e.key === 'Escape') {
      if (
        providersPane.showModelSelector ||
        showColorPicker ||
        providersPane.showRotateDialog ||
        providersPane.showAccountManageDialog ||
        providersPane.pendingDeleteProvider
      )
        return;
      requestSettingsClose();
      return;
    }
    if (e.key !== 'Tab' || !settingsDialog?.contains(e.target as Node)) return;
    const focusable = [
      ...settingsDialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    ].filter((element) => element.getClientRects().length > 0);
    const first = focusable[0];
    const last = focusable.at(-1);
    if (!first || !last) return;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
</script>

<svelte:window
  onkeydown={(e) => {
    if (shortcutsPane.editingShortcutId) shortcutsPane.handleShortcutKeydown(e);
    else handleKeydown(e);
  }}
/>

{#if open}
  <div
    bind:this={settingsDialog}
    tabindex="-1"
    class="fixed inset-0 z-[var(--z-modal)] flex min-h-0 flex-col"
    style="background: var(--color-surface-1);"
    role="dialog"
    aria-modal="true"
    aria-labelledby="settings-title"
    data-testid="settings-drawer"
    in:fly={{ y: 14, duration: 200 }}
    out:fade={{ duration: 140 }}
  >
    <!-- Header -->
    <div
      class="settings-frame-header flex h-14 shrink-0 items-center justify-between border-b px-5"
      style="background: var(--color-surface-0);"
    >
      <div class="flex min-w-0 flex-wrap items-center gap-x-3.5 gap-y-1">
        <h2
          id="settings-title"
          class="text-[15px] font-semibold tracking-tight"
          style="color: var(--color-text-primary);"
        >
          Settings
        </h2>
      </div>
      <button
        type="button"
        class="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--color-text-muted)] transition-colors hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/60"
        onclick={requestSettingsClose}
        aria-label="Close settings"
      >
        <X size={16} />
      </button>
    </div>

    <div class="flex min-h-0 flex-1 overflow-hidden">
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
                      onclick={() => selectSettingsTab(entry.id)}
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

      <!-- Content Area. Every tab panel below is a `flex-1` scroll child of this
           column, so each one MUST carry `min-h-0`: a flex item's automatic
           minimum size is its content height, so without it the panel refuses to
           shrink, grows past the clipped parent, and its own scrollbar never
           engages (scrolling the page appears to do nothing). `overflow-x-hidden`
           keeps a stray horizontal scrollbar from appearing at all. -->
      <div class="settings-content flex min-w-0 flex-1 flex-col overflow-hidden">
        <!-- Providers Tab -->
        <div
          class={activeTab === 'providers'
            ? 'flex-1 min-h-0 overflow-y-auto overflow-x-hidden'
            : 'hidden'}
        >
          <ProvidersSettingsPane
            {open}
            active={activeTab === 'providers'}
            description={settingsEntryDescription('providers')}
          />
        </div>

        <!-- Panes below mount on first visit. Speech, images, video, MCP and
             the welcome cards all fetch on mount, so rendering them with the
             drawer fired those requests before the user had opened them. -->
        {#if open && settingsShell.visitedTabs.has('voice')}
          <div class={activeTab === 'voice' ? 'flex-1 min-h-0 overflow-y-auto' : 'hidden'}>
            <VoiceSettings attention={voiceSetupRequired} />
          </div>
        {/if}
        {#if open && settingsShell.visitedTabs.has('images')}
          <div class={activeTab === 'images' ? 'flex-1 min-h-0 overflow-y-auto' : 'hidden'}>
            <ImageSettings />
          </div>
        {/if}
        {#if open && settingsShell.visitedTabs.has('video')}
          <div class={activeTab === 'video' ? 'flex-1 min-h-0 overflow-y-auto' : 'hidden'}>
            <VideoSettings />
          </div>
        {/if}
        {#if open && settingsShell.visitedTabs.has('mcp')}
          <div class={activeTab === 'mcp' ? 'flex-1 min-h-0 overflow-y-auto' : 'hidden'}>
            <McpServersSettings />
          </div>
        {/if}
        {#if open && settingsShell.visitedTabs.has('compute')}
          <div class={activeTab === 'compute' ? 'flex-1 min-h-0 overflow-y-auto' : 'hidden'}>
            <ComputeNodesSettings />
          </div>
        {/if}
        {#if open && settingsShell.visitedTabs.has('agents')}
          <div class={activeTab === 'agents' ? 'flex-1 min-h-0 overflow-y-auto' : 'hidden'}>
            <AgentRegistrySettings active={activeTab === 'agents'} />
          </div>
        {/if}

        {#if open && settingsShell.visitedTabs.has('appearance')}
          <div class={activeTab === 'appearance' ? 'flex-1 min-h-0 overflow-y-auto' : 'hidden'}>
            <AppearanceSettings
              bind:showColorPicker
              bind:colorPickerTarget
              bind:colorPickerScheme
            />
          </div>
        {/if}

        {#if open && settingsShell.visitedTabs.has('welcome')}
          <div class={activeTab === 'welcome' ? 'flex-1 min-h-0 overflow-y-auto' : 'hidden'}>
            <WelcomeSettings onReplayWalkthrough={() => requestSettingsClose()} />
          </div>
        {/if}

        <!-- Shortcuts Tab -->
        <ShortcutsSettingsPane active={activeTab === 'shortcuts'} />

        <!-- Billing Tab -->
        <BillingSettingsPane {open} active={activeTab === 'billing'} />

        <!-- Memory Tab -->
        {#if open && activeTab === 'devices'}
          <div class="flex-1 min-h-0 overflow-y-auto"><LinkDevicePanel /></div>
        {/if}
        {#if open && activeTab === 'project'}
          <ProjectIdentitySettings />
        {/if}
        {#if open && activeTab === 'memory'}
          <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <MemoryEditor />
          </div>
        {/if}

        <!-- Keep skill drafts mounted while navigating between settings panes. -->
        {#if open && settingsShell.skillsVisited}
          <div
            class={activeTab === 'skills'
              ? 'skills-settings-workspace flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden'
              : 'hidden'}
          >
            <SkillsWorkspace active={activeTab === 'skills'} />
          </div>
        {/if}

        <!-- Archived chats Tab -->
        {#if open && activeTab === 'archived'}
          <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <ArchivedChatsSettings />
          </div>
        {/if}

        {#if open && activeTab === 'schedules'}
          <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <ScheduledTasksSettings />
          </div>
        {/if}

        <!-- Agent Tab -->
        <div
          class={activeTab === 'agent'
            ? 'flex-1 min-h-0 min-w-0 overflow-hidden flex flex-col'
            : 'hidden'}
        >
          <AgentSettings
            active={open && activeTab === 'agent'}
            focusPermissions={open &&
              activeTab === 'agent' &&
              initialAgentSection === 'permissions'}
          />
        </div>

        <!-- Experimental Tab -->
        <div
          class={activeTab === 'experimental'
            ? 'flex-1 min-h-0 min-w-0 overflow-hidden flex flex-col'
            : 'hidden'}
        >
          <ExperimentalSettings />
        </div>

        <!-- Teams Tab -->
        <TeamsSettingsPane active={activeTab === 'teams'} />

        <!-- Notes Tab -->
        <div
          class={activeTab === 'notes'
            ? 'notes-settings-scroll flex-1 min-h-0 overflow-y-auto overflow-x-hidden'
            : 'hidden'}
        >
          <NotesSettings onNavigate={requestSettingsCloseWith} />
        </div>
      </div>
    </div>
  </div>
{/if}

<ProvidersSettingsOverlays />

<ColorPickerModal
  open={showColorPicker}
  target={colorPickerTarget}
  scheme={colorPickerScheme}
  onClose={() => {
    showColorPicker = false;
  }}
/>

<ConfirmDialog
  open={showUnsavedEditsCloseConfirmation}
  title={skillsHaveUnsavedChanges
    ? 'Discard unsaved skill edits?'
    : 'Keep unsaved Agent settings edits?'}
  message={skillsHaveUnsavedChanges
    ? agentSettingsHaveUnsavedChanges
      ? 'The Skills workspace has unsaved edits and Agent Preferences or Manager Notes have a local recovery draft. Closing now discards the skill edits held in memory. Agent editor drafts stay recoverable on this device.'
      : 'The Skills workspace has unsaved edits, including any in-progress new skill. Closing Settings now discards those in-memory edits.'
    : 'Agent Preferences or Manager Notes have unsaved edits. They are retained as a local recovery draft on this device and will be restored when you reopen Settings.'}
  confirmLabel={skillsHaveUnsavedChanges
    ? 'Discard skills and close'
    : 'Keep recovery draft and close'}
  variant="warning"
  onCancel={() => {
    showUnsavedEditsCloseConfirmation = false;
    pendingSettingsCloseAction = null;
  }}
  onConfirm={() => {
    showUnsavedEditsCloseConfirmation = false;
    skillsHaveUnsavedChanges = false;
    finishSettingsClose();
  }}
/>

<style>
  .notes-settings-scroll {
    container: notes-settings / inline-size;
  }
  .settings-frame-header {
    border-bottom-color: color-mix(in srgb, var(--color-text-muted) 14%, transparent);
  }
  .settings-navigation {
    border-right-color: color-mix(in srgb, var(--color-text-muted) 14%, transparent);
  }
  .settings-content {
    background: var(--color-surface-1);
  }
  /* Switching sections is a cross-fade, not a hard swap of opaque blocks. The
     class switches between the pane's layout and `hidden`, so the same element
     re-entering is what replays the animation. */
  .settings-content > div:not(.hidden) {
    animation: settings-pane-in var(--duration-normal) var(--ease-out);
  }
  @keyframes settings-pane-in {
    from {
      opacity: 0;
      transform: translateY(6px);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }
  .settings-content :global(.input),
  .settings-content :global(input),
  .settings-content :global(textarea) {
    border-color: color-mix(in srgb, var(--color-text-muted) 17%, transparent);
    border-radius: 7px;
    background: var(--color-surface-2);
  }
  .settings-content :global(.rounded-2xl.border),
  .settings-content :global(.rounded-xl.border) {
    border-color: color-mix(in srgb, var(--color-text-muted) 14%, transparent);
    border-radius: 9px;
    box-shadow: none;
  }
  .settings-content :global(.rounded-2xl.border:hover),
  .settings-content :global(.rounded-xl.border:hover) {
    border-color: color-mix(in srgb, var(--color-text-muted) 24%, transparent);
  }
  /* Structural settings sections use surface changes and spacing for grouping.
     Borders stay available for fields, buttons, selected options, and alerts. */
  .settings-content :global(.settings-panel) {
    border: 0 !important;
    border-radius: 0 !important;
    background: transparent !important;
    box-shadow: none !important;
  }
  .settings-content :global(.billing-panel) {
    border: 1px solid color-mix(in srgb, var(--color-text-muted) 14%, transparent) !important;
    border-radius: 12px !important;
    background: var(--color-surface-2) !important;
    box-shadow: none !important;
  }
  .settings-content :global(button:focus-visible),
  .settings-content :global(input:focus-visible),
  .settings-content :global(textarea:focus-visible) {
    outline: 2px solid color-mix(in srgb, var(--color-accent) 68%, transparent);
    outline-offset: 2px;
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
