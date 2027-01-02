<script lang="ts">
  import type { Snippet } from 'svelte';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import Pencil from 'lucide-svelte/icons/pencil';
  import { isPublicPreview } from '$lib/demo-flags';
  import SidebarIdentityIcon from '../SidebarIdentityIcon.svelte';
  import MachineName from '../MachineName.svelte';
  import type { MachineStatus } from '$lib/utils/machine-status';
  import type { IdentityTarget } from '$lib/stores/sidebar-identity.svelte';

  let {
    target,
    onedit,
    kind,
    status = 'online',
    hint,
    expanded = $bindable(false),
    sample = false,
    children,
    actions,
  }: {
    target: IdentityTarget;
    onedit: (key: string) => void;
    kind: 'local' | 'desktop' | 'compute';
    status?: MachineStatus;
    hint?: string;
    expanded?: boolean;
    sample?: boolean;
    children: Snippet;
    actions?: Snippet;
  } = $props();
  const branch = $props.id();
  const name = $derived(target.identity.name);
</script>

<section class="machine" aria-label={name}>
  <div class="head">
    <button
      class="disclosure"
      type="button"
      title={hint}
      aria-expanded={expanded}
      aria-controls={branch}
      aria-label={(expanded ? 'Collapse' : 'Expand') + ' machine ' + name}
      aria-describedby={sample ? undefined : branch + '-status'}
      onclick={() => (expanded = !expanded)}
      oncontextmenu={(event) => {
        if (isPublicPreview || sample) return;
        event.preventDefault();
        onedit(target.key);
      }}
    >
      <span class="arrow" class:expanded><ChevronRight size={14} /></span>
      <SidebarIdentityIcon {target} size={17} />
      <strong>
        {#if sample}<span class="truncate">{name}</span>
        {:else}<MachineName {name} {status} statusId={branch + '-status'} />{/if}
      </strong>
      {#if kind === 'compute'}<small>Compute</small>{/if}
    </button>
    {#if !isPublicPreview && !sample && kind !== 'local'}
      <button
        type="button"
        class="edit"
        aria-label={'Edit name and icon for ' + name}
        title="Edit name and icon"
        onclick={() => onedit(target.key)}><Pencil size={13} /></button
      >
    {/if}
    {@render actions?.()}
  </div>
  <div id={branch} class="branch" hidden={!expanded}>
    {@render children()}
  </div>
</section>

<style>
  .machine {
    margin: 2px 0 6px;
    min-width: 0;
  }
  .head,
  .disclosure,
  .arrow {
    display: flex;
    align-items: center;
  }
  .head {
    gap: 2px;
    min-height: 34px;
  }
  .disclosure {
    min-width: 0;
    flex: 1;
    padding: 8px;
    gap: 9px;
    color: var(--color-text-secondary);
    font-size: 12px;
    border-radius: var(--radius-md);
  }
  .edit {
    padding: 7px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-md);
    color: var(--color-text-muted);
  }
  @media (hover: hover) {
    .head:not(:hover):not(:focus-within) .edit {
      opacity: 0;
      pointer-events: none;
    }
  }
  .edit:hover {
    color: var(--color-text-primary);
  }
  .edit:hover,
  .disclosure:hover {
    background: var(--color-surface-2);
  }
  button:focus-visible {
    outline: 2px solid var(--color-accent);
    outline-offset: -2px;
  }
  .arrow {
    flex: none;
    color: var(--color-text-muted);
  }
  .expanded {
    transform: rotate(90deg);
  }
  strong {
    display: flex;
    min-width: 0;
    text-align: left;
    font-weight: 600;
    color: var(--color-text-primary);
  }
  small {
    margin-left: auto;
    font-size: 10px;
    color: var(--color-text-muted);
  }
  .branch {
    margin: 2px 0 4px 14px;
    padding-left: 5px;
    border-left: 1px solid var(--color-border);
  }
</style>
