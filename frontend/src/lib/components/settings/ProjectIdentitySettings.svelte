<script lang="ts">
  import { onMount } from 'svelte';
  import { projectStore } from '$lib/stores/project.svelte';
  import {
    identityTargets,
    preferredIdentityTarget,
    loadIdentityTargets,
    type IdentityTarget,
  } from '$lib/stores/sidebar-identity.svelte';
  import { sameProjectPath } from '$lib/utils/project-path';
  import ConfirmDialog from '../ConfirmDialog.svelte';
  import KorySelect from '../KorySelect.svelte';
  import SidebarIdentityIcon from '../SidebarIdentityIcon.svelte';
  import IdentityTargetEditor from './IdentityTargetEditor.svelte';
  import SettingsPage from './SettingsPage.svelte';

  const labels = { project: 'Project', workspace: 'Workspace', machine: 'Machine' };
  const kinds = Object.keys(labels) as IdentityTarget['kind'][];
  let editor = $state<ReturnType<typeof IdentityTargetEditor>>();
  let pinnedKey = $state<string | null>(null);
  let pendingKey = $state<string | null>(null);
  let loading = $state(true);
  let discoveryFailed = $state(false);

  const targets = $derived(identityTargets());
  const preferred = preferredIdentityTarget();
  const currentProject = $derived(
    targets.find(
      (item) => item.projectPath && sameProjectPath(item.projectPath, projectStore.currentPath),
    ),
  );
  function firstOfKind(kind: IdentityTarget['kind']) {
    if (kind === 'project' && currentProject) return currentProject;
    return targets.find((item) => item.kind === kind);
  }
  const target = $derived(
    targets.find((item) => item.key === pinnedKey) ??
      targets.find((item) => item.key === preferred) ??
      firstOfKind('project') ??
      firstOfKind('workspace') ??
      firstOfKind('machine'),
  );
  const options = $derived(
    targets
      .filter((item) => item.kind === target?.kind)
      .map((item) => ({
        value: item.key,
        label: editor?.loadedIdentity(item.key)?.name ?? item.identity.name,
        description: item.description,
      })),
  );

  // Follow the active project until an explicit selection or an edit pins this form.
  $effect(() => {
    if (editor?.isDirty() && target) pinnedKey = target.key;
  });

  function select(key?: string) {
    if (!key || key === target?.key || editor?.isSaving()) return;
    if (editor?.isDirty()) pendingKey = key;
    else pinnedKey = key;
  }

  onMount(() => {
    void loadIdentityTargets()
      .catch(() => {
        discoveryFailed = true;
      })
      .finally(() => {
        loading = false;
      });
  });
</script>

<div class="flex min-h-0 flex-1 flex-col overflow-y-auto">
  <SettingsPage
    title="Names &amp; icons"
    description="Customize how items appear in your sidebar."
    width="narrow"
  >
    <div class="space-y-3">
      <div
        role="group"
        aria-label="Choose what to edit"
        class="grid grid-cols-3 gap-1 rounded-xl bg-[var(--color-surface-2)] p-1"
      >
        {#each kinds as kind}
          <button
            type="button"
            aria-pressed={target?.kind === kind}
            disabled={!firstOfKind(kind) || editor?.isSaving()}
            class="rounded-lg py-2 text-xs font-medium text-[var(--color-text-muted)] transition-colors enabled:hover:text-[var(--color-text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--color-accent)] disabled:opacity-50 aria-pressed:bg-[var(--color-surface-1)] aria-pressed:text-[var(--color-text-primary)] aria-pressed:shadow-sm"
            onclick={() => {
              if (kind !== target?.kind) select(firstOfKind(kind)?.key);
            }}>{labels[kind]}s</button
          >
        {/each}
      </div>
      {#if discoveryFailed}
        <p role="alert" class="text-xs text-[var(--color-error)]">
          Some items could not be loaded.
        </p>
      {/if}
      {#if target}
        <KorySelect
          label={labels[target.kind]}
          value={target.key}
          {options}
          searchable
          disabled={editor?.isSaving()}
          leading={targetLeading}
          onchange={select}
        />
      {:else}
        <p class="text-sm text-[var(--color-text-muted)]">
          {loading ? 'Loading names and icons…' : 'No projects, workspaces, or machines available.'}
        </p>
      {/if}
    </div>
    {#if target}
      <!-- Each target owns its request, revision and crop state, even on a quick A → B → A switch. -->
      {#key target.key}
        <IdentityTargetEditor {target} bind:this={editor} />
      {/key}
    {/if}
  </SettingsPage>
  <ConfirmDialog
    open={pendingKey !== null}
    title="Discard unsaved changes?"
    message="Switching items will discard your edits to {target?.identity.name}."
    confirmLabel="Discard changes"
    cancelLabel="Keep editing"
    variant="warning"
    onConfirm={() => {
      pinnedKey = pendingKey;
      pendingKey = null;
    }}
    onCancel={() => (pendingKey = null)}
  />
</div>

{#snippet targetLeading(option: { value: string } | undefined)}
  {@const item = targets.find((item) => item.key === option?.value)}
  {#if item}<SidebarIdentityIcon
      target={item}
      identity={editor?.loadedIdentity(item.key) ?? item.identity}
      size={18}
    />{/if}
{/snippet}
