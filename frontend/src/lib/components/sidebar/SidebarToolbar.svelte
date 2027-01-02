<script lang="ts">
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { deviceStore } from '$lib/stores/devices.svelte';
  import { workspaceTarget } from '$lib/stores/sidebar-identity.svelte';
  import SidebarIdentityIcon from '../SidebarIdentityIcon.svelte';
  import { projectStore } from '$lib/stores/project.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';
  import { isGuidedDemo, isPublicPreview, PUBLIC_PREVIEW_NOTICE } from '$lib/demo-flags';
  import Search from 'lucide-svelte/icons/search';
  import X from 'lucide-svelte/icons/x';
  import Plus from 'lucide-svelte/icons/plus';
  import MessageSquare from 'lucide-svelte/icons/message-square';
  import FolderOpen from 'lucide-svelte/icons/folder-open';
  import type { RecentProject } from './types';

  interface Props {
    recentProjects?: RecentProject[];
    onAction?: (action: string) => void | Promise<void>;
  }

  let { recentProjects = [], onAction }: Props = $props();

  let launcherOpen = $state(false);

  function runLauncherAction(action: string) {
    launcherOpen = false;
    if (onAction) void onAction(action);
  }

  function handleLauncherToggle() {
    if (isGuidedDemo) {
      toastStore.info(
        'Sample sessions are read-only in the demo. Run the app to create a workspace.',
      );
      return;
    }
    if (isPublicPreview) {
      toastStore.info(PUBLIC_PREVIEW_NOTICE);
      return;
    }
    deviceStore.openCreator();
  }
</script>

<!-- The launcher is a role="menu" with no other dismiss affordance than the
     toggle button, so it has to answer Escape. Deliberately not a document
     click handler: the sidebar is mounted twice (mobile overlay + desktop
     nav), and a shared window-level click would let one instance's handler
     immediately close the menu another instance had just opened. -->
<svelte:window
  onkeydown={(event) => {
    if (launcherOpen && event.key === 'Escape') launcherOpen = false;
  }}
/>

  <!-- relative on the toolbar (not on the "+" button) so the launcher menu is
       measured against the sidebar, not a 32px button pinned 12px from its
       right edge. -->
  <div
    class="sidebar-toolbar relative flex items-center gap-2 border-b px-3"
    style="height: var(--header-height); border-color: var(--color-border); background: var(--color-surface-1);"
  >
    <div class="relative min-w-0 flex-1">
      <Search
        size={13}
        class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2"
        style="color: var(--color-text-muted);"
      />
      <input
        type="text"
        placeholder="Find a chat or folder"
        aria-label="Search chats and folders"
        class="sidebar-search h-8 w-full rounded-lg border-0 bg-[var(--color-surface-2)] pl-8 pr-7 text-xs outline-none transition-colors"
        style="color: var(--color-text-primary);"
        bind:value={sessionStore.searchQuery}
        onkeydown={(event) => {
          if (event.key === 'Escape' && sessionStore.searchQuery) {
            event.preventDefault();
            event.stopPropagation();
            sessionStore.searchQuery = '';
          }
        }}
      />
      {#if sessionStore.searchQuery}
        <button
          type="button"
          class="sidebar-search-clear absolute right-1 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md"
          aria-label="Clear search"
          title="Clear search"
          onclick={() => (sessionStore.searchQuery = '')}
        >
          <X size={12} />
        </button>
      {/if}
    </div>
    <div class="relative shrink-0">
      <button
        type="button"
        class="flex h-8 w-8 items-center justify-center rounded-lg border-0 transition-colors hover:bg-[var(--color-surface-3)]"
        style="color: var(--color-accent);"
        disabled={isGuidedDemo}
        onclick={handleLauncherToggle}
        title={isGuidedDemo ? 'Sample sessions are read-only in the guided demo' : 'Create or open'}
        aria-label="Create or open"
        aria-haspopup="dialog"
      >
        <Plus size={16} />
      </button>
    </div>
    {#if launcherOpen}
      <div
        class="launcher-menu absolute z-[90] overflow-y-auto rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-1)] p-1.5 shadow-2xl"
        role="menu"
        aria-label="Create or open"
      >
        <button
          type="button"
          class="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs font-semibold text-[var(--color-text-primary)] hover:bg-[var(--color-surface-3)]"
          disabled={isGuidedDemo}
          onclick={() => {
            launcherOpen = false;
            deviceStore.openCreator();
          }}
          role="menuitem"
        >
          <MessageSquare size={14} /> New Chat
        </button>

        {#if projectStore.workspaceRoot || recentProjects.length > 0}
          <div class="my-1 border-t border-[var(--color-border)]"></div>
          <div
            class="px-3 pb-1 pt-1.5 sidebar-section-label text-[var(--color-text-muted)]"
          >
            Recent
          </div>
          {#if projectStore.workspaceRoot}
            <button
              type="button"
              class="flex w-full min-w-0 items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-3)]"
              onclick={() =>
                runLauncherAction(
                  `select_project:${encodeURIComponent(projectStore.workspaceRoot ?? '')}`,
                )}
              role="menuitem"
              title={projectStore.workspaceRoot}
            >
              <SidebarIdentityIcon target={workspaceTarget(projectStore.workspaceRoot)} size={15} />
              <span class="truncate">{workspaceTarget(projectStore.workspaceRoot).identity.name}</span>
              <span class="ml-auto shrink-0 text-[11px] text-[var(--color-text-muted)]"
                >workspace</span
              >
            </button>
          {/if}
          {#each recentProjects.slice(0, 5) as project (project.id)}
            <button
              type="button"
              class="flex w-full min-w-0 items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-3)]"
              onclick={() => runLauncherAction(`open_recent:${project.id}`)}
              role="menuitem"
              title={project.path || project.fileName || project.title}
            >
              <FolderOpen size={13} class="shrink-0" />
              <span class="truncate">{project.title}</span>
            </button>
          {/each}
        {/if}

        <div class="my-1 border-t border-[var(--color-border)]"></div>
        <!-- One column, not two: the menu is only as wide as the sidebar
             (220-272px), so a two-column grid squeezes "Open Workspace" past
             its own left edge. -->
        <div class="flex flex-col gap-0.5">
          <button
            type="button"
            class="rounded-lg px-3 py-2 text-left text-[11px] text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-3)]"
            onclick={() => runLauncherAction('open_project_folder')}
            role="menuitem">Open Project</button
          >
          <button
            type="button"
            class="rounded-lg px-3 py-2 text-left text-[11px] text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-3)]"
            onclick={() => runLauncherAction('new_project')}
            role="menuitem">New Project</button
          >
          <button
            type="button"
            class="rounded-lg px-3 py-2 text-left text-[11px] text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-3)]"
            onclick={() => runLauncherAction('open_workspace')}
            role="menuitem">Open Workspace</button
          >
          <button
            type="button"
            class="rounded-lg px-3 py-2 text-left text-[11px] text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-3)]"
            onclick={() => runLauncherAction('new_workspace')}
            role="menuitem">New Workspace</button
          >
        </div>
      </div>
    {/if}
  </div>

<style>
  .sidebar-toolbar {
    box-shadow: 0 1px 0 color-mix(in srgb, var(--color-accent) 4%, transparent);
  }

  .sidebar-search {
    box-shadow: inset 0 0 0 1px transparent;
  }

  .sidebar-search:hover {
    box-shadow: inset 0 0 0 1px var(--color-border);
  }

  .sidebar-search:focus {
    background: var(--color-surface-2);
    box-shadow:
      inset 0 0 0 1px var(--color-border-bright),
      0 0 0 3px color-mix(in srgb, var(--color-accent) 12%, transparent);
  }

  /* Sized to the sidebar, not to the "+" button. The button is 32px wide and
     sits 12px from the sidebar's right edge, while the sidebar itself is only
     --sidebar-min-width (220px) to --sidebar-width (272px) wide, so a fixed
     288px panel right-aligned to the button put its left column 28-80px off
     the left of the window, where the <nav>'s overflow:hidden clipped it and
     "Open Project" rendered as "pen Project". Sizing to the containing block
     makes overflow geometrically impossible at any sidebar width. */
  .launcher-menu {
    top: calc(100% + 6px);
    right: 8px;
    width: calc(100% - 16px);
    max-height: min(70vh, 520px);
  }

  .sidebar-search::placeholder {
    color: var(--color-text-muted);
  }

  .sidebar-search-clear {
    color: var(--color-text-muted);
  }

  .sidebar-search-clear:hover {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
</style>
