<script lang="ts">
  import type { Snippet } from 'svelte';
  import { deviceStore } from '$lib/stores/devices.svelte';
  import { computeNodesStore } from '$lib/stores/compute-nodes.svelte';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { localTarget, computeTarget } from '$lib/stores/sidebar-identity.svelte';
  import { computeStatus, machineStatusLabels } from '$lib/utils/machine-status';
  import MachineBranch from './MachineBranch.svelte';
  import LinkedMachine from './LinkedMachine.svelte';
  import OsIcon from '../OsIcon.svelte';
  import Check from 'lucide-svelte/icons/check';
  import SquarePen from 'lucide-svelte/icons/square-pen';
  import { isPublicPreview, isGuidedDemo } from '$lib/demo-flags';
  import { sampleMachine } from '$lib/public-preview-ui';

  let {
    children,
    onAction,
  }: { children: Snippet<[boolean]>; onAction?: (action: string) => void | Promise<void> } =
    $props();
  function edit(key: string) {
    void onAction?.('edit_appearance:' + key);
  }
  const desktops = $derived(
    deviceStore.status?.peers?.filter((peer) => peer.kind === 'desktop') ?? [],
  );
  const nodes = $derived(computeNodesStore.pairedNodes());
  const query = $derived(sessionStore.searchQuery.trim().toLowerCase());
  let localExpanded = $state(true);
  $effect(() => {
    if (query || (!deviceStore.activeChat && sessionStore.activeSessionId)) localExpanded = true;
  });

  function configure(nodeId: string, targetId: string) {
    computeNodesStore.selectTarget({ nodeId, targetId });
    window.dispatchEvent(new CustomEvent('kory:configure-machine'));
  }
</script>

{#if isPublicPreview}
  <MachineBranch
    kind="local"
    target={sampleMachine('local')}
    onedit={() => {}}
    sample
    hint="Fictional local machine"
    bind:expanded={localExpanded}
  >
    {@render children(true)}
  </MachineBranch>
  <MachineBranch
    kind="desktop"
    target={sampleMachine('linked')}
    onedit={() => {}}
    sample
    hint="Fictional second machine"
  >
    <p>Example linked machine. No device is connected in this preview.</p>
  </MachineBranch>
{:else if !desktops.length && !nodes.length}
  {@render children(false)}
{:else}
  <MachineBranch
    kind="local"
    target={localTarget()}
    onedit={edit}
    hint={deviceStore.status?.local?.name}
    bind:expanded={localExpanded}
  >
    {#snippet actions()}
      <button
        type="button"
        class="new-chat"
        disabled={isPublicPreview || isGuidedDemo}
        aria-label={'New chat on ' + localTarget().identity.name}
        title="New chat"
        onclick={() => window.dispatchEvent(new CustomEvent('kory:workspace-new-chat'))}
      ><SquarePen size={13} /></button>
    {/snippet}
    {@render children(true)}
  </MachineBranch>
  {#each desktops as peer (peer.id)}
    <LinkedMachine
      {peer}
      {query}
      onedit={edit}
      access={deviceStore.status?.accountWideDeviceAccess !== false}
    />
  {/each}
  {#each nodes as node (node.id)}
    {@const status = computeStatus(node)}
    <MachineBranch
      kind="compute"
      target={computeTarget(node)}
      onedit={edit}
      {status}
      hint={node.error || node.name}
    >
      {#each node.manifest?.targets ?? [] as target (target.id)}
        {@const chosen =
          computeNodesStore.selectedTarget.nodeId === node.id &&
          computeNodesStore.selectedTarget.targetId === target.id}
        <button
          type="button"
          class="target"
          aria-pressed={chosen}
          title={status === 'online'
            ? target.unavailable_reason || 'Configure ' + target.display_name
            : machineStatusLabels[status]}
          disabled={status !== 'online' || !target.available}
          onclick={() => configure(node.id, target.id)}
        >
          <OsIcon iconId={target.icon_id} osFamily={target.os_family} size={14} />
          <span class="truncate">{target.display_name}</span>
          {#if chosen}<Check size={14} />{/if}
        </button>
      {:else}
        {#if status === 'online'}<p>No execution targets available.</p>{/if}
      {/each}
      {#if status === 'authentication'}
        <p>Sign-in required. Pair this machine again in Settings → Compute nodes.</p>
      {:else if status === 'offline'}
        <p>Machine offline.</p>
      {/if}
    </MachineBranch>
  {/each}
{/if}

<style>
  .new-chat {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    flex: none;
    border-radius: var(--radius-md);
    color: var(--color-text-muted);
  }
  .new-chat:enabled:hover {
    background: var(--color-surface-2);
    color: var(--color-text-primary);
  }
  .target,
  p {
    width: 100%;
    font-size: 12px;
    padding: 7px 10px;
    border-radius: var(--radius-md);
    color: var(--color-text-secondary);
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .target:disabled,
  p {
    color: var(--color-text-muted);
  }
  .target:enabled:hover {
    background: var(--color-surface-2);
  }
  .target[aria-pressed='true'] {
    color: var(--color-accent);
  }
  .target:focus-visible {
    outline: 2px solid var(--color-accent);
    outline-offset: -2px;
  }
  .target span {
    flex: 1;
    text-align: left;
  }
</style>
