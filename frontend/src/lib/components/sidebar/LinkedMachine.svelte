<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import type {
    DeviceChat,
    DeviceMachineTree,
    DeviceMachineProject,
    LinkedDevice,
  } from '@koryphaios/shared/src/devices';
  import { deviceStore } from '$lib/stores/devices.svelte';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { collaborationStore } from '$lib/stores/collaboration.svelte';
  import { visibleInterval } from '$lib/utils/visible-interval';
  import { apiUrl } from '$lib/utils/api-url';
  import { machineStatus } from '$lib/utils/machine-status';
  import { checkedMachineTree, filterMachineTree } from './machine-tree';
  import MachineBranch from './MachineBranch.svelte';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import SidebarIdentityIcon from '../SidebarIdentityIcon.svelte';
  import {
    linkedTarget,
    linkedFolderTarget,
    rememberMachineTree,
  } from '$lib/stores/sidebar-identity.svelte';
  import { isPublicPreview } from '$lib/demo-flags';
  import SquarePen from 'lucide-svelte/icons/square-pen';
  import MessageSquare from 'lucide-svelte/icons/message-square';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';

  let {
    peer,
    query,
    access,
    onedit,
  }: { peer: LinkedDevice; query: string; access: boolean; onedit: (key: string) => void } =
    $props();
  let tree = $state.raw<DeviceMachineTree | null>(null);
  let expanded = $state(false);
  let collapsed = $state.raw(new Set<string>());
  let loading = $state(false);
  let creating = $state('');
  let error = $state('');
  let epoch = 0;
  let disposed = false;
  const id = $derived(peer.id);
  const machine = $derived(linkedTarget(peer));
  const name = $derived(machine.identity.name);
  const status = $derived(machineStatus(peer.online, deviceStore.status?.authenticationRequired));
  const available = $derived(status === 'online' && access);
  const active = $derived(deviceStore.activeChat?.deviceId === id ? deviceStore.activeChat.id : '');
  const search = $derived(
    [name, peer.name].some((label) => label.toLowerCase().includes(query)) ? '' : query,
  );
  const workspaces = $derived(
    filterMachineTree(
      tree,
      search,
      (folder, kind) => linkedFolderTarget(peer, folder, kind).identity.name,
    ),
  );
  const recent = $derived.by(() => {
    if (!access || (tree && !tree.truncated && !error)) return [];
    const listed = new Set(
      tree?.workspaces.flatMap((w) =>
        [...w.chats, ...w.projects.flatMap((p) => p.chats)].map((c) => c.id),
      ),
    );
    return deviceStore.chats.filter(
      (c) =>
        c.deviceId === id &&
        !listed.has(c.id) &&
        (!search ||
          c.title.toLowerCase().includes(search) ||
          c.workspaceName.toLowerCase().includes(search)),
    );
  });

  function toggle(key: string) {
    const next = new Set(collapsed);
    if (!next.delete(key)) next.add(key);
    collapsed = next;
  }

  async function refresh() {
    if (loading || !expanded || !available || document.hidden) return;
    const owner = id;
    const origin = apiUrl('/api');
    const request = ++epoch;
    const current = () =>
      !disposed && epoch === request && id === owner && available && apiUrl('/api') === origin;
    loading = true;
    error = '';
    try {
      const result = await deviceStore.rpc<DeviceMachineTree>(owner, 'machine_tree');
      if (current()) {
        tree = checkedMachineTree(result, owner);
        rememberMachineTree(tree);
      }
    } catch (reason) {
      if (current())
        error = reason instanceof Error ? reason.message : 'Could not load workspaces.';
    } finally {
      if (request === epoch) loading = false;
    }
  }

  $effect(() => {
    if (active || query) expanded = true;
  });
  $effect(() => {
    if (!access) tree = null;
    if (!available || !expanded) return;
    // Include chats just opened via the new-chat dialog. Discard any pending
    // response after collapse, selection change or a lost connection.
    void active;
    untrack(() => void refresh());
    const stop = visibleInterval(refresh, 60_000);
    return () => {
      epoch++;
      loading = false;
      stop();
    };
  });
  onDestroy(() => {
    disposed = true;
  });

  function select(chat: DeviceChat) {
    if (!available || id !== chat.deviceId) return;
    collaborationStore.closeJoinedSession();
    void deviceStore.openChat({ ...chat, deviceName: peer.name });
  }

  async function create(folder: DeviceMachineProject) {
    if (!available || creating) return;
    const owner = id;
    const origin = apiUrl('/api');
    const selection = sessionStore.selectionGeneration;
    const generation = deviceStore.generation;
    creating = folder.id;
    error = '';
    try {
      const chat = await deviceStore.rpc<DeviceChat>(owner, 'create_chat', {
        workspaceId: folder.id,
      });
      if (disposed || !available || owner !== id || apiUrl('/api') !== origin) return;
      if (chat?.deviceId !== owner || !chat.id)
        throw new Error('The desktop returned an invalid chat.');
      if (selection === sessionStore.selectionGeneration && generation === deviceStore.generation) {
        select(chat);
      } else void refresh();
    } catch (reason) {
      if (!disposed && owner === id)
        error = reason instanceof Error ? reason.message : 'Could not create chat.';
    } finally {
      creating = '';
    }
  }
</script>

{#snippet chatRow(chat: DeviceChat)}
  <button
    type="button"
    class="chat"
    class:selected={active === chat.id}
    disabled={!available}
    aria-current={active === chat.id ? 'page' : undefined}
    onclick={() => select(chat)}
    title={chat.title + ' · ' + name}
  >
    <MessageSquare size={12} /><span class="truncate">{chat.title || 'Untitled chat'}</span>
  </button>
{/snippet}

{#snippet folderRow(folder: DeviceMachineProject, key: string, kind: 'workspace' | 'project')}
  {@const open = !!search || !collapsed.has(key)}
  {@const target = linkedFolderTarget(peer, folder, kind)}
  <div class="row">
    <button
      type="button"
      class="folder"
      aria-expanded={open}
      aria-label={(open ? 'Collapse ' : 'Expand ') +
        kind +
        ' ' +
        target.identity.name +
        ' on ' +
        name}
      onclick={() => toggle(key)}
      oncontextmenu={(event) => {
        if (isPublicPreview) return;
        event.preventDefault();
        onedit(target.key);
      }}
      title={folder.name}
    >
      <span class:open><ChevronRight size={13} /></span>
      <SidebarIdentityIcon {target} size={17} />
      <strong class="truncate">{target.identity.name}</strong>
    </button>
    <button
      type="button"
      class="action"
      disabled={!available || !!creating}
      aria-label={'New chat in ' + target.identity.name + ' on ' + name}
      title={'New chat in ' + target.identity.name}
      onclick={() => {
        if (!open) toggle(key);
        void create(folder);
      }}
    >
      <SquarePen size={12} />
    </button>
  </div>
{/snippet}

<MachineBranch kind="desktop" target={machine} {onedit} {status} bind:expanded>
  {#snippet actions()}
    {#if expanded && available}
      <button
        type="button"
        class="action"
        disabled={loading}
        onclick={() => void refresh()}
        title="Refresh workspaces"
        aria-label={'Refresh workspaces on ' + name}
      >
        <RefreshCw size={12} class={loading ? 'animate-spin' : ''} />
      </button>
    {/if}
    <button
      type="button"
      class="action"
      disabled={!available}
      aria-label={'New chat on ' + name}
      title={'New chat on ' + name}
      onclick={() => deviceStore.openCreator('chat', id)}><SquarePen size={13} /></button
    >
  {/snippet}

  {#if !access}
    <p>Device access is off in Link device settings.</p>
  {:else}
    {#if status === 'authentication'}
      <p>Sign-in required. Check the relay in Settings → Link device.</p>
    {:else if !available}
      <p>Reconnect this desktop to open its chats.</p>
    {:else if error}
      <p role="status">{error}</p>
    {:else if loading && !tree}
      <p role="status">Loading workspaces…</p>
    {:else if !workspaces.length && !recent.length}
      <p>{search ? 'No matching chats or folders' : 'No workspaces yet'}</p>
    {/if}
    {#each workspaces as workspace (workspace.id)}
      {@const key = JSON.stringify([workspace.id])}
      {@render folderRow(workspace, key, 'workspace')}
      {#if search || !collapsed.has(key)}
        <div class="nested">
          {#each workspace.chats as chat (chat.id)}{@render chatRow(chat)}{/each}
          {#each workspace.projects as project (project.id)}
            {@const child = JSON.stringify([workspace.id, project.id])}
            {@render folderRow(project, child, 'project')}
            {#if search || !collapsed.has(child)}
              <div class="nested project">
                {#each project.chats as chat (chat.id)}
                  {@render chatRow(chat)}
                {:else}<p>No chats yet</p>{/each}
              </div>
            {/if}
          {/each}
          {#if !workspace.projects.length && !workspace.chats.length}<p>
              No projects or chats yet
            </p>{/if}
        </div>
      {/if}
    {/each}
    {#if tree?.truncated}<p>Showing a partial list. Use New chat to browse this desktop.</p>{/if}
    {#if recent.length}
      <p>Recent chats</p>
      {#each recent as chat (chat.id)}{@render chatRow(chat)}{/each}
    {/if}
  {/if}
</MachineBranch>

<style>
  .row,
  button {
    display: flex;
    align-items: center;
    min-width: 0;
  }
  button {
    gap: 9px;
    font-size: 12px;
    color: var(--color-text-secondary);
    border-radius: var(--radius-md);
    padding: 8px;
    text-align: left;
  }
  button:disabled {
    opacity: 0.55;
  }
  button:enabled:hover,
  .selected {
    background: var(--color-surface-2);
    color: var(--color-text-primary);
  }
  button:focus-visible {
    outline: 2px solid var(--color-accent);
    outline-offset: -2px;
  }
  .chat {
    width: 100%;
    padding: 8px 12px;
  }
  .chat :global(svg),
  .folder span {
    color: var(--color-text-muted);
    flex: none;
  }
  .action {
    width: 28px;
    height: 28px;
    flex: none;
    justify-content: center;
    color: var(--color-text-muted);
  }
  .folder {
    flex: 1;
    color: var(--color-accent);
  }
  .folder .open {
    transform: rotate(90deg);
  }
  .folder strong {
    color: var(--color-text-primary);
    font-weight: 600;
  }
  .nested {
    border-left: 1px solid color-mix(in srgb, var(--color-accent) 24%, var(--color-border));
    margin: 2px 0 4px 16px;
    padding-left: 9px;
  }
  .project {
    margin-left: 10px;
    padding-left: 5px;
    border-color: var(--color-border);
  }
  .nested .folder {
    color: var(--color-text-secondary);
  }
  p {
    font-size: 11px;
    line-height: 1.45;
    color: var(--color-text-muted);
    padding: 5px 10px;
    overflow-wrap: anywhere;
  }
</style>
