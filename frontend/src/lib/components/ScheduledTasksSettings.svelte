<script lang="ts">
  import { scheduleStore } from '$lib/stores/schedules.svelte';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { projectStore, projectDisplayName } from '$lib/stores/project.svelte';
  import { sameProjectPath } from '$lib/utils/project-path';
  import SettingsSwitch from './SettingsSwitch.svelte';
  import ScheduleList from './ScheduleList.svelte';

  let includeInactive = $state(true);

  $effect(() => {
    void scheduleStore.loadAll({ includeInactive });
  });

  const projectPath = $derived(projectStore.currentPath ?? null);
  const list = $derived(scheduleStore.all);

  // Schedules carry their owning chat, not a project, so the project is the
  // owning chat's folder. Without an open project every schedule is listed.
  const rows = $derived(
    list.rows.filter((row) => {
      if (!projectPath) return true;
      return sameProjectPath(sessionStore.getSession(row.sessionId)?.workingDirectory, projectPath);
    }),
  );

  function chatTitle(sessionId: string): string | undefined {
    return sessionStore.getSession(sessionId)?.title;
  }

  function openChat(sessionId: string) {
    sessionStore.openSession(sessionId);
  }
</script>

<section class="scheduled-settings" aria-labelledby="scheduled-settings-title">
  <header>
    <h2 id="scheduled-settings-title">Scheduled tasks</h2>
    <p>
      {projectPath
        ? `Recurring and one-time runs created by chats in ${projectDisplayName(projectPath)}.`
        : 'Recurring and one-time runs created by your chats.'}
    </p>
  </header>
  <SettingsSwitch
    checked={includeInactive}
    label="Show finished and cancelled"
    description="Include schedules that no longer run."
    onchange={() => {
      includeInactive = !includeInactive;
    }}
    compact
  />
  {#if list.error}
    <p class="scheduled-settings-error" role="alert">
      {list.error}
      <button type="button" onclick={() => void scheduleStore.loadAll({ includeInactive })}>Retry</button>
    </p>
  {:else if list.loading && !list.loaded}
    <p class="scheduled-settings-muted" role="status">Loading scheduled tasks…</p>
  {:else}
    <ScheduleList
      {rows}
      {chatTitle}
      onOpenChat={openChat}
      isCancelling={(id) => scheduleStore.isCancelling(id)}
      onCancel={(row) => void scheduleStore.cancel(row.sessionId, row.id)}
      emptyLabel={projectPath ? 'No chat in this project has a scheduled task.' : 'No scheduled tasks.'}
    />
  {/if}
</section>

<style>
  .scheduled-settings {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 20px 24px;
    overflow-y: auto;
  }

  header h2 {
    margin: 0;
    color: var(--color-text-primary);
    font-size: 16px;
    font-weight: 600;
  }

  header p,
  .scheduled-settings-muted {
    margin: 4px 0 0;
    color: var(--color-text-muted);
    font-size: 12px;
  }

  .scheduled-settings-error {
    margin: 0;
    color: var(--color-error);
    font-size: 12px;
  }

  .scheduled-settings-error button {
    margin-left: 6px;
    border: 0;
    background: transparent;
    color: var(--color-accent);
    cursor: pointer;
    text-decoration: underline;
  }
</style>
