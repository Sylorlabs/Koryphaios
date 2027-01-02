<script lang="ts">
  import type { WorkspaceTabs } from './workspace-tabs.svelte';
  import WorkspaceBrowser from './WorkspaceBrowser.svelte';
  import WorkspaceSimulator from './WorkspaceSimulator.svelte';
  import WorkspaceSideChat, { type SideChatComposerSend } from './WorkspaceSideChat.svelte';
  import WorkspacePlan from './WorkspacePlan.svelte';
  import WorkspaceFile from './WorkspaceFile.svelte';
  import WorkspaceAppWindow from './WorkspaceAppWindow.svelte';
  import AdvancedGitView from '../git/AdvancedGitView.svelte';
  import TerminalPanel from '../terminal/TerminalPanel.svelte';
  import ChatSchedulesPanel from '../ChatSchedulesPanel.svelte';
  import ScopedErrorBoundary from '../ScopedErrorBoundary.svelte';
  import { notesStore } from '$lib/stores/notes.svelte';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';
  import { bottomPanelStore } from '$lib/stores/bottom-panel.svelte';
  import type { SettingsTab } from '$lib/utils/settings-catalog';

  let {
    tabs,
    sessionId,
    revision,
    busy,
    model,
    onsend,
    onComposerSend,
    onExecuteCommand,
    onOpenSettings,
    onOpenWorkflows,
    onAdvancedGit,
    slashCommands = [],
    fileMentions = [],
    onRefreshFileMentions,
    plan,
    ready,
    approve,
    hasProjectFolder,
    obscured,
    showNotes,
    visible,
  }: {
    tabs: WorkspaceTabs;
    sessionId: string;
    revision?: number;
    busy: boolean;
    model: string;
    onsend: (id: string, text: string, accepted: () => void) => Promise<boolean>;
    onComposerSend?: SideChatComposerSend;
    onExecuteCommand?: (command: string) => Promise<boolean> | boolean;
    onOpenSettings?: (section?: 'advanced' | SettingsTab, agentSection?: 'permissions') => void;
    onOpenWorkflows?: (draft: string, sessionId?: string) => void;
    onAdvancedGit?: (sessionId: string) => void;
    slashCommands?: Array<{ command: string; label: string; description: string }>;
    fileMentions?: string[];
    onRefreshFileMentions?: (query?: string) => Promise<string[] | void>;
    plan: string;
    ready: boolean;
    approve: () => Promise<void>;
    hasProjectFolder: boolean;
    obscured: boolean;
    showNotes: boolean;
    visible: boolean;
  } = $props();

  const sideSlashCommands = $derived(slashCommands.map((command) =>
    command.command === 'rewind' ? { ...command, label: 'Rewind (main chat only)', description: 'Open this chat from the sidebar to inspect its own recorded states.' } : command,
  ));

  // Archiving or deleting a side chat also retires its reader and composer.
  $effect(() => {
    for (const tab of tabs.tabs) {
      if (tab.chatId && !sessionStore.sessions.some((session) => session.id === tab.chatId)) {
        tabs.close(tab.id);
      }
    }
  });

  $effect(() => {
    const tab = tabs.tabs.find((item) => item.kind === 'notes');
    if (tab && notesStore.settings.enabled)
      tabs.rename(tab.id, notesStore.currentNote?.title || 'Notes');
    if (tab && !notesStore.settings.enabled) tabs.close(tab.id);
  });
</script>

{#each tabs.tabs as tab (tab.id)}
  {@const active = visible && tabs.selected?.id === tab.id}
  {@const rename = (title: string) => tabs.rename(tab.id, title)}
  <div class="workspace-view" data-view={tab.kind} data-kory-preview-session={tab.kind === 'chat' ? tab.chatId : sessionId} hidden={!active} inert={!active}>
    <ScopedErrorBoundary label={tab.title}>
      {#if tab.kind === 'browser'}
        <WorkspaceBrowser
          tabId={tab.id}
          {sessionId}
          active={active && !obscured}
          ontitle={rename}
        />
      {:else if tab.kind === 'file' && tab.file}
        <WorkspaceFile file={tab.file} {active} />
      {:else if tab.kind === 'window'}
        <WorkspaceAppWindow
          {active}
          ontitle={rename}
          onsharing={(sharing) => tabs.setSharing(tab.id, sharing)}
        />
      {:else if tab.kind === 'ios' || tab.kind === 'android'}
        <WorkspaceSimulator platform={tab.kind} active={active && !obscured} ontitle={rename} />
      {:else if tab.kind === 'chat' && tab.chatId}
        {@const chatId = tab.chatId}
        <WorkspaceSideChat
          sessionId={chatId}
          {model}
          {active}
          ontitle={rename}
          onsend={(text, accepted) => onsend(chatId, text, accepted)}
          {onComposerSend}
          onExecuteCommand={(command) => {
            // TimeTravelPanel and wsStore.rewind currently target the selected main
            // chat. Never forward a side-chat rewind command to that mutation flow.
            if (/^\/(?:rewind|time-travel|timetravel)(?:\s|$)/i.test(command.trim())) {
              toastStore.info('Rewind is available when this chat is opened from the sidebar. Save this side chat first if needed.');
              return true;
            }
            const workflow = /^\/workflows?(?:\s+(.*))?$/is.exec(command.trim());
            if (workflow) { onOpenWorkflows?.(workflow[1] ?? '', chatId); return true; }
            return onExecuteCommand?.(command) ?? false;
          }}
          {onOpenSettings}
          onOpenWorkflows={(draft) => onOpenWorkflows?.(draft, chatId)}
          {onAdvancedGit}
          slashCommands={sideSlashCommands}
          {fileMentions}
          {onRefreshFileMentions}
        />
      {:else if tab.kind === 'terminal'}
        {#if active && !(bottomPanelStore.open && bottomPanelStore.view === 'terminal')}
          <TerminalPanel {sessionId} {hasProjectFolder} />
        {/if}
      {:else if tab.kind === 'changes'}
        <AdvancedGitView {sessionId} {busy} {revision} {active} section={tab.changesSection ?? 'files'} onSection={(section) => tabs.setChangesSection(tab.id, section)} />
      {:else if tab.kind === 'schedules'}
        {#if active}<ChatSchedulesPanel {sessionId} chatTitle={sessionStore.getSession(sessionId)?.title ?? 'Chat'} />{/if}
      {:else if tab.kind === 'plan'}
        <WorkspacePlan {sessionId} text={plan} {busy} {ready} {approve} />
      {:else if tab.kind === 'notes' && !showNotes}
        {#await import('../NotesPanel.svelte')}
          <p role="status">Loading notes…</p>
        {:then module}
          <module.default embedded {active} />
        {:catch error}
          <p role="alert">{error instanceof Error ? error.message : 'Could not open Notes'}</p>
        {/await}
      {/if}
    </ScopedErrorBoundary>
  </div>
{/each}

<style>
  .workspace-view {
    flex: 1;
    min-height: 0;
    min-width: 0;
    height: 100%;
  }
  .workspace-view:not([hidden]) {
    display: flex;
    flex-direction: column;
  }
  p {
    font-size: 13px;
    color: var(--color-text-secondary);
    margin: auto;
  }
</style>
