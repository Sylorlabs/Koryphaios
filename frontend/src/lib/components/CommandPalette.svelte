<script lang="ts">
  import { onMount } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import Search from 'lucide-svelte/icons/search';
  import Plus from 'lucide-svelte/icons/plus';
  import Settings from 'lucide-svelte/icons/settings';
  import Sidebar from 'lucide-svelte/icons/sidebar';
  import Layout from 'lucide-svelte/icons/layout';
  import SunMoon from 'lucide-svelte/icons/sun-moon';
  import Trash2 from 'lucide-svelte/icons/trash-2';
  import FileCode from 'lucide-svelte/icons/file-code';
  import FolderOpen from 'lucide-svelte/icons/folder-open';
  import Command from 'lucide-svelte/icons/command';
  import Activity from 'lucide-svelte/icons/activity';
  import Target from 'lucide-svelte/icons/target';
  import Pause from 'lucide-svelte/icons/pause';
  import Play from 'lucide-svelte/icons/play';
  import ArrowUp from 'lucide-svelte/icons/arrow-up';
  import Square from 'lucide-svelte/icons/square';
  import RotateCcw from 'lucide-svelte/icons/rotate-ccw';
  import SquareTerminal from 'lucide-svelte/icons/square-terminal';
  import GitPullRequest from 'lucide-svelte/icons/git-pull-request';
  import { formatChord, formatKey } from '$lib/utils/platform';
  import { notesStore } from '$lib/stores/notes.svelte';

  const frontendVersion = __KORYPHAIOS_FRONTEND_VERSION__ ?? '0.5.0';

  let { 
    open = $bindable(false), 
    onAction 
  }: { 
    open: boolean; 
    onAction: (action: string) => void 
  } = $props();

  let query = $state('');
  let selectedIndex = $state(0);
  let inputRef = $state<HTMLInputElement>();

  type Action = {
    id: string;
    label: string;
    description: string;
    icon: any;
    shortcut?: string;
    aliases?: string[];
    category: string;
  };

  const allActions: Action[] = [
    // Always available
    { id: 'new_project', label: 'New Project', description: 'Create a new project workspace', icon: Plus, shortcut: 'P', category: 'Project' },
    { id: 'new_session', label: 'New Session', description: 'Start a fresh conversation', icon: Plus, shortcut: 'N', category: 'Session' },
    { id: 'resume_chat', label: 'Resume Previous Chat', description: 'Switch back to the most recent earlier chat', icon: Activity, category: 'Session' },
    { id: 'open_project_file', label: 'Import Project', description: 'Load project from a local file', icon: FileCode, category: 'Project' },
    { id: 'open_project_folder', label: 'Open Project From Folder', description: 'Load project from a folder on your computer', icon: FolderOpen, category: 'Project' },
    { id: 'session_compact', label: 'Compact Session', description: 'Request an implementation-focused session summary', icon: FileCode, category: 'Session' },
    { id: 'open_time_travel', label: 'Rewind', aliases: ['Time Travel'], description: 'Inspect and restore recorded states from this session', icon: RotateCcw, category: 'Session' },
    { id: 'toggle_sidebar', label: 'Toggle Sidebar', description: 'Show or hide the session sidebar', icon: Sidebar, shortcut: 'B', category: 'View' },
    { id: 'toggle_zen_mode', label: 'Toggle Zen Mode', description: 'Focus on the conversation', icon: Layout, shortcut: 'Shift+Z', category: 'View' },
    { id: 'toggle_theme', label: 'Switch Theme', description: 'Open quick theme preset picker', icon: SunMoon, category: 'View' },
    { id: 'open_settings', label: 'Settings', description: 'Configure providers and preferences', icon: Settings, shortcut: ',', category: 'System' },
    { id: 'clear_feed', label: 'Clear Feed', description: 'Remove all messages from view', icon: Trash2, category: 'System' },
    { id: 'toggle_terminal', label: 'Toggle Terminal', description: 'Open or hide this chat’s workspace terminal tab', icon: SquareTerminal, shortcut: 'J', category: 'View' },
    { id: 'open_pull_request_panel', label: 'Toggle PR Status', aliases: ['Pull Request Status'], description: 'Open linked pull request checks and review feedback in Changes', icon: GitPullRequest, category: 'View' },
    { id: 'toggle_notes', label: 'Toggle Notes', description: 'Show or hide the project notes panel', icon: FileCode, shortcut: 'Shift+N', category: 'View' },
    { id: 'goal_create', label: 'Create Goal', description: 'Create a workspace, project, or chat goal', icon: Target, category: 'Goals' },
    { id: 'goal_open', label: 'Open Active Goal', description: 'Open the selected goal checklist and activity', icon: Target, category: 'Goals' },
    { id: 'goal_invoke', label: 'Ask Manager to Advance Goal', description: 'Dispatch the selected ready checklist item through the manager', icon: Play, category: 'Goals' },
    { id: 'goal_pause', label: 'Pause Active Goal', description: 'Pause the selected goal', icon: Pause, category: 'Goals' },
    { id: 'goal_resume', label: 'Resume Active Goal', description: 'Resume the selected paused goal', icon: Play, category: 'Goals' },
    { id: 'goal_stop', label: 'Stop Active Goal', description: 'Permanently stop the selected goal after confirmation', icon: Square, category: 'Goals' },
    { id: 'goal_prioritize', label: 'Prioritize Active Goal', description: 'Move the selected goal ahead of other eligible work', icon: ArrowUp, category: 'Goals' },
    { id: 'toggle_agents', label: 'Toggle Active Agents', description: 'Show or hide the agents panel', icon: Activity, category: 'View' },
  ];

  // Filter actions based on availability and search query.
  let filteredActions = $derived(
    allActions
      .filter(a => a.id !== 'toggle_notes' || notesStore.settings.enabled)
      .filter(a => 
        a.label.toLowerCase().includes(query.toLowerCase()) || 
        a.category.toLowerCase().includes(query.toLowerCase()) ||
        a.aliases?.some((alias) => alias.toLowerCase().includes(query.toLowerCase()))
      )
  );

  $effect(() => {
    if (open) {
      query = '';
      selectedIndex = 0;
      setTimeout(() => inputRef?.focus(), 10);
    }
  });

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      open = false;
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      selectedIndex = (selectedIndex + 1) % filteredActions.length;
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      selectedIndex = (selectedIndex - 1 + filteredActions.length) % filteredActions.length;
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const action = filteredActions[selectedIndex];
      if (action) {
        onAction(action.id);
        open = false;
      }
    }
  }

  function handleAction(id: string) {
    onAction(id);
    open = false;
  }
</script>

{#if open}
  <div 
    class="fixed inset-0 z-[100] flex items-start justify-center pt-[15vh] px-4 backdrop-blur-sm"
    data-scrollbar-overlay
    style="background: rgba(0,0,0,0.5);"
    transition:fade={{ duration: 150 }}
    onmousedown={() => open = false}
    role="presentation"
  >
    <div 
      class="w-full max-w-xl rounded-xl border shadow-2xl overflow-hidden flex flex-col"
      style="background: var(--color-surface-1); border-color: var(--color-border);"
      transition:fly={{ y: -20, duration: 200 }}
      onmousedown={e => e.stopPropagation()}
      role="presentation"
    >
      <div class="flex items-center gap-3 px-4 py-3 border-b" style="border-color: var(--color-border);">
        <Search size={18} style="color: var(--color-text-muted);" />
        <input
          bind:this={inputRef}
          bind:value={query}
          type="text"
          placeholder="Type a command or search..."
          class="flex-1 bg-transparent border-none outline-none text-sm"
          style="color: var(--color-text-primary);"
          onkeydown={handleKeydown}
        />
        <div class="flex items-center gap-1">
          <span class="text-[11px] px-1.5 py-0.5 rounded" style="background: var(--color-surface-3); color: var(--color-text-muted);">ESC to close</span>
        </div>
      </div>

      <div class="max-h-[60vh] overflow-y-auto p-2">
        {#if filteredActions.length === 0 && query}
          <div class="py-12 flex flex-col items-center justify-center text-center opacity-50">
            <Command size={32} class="mb-3" />
            <p class="text-sm">No results for "{query}"</p>
          </div>
        {:else}
          {@const categories = [...new Set(filteredActions.map(a => a.category))]}
          {#each categories as category}
            <div class="px-2 py-1.5 text-[10px] uppercase font-bold tracking-wider" style="color: var(--color-text-muted);">{category}</div>
            {#each filteredActions.filter(a => a.category === category) as action, i}
              {@const isSelected = filteredActions.indexOf(action) === selectedIndex}
              {@const Icon = action.icon}
              <button
                class="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-left transition-colors group"
                class:selected={isSelected}
                style="background: {isSelected ? 'var(--color-surface-3)' : 'transparent'};"
                onclick={() => handleAction(action.id)}
                onmouseenter={() => selectedIndex = filteredActions.indexOf(action)}
              >
                <div 
                  class="w-8 h-8 rounded-lg flex items-center justify-center shrink-0 transition-colors"
                  style="background: {isSelected ? 'var(--color-surface-4)' : 'var(--color-surface-2)'};"
                >
                  <Icon size={16} style="color: {isSelected ? 'var(--color-accent)' : 'var(--color-text-secondary)'};" />
                </div>
                <div class="flex-1 min-w-0">
                  <div class="text-sm font-medium" style="color: var(--color-text-primary);">{action.label}</div>
                  <div class="text-xs truncate" style="color: var(--color-text-muted);">{action.description}</div>
                </div>
                {#if action.shortcut}
                  <div class="flex items-center gap-0.5 shrink-0 opacity-40 group-hover:opacity-100 transition-opacity">
                    {#each ['Mod', ...action.shortcut.split('+')] as key}
                      <span class="text-[11px] px-1 py-0.5 rounded border" style="background: var(--color-surface-2); border-color: var(--color-border); color: var(--color-text-muted);">{formatKey(key)}</span>
                    {/each}
                  </div>
                {/if}
              </button>
            {/each}
          {/each}
        {/if}
      </div>

      <div class="px-4 py-2 border-t flex items-center justify-between" style="border-color: var(--color-border); background: var(--color-surface-0);">
        <div class="flex items-center gap-4">
          <div class="flex items-center gap-1.5">
            <kbd class="text-[11px] px-1.5 py-0.5 rounded bg-surface-3 border border-border" style="background: var(--color-surface-3); border-color: var(--color-border); color: var(--color-text-muted);">{formatChord('ArrowUp', 'ArrowDown')}</kbd>
            <span class="text-[11px]" style="color: var(--color-text-muted);">Navigate</span>
          </div>
          <div class="flex items-center gap-1.5">
            <kbd class="text-[11px] px-1.5 py-0.5 rounded bg-surface-3 border border-border" style="background: var(--color-surface-3); border-color: var(--color-border); color: var(--color-text-muted);">{formatKey('Enter')}</kbd>
            <span class="text-[11px]" style="color: var(--color-text-muted);">Select</span>
          </div>
        </div>
        <div class="text-[11px]" style="color: var(--color-text-muted);">
          Koryphaios <span class="opacity-50">v{frontendVersion}</span>
        </div>
      </div>
    </div>
  </div>
{/if}

<style>
  .selected {
    box-shadow: inset 0 0 0 1px var(--color-border-bright);
  }
</style>
