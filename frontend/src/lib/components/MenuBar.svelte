<script lang="ts">
  import Settings from 'lucide-svelte/icons/settings';
  import Activity from 'lucide-svelte/icons/activity';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import Download from 'lucide-svelte/icons/download';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import Search from 'lucide-svelte/icons/search';
  import Minus from 'lucide-svelte/icons/minus';
  import Square from 'lucide-svelte/icons/square';
  import X from 'lucide-svelte/icons/x';
  import StickyNote from 'lucide-svelte/icons/sticky-note';
  import Flag from 'lucide-svelte/icons/flag';
  import Monitor from 'lucide-svelte/icons/monitor';
  import CheckForUpdatesButton from './CheckForUpdatesButton.svelte';
  import { formatShortcut, isMac } from '$lib/utils/platform';
  import { formatRecentDate, promptTemplates } from '$lib/utils/projectManager';
  import type { RecentProject } from '$lib/utils/projectManager';
  import { onMount } from 'svelte';
  import { browser } from '$app/environment';
  import { invoke } from '@tauri-apps/api/core';
  import { projectStore, projectDisplayName } from '$lib/stores/project.svelte';
  import { updater } from '$lib/stores/updater.svelte';
  import FeedbackDialog from './FeedbackDialog.svelte';
  import { isDemoMode } from '$lib/demo.svelte';
  import { isPublicPreview, PUBLIC_PREVIEW_NOTICE } from '$lib/demo-flags';
  import { toastStore } from '$lib/stores/toast.svelte';

  interface Props {
    showSidebar: boolean;
    showAgents: boolean;
    showNotes?: boolean;
    notesEnabled?: boolean;
    zenMode: boolean;
    projectName: string | null | undefined;
    linkedDeviceName?: string;
    activeAgents: Array<{ identity: { id: string } }>;
    recentProjects: RecentProject[];
    onAction: (action: string) => void;
  }

  let {
    showSidebar,
    showAgents,
    showNotes = false,
    notesEnabled = true,
    zenMode,
    projectName,
    linkedDeviceName,
    activeAgents,
    recentProjects,
    onAction,
  }: Props = $props();

  let openMenu = $state<'file' | 'edit' | 'view' | null>(null);
  let isWindowExpanded = $state(false);
  let usesNativeFullscreen = $state(false);
  let inTauri = $state(false);
  let feedbackOpen = $state(false);
  let expansionRequest = 0;

  async function refreshExpansion() {
    if (!browser || !inTauri) return;
    const request = ++expansionRequest;
    try {
      const expanded = await invoke<boolean>('is_window_expanded');
      if (request === expansionRequest) isWindowExpanded = expanded;
    } catch (err) {
      console.warn('Window expansion state check failed:', err);
    }
  }

  async function minimizeWindow() {
    if (!browser || !inTauri) return;
    try {
      await invoke('minimize_window_cmd');
    } catch (e) {
      console.error('Failed to minimize window:', e);
    }
  }

  async function toggleWindowSizeMode() {
    if (!browser || !inTauri) return;
    const request = ++expansionRequest;
    try {
      let expanded: boolean;
      if (usesNativeFullscreen) {
        // This is real AppKit fullscreen: it gets its own Space and hides the
        // Dock. The native window is configured as full-size-content before
        // AppKit performs the transition, so no titlebar strip is reserved.
        expanded = await invoke<boolean>('toggle_native_fullscreen');
      } else {
        expanded = await invoke<boolean>('toggle_maximize');
      }
      if (request === expansionRequest) isWindowExpanded = expanded;
    } catch (e) {
      console.error('Failed to toggle window size mode:', e);
    }
  }

  async function closeWindow() {
    if (!browser || !inTauri) return;
    try {
      await invoke('close_window_cmd');
    } catch (e) {
      console.error('Failed to close window:', e);
    }
  }

  onMount(() => {
    // Tauri v2 detection
    inTauri =
      typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window);
    usesNativeFullscreen = isMac();
    void refreshExpansion();

    function handleWindowClick(e: MouseEvent) {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-top-menu]')) return;
      openMenu = null;
    }

    function handleEscape(e: KeyboardEvent) {
      if (e.key === 'Escape' && openMenu) {
        openMenu = null;
      }
    }

    window.addEventListener('click', handleWindowClick);
    window.addEventListener('keydown', handleEscape);
    return () => {
      ++expansionRequest;
      window.removeEventListener('click', handleWindowClick);
      window.removeEventListener('keydown', handleEscape);
    };
  });

  async function startDragging(e: MouseEvent) {
    if (!inTauri || e.button !== 0) return;

    // Check if we clicked an interactive element (buttons, etc)
    const interactive = (e.target as HTMLElement | null)?.closest(
      'button, a, input, [role="button"]',
    );
    if (interactive) return;

    const target = (e.target as HTMLElement | null)?.closest('[data-tauri-drag-region]');
    if (target && target.getAttribute('data-tauri-drag-region') !== 'false') {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        await getCurrentWindow().startDragging();
      } catch (err) {
        console.error('Failed to start dragging:', err);
      }
    }
  }

  function toggleMenu(menu: 'file' | 'edit' | 'view') {
    if (isPublicPreview && menu === 'file') {
      openMenu = null;
      toastStore.info(PUBLIC_PREVIEW_NOTICE);
      return;
    }
    openMenu = openMenu === menu ? null : menu;
  }

  function action(name: string) {
    openMenu = null;
    onAction(name);
  }

  function sendFeedback() {
    if (isDemoMode) {
      toastStore.warning('Feedback delivery is available in the real Koryphaios app.');
      return;
    }
    feedbackOpen = true;
  }
</script>

<svelte:window onresize={refreshExpansion} onfocus={refreshExpansion} />

{#if !zenMode}
  <header
    class="titlebar relative flex min-w-0 items-center justify-between gap-3 px-3 border-b shrink-0 select-none"
    style="border-color: var(--color-border); background: var(--color-surface-1);"
    data-tauri-drag-region
    onmousedown={startDragging}
    role="presentation"
  >
    <!-- Left: App menus -->
    <div class="titlebar-menus flex items-center gap-2 min-w-0 shrink-0">
      <div class="flex items-center gap-1" data-top-menu>
        <div class="relative" data-top-menu>
          <button
            type="button"
            class="px-2.5 py-1.5 text-sm rounded-lg transition-colors hover:bg-[var(--color-surface-3)]"
            style="color: var(--color-text-secondary);"
            onclick={() => toggleMenu('file')}
            data-tauri-drag-region="false"
          >
            File
          </button>
          {#if openMenu === 'file'}
            <div
              class="absolute left-0 top-10 z-30 min-w-[260px] border p-1.5 shadow-2xl"
              data-scrollbar-overlay
              style="background: var(--color-surface-2); border-color: var(--color-border); border-radius: 0.5rem;"
            >
              <button
                type="button"
                class="w-full text-left px-2.5 py-1.5 text-xs hover:bg-[var(--color-surface-3)]"
                style="color: var(--color-text-primary);"
                onclick={() => action('new_project')}>New Project</button
              >
              <button
                type="button"
                class="w-full text-left px-2.5 py-1.5 text-xs hover:bg-[var(--color-surface-3)]"
                style="color: var(--color-text-primary);"
                onclick={() => action('open_project_folder')}>Open Project...</button
              >
              <button
                type="button"
                class="w-full text-left px-2.5 py-1.5 text-xs hover:bg-[var(--color-surface-3)]"
                style="color: var(--color-text-primary);"
                onclick={() => action('open_workspace')}>Open Workspace...</button
              >
              <div class="h-px my-1" style="background: var(--color-border);"></div>
              <div
                class="px-2.5 py-1.5 text-[10px] uppercase tracking-wider"
                style="color: var(--color-text-muted);"
              >
                Recent projects
              </div>
              {#if recentProjects.length > 0}
                {#each recentProjects.slice(0, 6) as project (project.id)}
                  <button
                    type="button"
                    class="w-full flex items-center justify-between gap-2 text-left px-2.5 py-1.5 text-xs hover:bg-[var(--color-surface-3)]"
                    style="color: var(--color-text-primary);"
                    onclick={() => action(`open_recent:${project.id}`)}
                    title={project.path || project.fileName || project.title}
                  >
                    <span class="truncate">{project.title}</span>
                    <span
                      class="shrink-0 text-[11px] truncate max-w-[120px]"
                      style="color: var(--color-text-muted);"
                      >{project.path ||
                        project.fileName ||
                        formatRecentDate(project.updatedAt)}</span
                    >
                  </button>
                {/each}
              {:else}
                <div class="px-2.5 py-1.5 text-xs" style="color: var(--color-text-muted);">
                  No recent projects yet
                </div>
              {/if}
              <div class="h-px my-1" style="background: var(--color-border);"></div>
              <button
                type="button"
                class="w-full text-left px-2.5 py-1.5 text-xs hover:bg-[var(--color-surface-3)]"
                style="color: var(--color-text-primary);"
                onclick={() => action('new_session')}>New Session</button
              >
            </div>
          {/if}
        </div>

        <div class="relative" data-top-menu>
          <button
            type="button"
            class="px-2.5 py-1.5 text-sm rounded-lg transition-colors hover:bg-[var(--color-surface-3)]"
            style="color: var(--color-text-secondary);"
            onclick={() => toggleMenu('edit')}
            data-tauri-drag-region="false"
          >
            Edit
          </button>
          {#if openMenu === 'edit'}
            <div
              class="absolute left-0 top-10 z-30 min-w-[220px] border p-1.5 shadow-2xl"
              data-scrollbar-overlay
              style="background: var(--color-surface-2); border-color: var(--color-border); border-radius: 0.5rem;"
            >
              <button
                type="button"
                class="w-full text-left px-2.5 py-1.5 text-xs hover:bg-[var(--color-surface-3)]"
                style="color: var(--color-text-primary);"
                onclick={() => action('focus_input')}>Focus Prompt Input</button
              >
              {#if !isPublicPreview}
                <button
                  type="button"
                  class="w-full text-left px-2.5 py-1.5 text-xs hover:bg-[var(--color-surface-3)]"
                  style="color: var(--color-text-primary);"
                  onclick={() => action('clear_feed')}>Clear Current Feed</button
                >
                <div class="h-px my-1" style="background: var(--color-border);"></div>
                {#each promptTemplates as template (template.id)}
                  <button
                    type="button"
                    class="w-full text-left px-2.5 py-1.5 text-xs hover:bg-[var(--color-surface-3)]"
                    style="color: var(--color-text-primary);"
                    onclick={() => action(`template_${template.id}`)}
                  >
                    {template.label}
                  </button>
                {/each}
              {/if}
            </div>
          {/if}
        </div>

        <div class="relative" data-top-menu>
          <button
            type="button"
            class="px-2.5 py-1.5 text-sm rounded-lg transition-colors hover:bg-[var(--color-surface-3)]"
            style="color: var(--color-text-secondary);"
            onclick={() => toggleMenu('view')}
            data-tauri-drag-region="false"
          >
            View
          </button>
          {#if openMenu === 'view'}
            <div
              class="absolute left-0 top-10 z-30 min-w-[220px] border p-1.5 shadow-2xl"
              data-scrollbar-overlay
              style="background: var(--color-surface-2); border-color: var(--color-border); border-radius: 0.5rem;"
            >
              <button
                type="button"
                class="w-full text-left px-2.5 py-1.5 text-xs hover:bg-[var(--color-surface-3)]"
                style="color: var(--color-text-primary);"
                onclick={() => action('toggle_sidebar')}
                >{showSidebar ? 'Hide' : 'Show'} Sidebar</button
              >
              {#if !isPublicPreview}
                <button
                  type="button"
                  class="w-full text-left px-2.5 py-1.5 text-xs hover:bg-[var(--color-surface-3)]"
                  style="color: var(--color-text-primary);"
                  onclick={() => action('toggle_zen_mode')}
                  >{zenMode ? 'Disable' : 'Enable'} Zen Mode</button
                >
                <button
                  type="button"
                  class="w-full text-left px-2.5 py-1.5 text-xs hover:bg-[var(--color-surface-3)]"
                  style="color: var(--color-text-primary);"
                  onclick={() => action('toggle_agents')}
                  >{showAgents ? 'Hide' : 'Show'} Active Agents</button
                >
                <button
                  type="button"
                  class="w-full text-left px-2.5 py-1.5 text-xs hover:bg-[var(--color-surface-3)]"
                  style="color: var(--color-text-primary);"
                  onclick={() => action('toggle_theme')}>Switch Theme...</button
                >
                <button
                  type="button"
                  class="w-full text-left px-2.5 py-1.5 text-xs hover:bg-[var(--color-surface-3)]"
                  style="color: var(--color-text-primary);"
                  onclick={() => action('open_settings')}>Open Settings</button
                >
                {#if inTauri}
                  <div class="h-px my-1" style="background: var(--color-border);"></div>
                  <CheckForUpdatesButton variant="menu-item" />
                {/if}
              {/if}
            </div>
          {/if}
        </div>
      </div>
    </div>

    <div
      class="titlebar-center hidden min-w-0 flex-1 items-center justify-center h-full"
      data-tauri-drag-region
    >
      <!-- Fixed to the viewport center so the project name stays in the top
           middle regardless of sidebar/panel state. -->
      {#if linkedDeviceName}
        <div
          class="titlebar-project flex items-center gap-2 truncate px-3 text-xs font-medium pointer-events-none"
          style="color: var(--color-text-secondary);"
          title={linkedDeviceName}
        >
          <Monitor size={14} />{projectName}
        </div>
      {:else if projectStore.currentPath}
        <div
          class="titlebar-project truncate px-3 text-xs font-medium pointer-events-none"
          style="color: var(--color-text-secondary);"
          title={projectStore.currentPath}
        >
          {projectStore.displayName}
        </div>
      {:else if projectStore.workspaceRoot}
        <div
          class="titlebar-project truncate px-3 text-xs font-medium pointer-events-none"
          style="color: var(--color-text-secondary);"
          title={projectStore.workspaceRoot}
        >
          {projectDisplayName(projectStore.workspaceRoot)} (workspace)
        </div>
      {:else}
        <span
          class="titlebar-project text-xs pointer-events-none"
          style="color: var(--color-text-muted);">No project selected</span
        >
      {/if}
    </div>

    <!-- Right: Controls -->
    <div class="titlebar-controls flex items-center gap-1 xl:gap-1.5 min-w-0 shrink-0">
      {#if updater.updateAvailable || updater.releaseActivity}
        <button
          type="button"
          class="flex items-center gap-1.5 px-3 py-2 transition-colors bg-[var(--color-accent)]/12 hover:bg-[var(--color-accent)]/20"
          style="color: var(--color-accent); border-radius: var(--radius-lg);"
          onclick={() =>
            updater.updateAvailable ? updater.openDialog() : updater.openReleaseRun()}
          data-tauri-drag-region="false"
          title={updater.updateAvailable
            ? `Update available · v${updater.updateInfo?.version ?? ''}`
            : updater.releaseActivity?.phase === 'building'
              ? `GitHub Actions is building ${updater.getReleaseActivityLabel()}`
              : 'A release is being prepared'}
          aria-label={updater.updateAvailable
            ? `Update available: version ${updater.updateInfo?.version ?? 'unknown'}`
            : updater.getReleaseActivityLabel()}
        >
          {#if updater.updateAvailable}
            <Download size={14} />
          {:else}
            <RefreshCw size={14} class="animate-spin" />
          {/if}
          <span class="titlebar-wide-label text-xs font-semibold">
            {#if updater.updateAvailable}
              Update{updater.updateInfo?.version ? ` v${updater.updateInfo.version}` : ''}
            {:else}
              {updater.getReleaseActivityLabel()}
            {/if}
          </span>
        </button>
      {/if}
      {#if notesEnabled}
        <button
          type="button"
          class="group flex items-center gap-1.5 rounded-lg px-2 xl:px-3 py-2 text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-surface-2)]"
          data-tauri-drag-region="false"
          aria-label="Open feedback"
          title="Feedback"
          onclick={sendFeedback}
        >
          <Flag size={14} class="transition-colors group-hover:text-[var(--color-error)]" />
          <span class="titlebar-wide-label text-xs font-medium">Feedback</span>
        </button>
        <button
          type="button"
          class="flex items-center gap-1.5 px-2 xl:px-3 py-2 rounded-lg transition-colors hover:bg-[var(--color-surface-2)]"
          style="color: {showNotes ? 'var(--color-accent)' : 'var(--color-text-secondary)'};"
          aria-pressed={showNotes}
          aria-label="Notes"
          onclick={() => action('toggle_notes')}
          data-tauri-drag-region="false"
          title="Notes ({formatShortcut('Mod+Shift+N')})"
        >
          <StickyNote size={14} />
          <span class="titlebar-wide-label text-xs font-medium">Notes</span>
        </button>
      {/if}
      <button
        type="button"
        class="flex items-center gap-2 px-2 xl:px-3 py-2 rounded-lg transition-colors hover:bg-[var(--color-surface-2)]"
        style="color: var(--color-text-secondary);"
        onclick={() => {
          if (isPublicPreview) {
            toastStore.info(PUBLIC_PREVIEW_NOTICE);
            return;
          }
          action('toggle_palette');
        }}
        data-tauri-drag-region="false"
        aria-label="Command Palette"
        title="Command Palette ({formatShortcut('Mod+K')})"
      >
        <Search size={14} />
        <span class="titlebar-wide-label text-xs font-medium">Commands</span>
        <kbd class="titlebar-shortcut">{formatShortcut('Mod+K')}</kbd>
      </button>

      {#if activeAgents.length > 0}
        <button
          type="button"
          class="flex items-center gap-1.5 px-2 xl:px-3 py-2 rounded-lg transition-colors hover:bg-[var(--color-surface-2)]"
          style="background: transparent;"
          onclick={() => action('toggle_agents')}
          data-tauri-drag-region="false"
        >
          <Activity size={12} class="text-[var(--color-success)]" />
          <span
            class="text-xs font-medium leading-none whitespace-nowrap"
            style="color: var(--color-text-secondary);"
            >{activeAgents.length}<span class="titlebar-wide-label"
              >{' '}agent{activeAgents.length !== 1 ? 's' : ''}</span
            ></span
          >
          <ChevronDown
            size={12}
            class="transition-transform {showAgents ? 'rotate-180' : ''}"
            style="color: var(--color-text-muted);"
          />
        </button>
      {/if}
      <button
        type="button"
        class="p-2 xl:p-2.5 rounded-lg transition-colors hover:bg-[var(--color-surface-2)] flex items-center justify-center"
        style="color: var(--color-text-secondary);"
        onclick={() => {
          if (isPublicPreview) {
            toastStore.info(PUBLIC_PREVIEW_NOTICE);
            return;
          }
          action('open_settings');
        }}
        title="Settings ({formatShortcut('Mod+,')})"
        aria-label="Open settings"
        data-tauri-drag-region="false"
      >
        <Settings size={18} />
      </button>

      {#if inTauri}
        <!-- Window controls separator -->
        <div class="w-px h-5 mx-1 shrink-0" style="background: var(--color-border);"></div>
        <!-- Minimize -->
        <button
          type="button"
          class="flex items-center justify-center w-8 h-8 rounded-lg transition-colors hover:bg-[var(--color-surface-3)]"
          style="color: var(--color-text-muted);"
          onclick={minimizeWindow}
          data-tauri-drag-region="false"
          title="Minimize"
          aria-label="Minimize window"
        >
          <Minus size={14} />
        </button>
        <!-- Native fullscreen on macOS; work-area zoom elsewhere -->
        <button
          type="button"
          class="flex items-center justify-center w-8 h-8 rounded-lg transition-colors hover:bg-[var(--color-surface-3)]"
          style="color: var(--color-text-muted);"
          onclick={toggleWindowSizeMode}
          data-tauri-drag-region="false"
          title={usesNativeFullscreen
            ? isWindowExpanded
              ? 'Exit Full Screen'
              : 'Enter Full Screen'
            : isWindowExpanded
              ? 'Restore'
              : 'Maximize'}
          aria-label={usesNativeFullscreen
            ? isWindowExpanded
              ? 'Exit full screen'
              : 'Enter full screen'
            : isWindowExpanded
              ? 'Restore window'
              : 'Maximize window'}
        >
          <Square size={13} />
        </button>
        <!-- Close -->
        <button
          type="button"
          class="flex items-center justify-center w-8 h-8 rounded-lg transition-colors hover:bg-red-500/80 hover:text-white"
          style="color: var(--color-text-muted);"
          onclick={closeWindow}
          data-tauri-drag-region="false"
          title="Close"
          aria-label="Close window"
        >
          <X size={14} />
        </button>
      {/if}
    </div>
  </header>
{:else}
  <!-- Drag region for Zen Mode -->
  <div
    class="absolute top-0 left-0 right-0 h-4 z-10"
    data-tauri-drag-region
    onpointerdown={startDragging}
    role="presentation"
    style="-webkit-app-region: drag;"
  ></div>

  <button
    type="button"
    class="absolute top-1.5 right-4 z-20 px-3.5 py-1.5 text-xs border rounded-lg transition-all duration-200 hover:bg-[var(--color-surface-3)] hover:border-[var(--color-border-bright)] hover:scale-105 active:scale-95 shadow-lg"
    style="background: var(--color-surface-2); border-color: var(--color-border); color: var(--color-text-secondary); -webkit-app-region: no-drag;"
    onclick={() => action('toggle_zen_mode')}
  >
    Exit Zen
  </button>
{/if}

<FeedbackDialog open={feedbackOpen} onClose={() => (feedbackOpen = false)} />

<style>
  /* Enable window dragging */
  .titlebar {
    height: var(--header-height);
    container: titlebar / inline-size;
  }

  .titlebar-center {
    display: flex;
  }

  .titlebar-project {
    min-width: 0;
  }

  .titlebar-project {
    position: absolute;
    top: 50%;
    left: 50%;
    width: min(360px, calc(100% - 560px));
    transform: translate(-50%, -50%);
    text-align: center;
  }

  .titlebar-shortcut {
    display: inline-flex;
    align-items: center;
    color: var(--color-text-muted);
    font-family: inherit;
    font-size: var(--text-xs);
    font-weight: 500;
    line-height: 1;
  }

  @container titlebar (max-width: 840px) {
    .titlebar-wide-label,
    .titlebar-shortcut,
    .titlebar-project {
      display: none;
    }

    .titlebar-center {
      display: none;
    }

    .titlebar {
      gap: 0.25rem;
      padding-inline: 0.5rem;
    }

    .titlebar-menus {
      gap: 0.25rem;
    }

    .titlebar-menus > [data-top-menu] > div > button {
      padding-inline: 0.5rem;
    }

    .titlebar-controls {
      gap: 0.125rem;
    }

    .titlebar-controls > button {
      padding-inline: 0.5rem;
    }
  }

  @container titlebar (max-width: 560px) {
    .titlebar-menus > [data-top-menu] > div > button {
      padding-inline: 0.375rem;
      font-size: 0.75rem;
    }

    .titlebar-controls > button {
      padding-inline: 0.375rem;
    }
  }

  /* Ensure buttons and interactive elements are clickable */
  .titlebar button,
  .titlebar [data-top-menu] {
    cursor: pointer;
  }
</style>
