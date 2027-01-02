<script lang="ts">
  /**
   * New-chat execution target picker. Defaults to Local with zero clicks.
   * Remote targets stay visible when disabled so the reason is always readable.
   */
  import { onMount, tick } from 'svelte';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import Check from 'lucide-svelte/icons/check';
  import Play from 'lucide-svelte/icons/play';
  import { computeNodesStore } from '$lib/stores/compute-nodes.svelte';
  import { computeTarget, localTarget } from '$lib/stores/sidebar-identity.svelte';
  import SidebarIdentityIcon from '$lib/components/SidebarIdentityIcon.svelte';
  import MachineName from '$lib/components/MachineName.svelte';
  import { computeStatus, machineStatusLabels, type MachineStatus } from '$lib/utils/machine-status';
  import OsIcon from '$lib/components/OsIcon.svelte';
  import KorySlider from '$lib/components/KorySlider.svelte';
  import SettingsToggle from '$lib/components/SettingsToggle.svelte';
  import { isolationLabel, type ComputeExecutionTarget } from '@koryphaios/shared';

  let open = $state(false);
  let root = $state<HTMLDivElement>();
  let trigger = $state<HTMLButtonElement>();

  const nodes = $derived(computeNodesStore.nodes);
  const selectedTarget = $derived(computeNodesStore.activeTarget());
  const selectedNode = $derived(computeNodesStore.activeNode());
  const isRemote = $derived(computeNodesStore.isRemoteSelected());
  const allocation = $derived(computeNodesStore.allocation);

  const shortLabel = $derived(
    selectedNode?.is_local === true || !selectedNode
      ? localTarget().identity.name
      : (selectedTarget?.display_name ?? selectedNode.name),
  );
  const triggerIconId = $derived(selectedTarget?.icon_id ?? selectedNode?.manifest?.icon_id ?? 'server');
  const triggerFamily = $derived(selectedTarget?.os_family ?? selectedNode?.manifest?.host_os);

  const available = $derived(
    selectedNode?.manifest?.capacity.available ?? { cpus: 1, ram_mb: 1024 },
  );
  const minRam = $derived(selectedTarget?.min_ram_mb ?? 1024);
  const maxCpus = $derived(Math.max(1, available.cpus));
  const maxRam = $derived(Math.max(minRam, available.ram_mb));
  const nodeOnline = $derived(selectedNode && computeStatus(selectedNode) === 'online');
  const canStart = $derived(
    Boolean(
      isRemote &&
        selectedTarget &&
        selectedTarget.available &&
        nodeOnline &&
        !computeNodesStore.spawning,
    ),
  );

  function formatGb(ramMb: number): string {
    return `${Math.round(ramMb / 102.4) / 10} GB`;
  }

  function targetDisabledReason(
    status: MachineStatus,
    target: ComputeExecutionTarget,
  ): string | null {
    if (status !== 'online') return machineStatusLabels[status];
    if (!target.available) return target.unavailable_reason ?? 'Unavailable on this node';
    return null;
  }

  function toggle(): void {
    open = !open;
    if (open) void computeNodesStore.load();
  }

  function choose(nodeId: string, status: MachineStatus, target: ComputeExecutionTarget): void {
    if (targetDisabledReason(status, target)) return;
    if (nodeId === 'local') {
      computeNodesStore.resetToLocal();
      open = false;
      return;
    }
    computeNodesStore.selectTarget({ nodeId, targetId: target.id });
  }

  function clampAllocation(): void {
    const nextCpus = Math.min(maxCpus, Math.max(1, allocation.cpus));
    const nextRam = Math.min(maxRam, Math.max(minRam, allocation.ramMb));
    if (nextCpus !== allocation.cpus || nextRam !== allocation.ramMb) {
      computeNodesStore.setAllocation({ cpus: nextCpus, ramMb: nextRam });
    }
  }

  async function startMachine(): Promise<void> {
    clampAllocation();
    await tick();
    const machine = await computeNodesStore.spawnMachine();
    if (machine) open = false;
  }

  onMount(() => {
    const configure = () => {
      if (!trigger) return;
      open = true;
      trigger.focus({ preventScroll: true });
    };
    const dismiss = (event: PointerEvent) => {
      if (!open) return;
      const target = event.target as Node;
      if (root?.contains(target)) return;
      open = false;
    };
    const onKeydown = (event: KeyboardEvent) => {
      if (!open || event.key !== 'Escape') return;
      event.preventDefault();
      open = false;
      trigger?.focus();
    };
    window.addEventListener('pointerdown', dismiss);
    window.addEventListener('kory:configure-machine', configure);
    window.addEventListener('keydown', onKeydown);
    return () => {
      window.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('kory:configure-machine', configure);
      window.removeEventListener('keydown', onKeydown);
    };
  });
</script>

{#if nodes.some((node) => !node.is_local)}
<div class="machine-picker relative" bind:this={root} data-testid="machine-picker">
  <button
    bind:this={trigger}
    type="button"
    class="machine-picker-trigger flex min-h-9 items-center gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] px-3 text-sm font-medium text-[var(--color-text-primary)] transition-colors hover:brightness-110"
    aria-haspopup="menu"
    aria-expanded={open}
    aria-label={`Machine target: ${shortLabel}`}
    title={`Machine target: ${shortLabel}`}
    onclick={toggle}
  >
    {#if !isRemote}
      <SidebarIdentityIcon target={localTarget()} size={16} />
    {:else}
      <OsIcon iconId={triggerIconId} osFamily={triggerFamily} size={16} />
    {/if}
    <span class="machine-picker-label" data-collapse-rank="8" data-collapse-mode="truncate">{shortLabel}</span>
    <ChevronDown size={14} class="shrink-0 text-[var(--color-text-muted)]" />
  </button>

  {#if open}
    <div class="machine-picker-menu" role="menu" aria-label="Execution target">
      <div class="machine-picker-scroll">
        {#each nodes as node (node.id)}
          {@const status = computeStatus(node)}
          <div class="machine-group">
            <div class="machine-group-head">
              <span class="group-name" title={node.name}>
                <SidebarIdentityIcon target={computeTarget(node)} size={15} />
                <MachineName name={computeTarget(node).identity.name} {status} />
                {#if node.is_local}<span class="group-tag">This Machine</span>{/if}
              </span>
              {#if status !== 'online'}
                <span class="group-cap" class:offline={status === 'offline'} class:authentication={status === 'authentication'}>
                  {machineStatusLabels[status]}
                </span>
              {:else if node.manifest}
                <span class="group-cap">
                  {node.manifest.capacity.available.cpus} CPU · {formatGb(node.manifest.capacity.available.ram_mb)} free
                </span>
              {/if}
            </div>
            {#each node.manifest?.targets ?? [] as target (target.id)}
              {@const disabledReason = targetDisabledReason(status, target)}
              {@const active =
                computeNodesStore.selectedTarget.nodeId === node.id &&
                computeNodesStore.selectedTarget.targetId === target.id}
              {@const statusLabel = disabledReason
                ? disabledReason
                : target.boot_estimate_sec > 0
                  ? `~${target.boot_estimate_sec}s boot`
                  : 'Instant'}
              <button
                type="button"
                role="menuitemradio"
                aria-checked={active}
                aria-disabled={Boolean(disabledReason)}
                disabled={Boolean(disabledReason)}
                title={disabledReason ?? `${target.display_name} on ${node.name}`}
                class="machine-row"
                class:active
                onclick={() => choose(node.id, status, target)}
              >
                <span class="machine-row-icon">
                  <OsIcon iconId={target.icon_id} osFamily={target.os_family} size={16} />
                </span>
                <span class="machine-row-main">
                  <span class="machine-row-name truncate">{target.display_name}</span>
                  <span class="machine-row-sub truncate" class:disabled-reason={Boolean(disabledReason)}>
                    {statusLabel}
                  </span>
                </span>
                <span class="machine-row-side">
                  <span class="machine-badge isolation-{target.isolation}">
                    {isolationLabel(target.isolation)}
                  </span>
                  <span class="machine-check" aria-hidden="true">
                    {#if active}<Check size={14} />{/if}
                  </span>
                </span>
              </button>
            {/each}
          </div>
        {/each}
        {#if nodes.length === 0}
          <p class="machine-empty">Loading execution targets…</p>
        {/if}
      </div>

      {#if isRemote && selectedTarget && selectedNode}
        <div class="machine-footer" data-testid="machine-allocation-footer">
          <div class="machine-footer-head">
            <span class="truncate" title={`${selectedTarget.display_name} on ${selectedNode.name}`}>
              {selectedTarget.display_name}
            </span>
            <span class="machine-footer-node truncate">{selectedNode.name}</span>
          </div>
          <KorySlider
            id="machine-cpus"
            label="CPU cores"
            value={Math.min(maxCpus, Math.max(1, allocation.cpus))}
            min={1}
            max={maxCpus}
            step={1}
            compact
            onchange={(value) => computeNodesStore.setAllocation({ cpus: value })}
          />
          <KorySlider
            id="machine-ram"
            label="Memory"
            value={Math.min(maxRam, Math.max(minRam, allocation.ramMb))}
            min={minRam}
            max={maxRam}
            step={512}
            unit=" MB"
            compact
            onchange={(value) => computeNodesStore.setAllocation({ ramMb: value })}
          />
          <div class="machine-footer-row">
            <span
              class="machine-gui-label"
              title={selectedTarget.gui_capable
                ? 'Boot with a display for GUI or computer-use work'
                : 'This target has no GUI available'}
            >
              <span>GUI / Computer-Use</span>
              <span class="machine-gui-note">
                {allocation.gui && selectedTarget.gui_capable
                  ? 'Display on'
                  : selectedTarget.gui_capable
                    ? 'Headless'
                    : 'No display'}
              </span>
            </span>
            <SettingsToggle
              checked={allocation.gui && Boolean(selectedTarget.gui_capable)}
              label="GUI and computer use"
              disabled={!selectedTarget.gui_capable}
              onchange={() =>
                computeNodesStore.setAllocation({
                  gui: selectedTarget.gui_capable ? !allocation.gui : false,
                })}
            />
          </div>
          {#if computeNodesStore.spawnError}
            <p class="machine-error" role="alert">{computeNodesStore.spawnError}</p>
          {/if}
          <button
            type="button"
            class="machine-start"
            disabled={!canStart}
            onclick={() => void startMachine()}
          >
            <Play size={14} />
            {computeNodesStore.spawning
              ? 'Starting…'
              : selectedTarget.available
                ? `Start ${selectedTarget.display_name}`
                : 'Target unavailable'}
          </button>
        </div>
      {/if}
    </div>
  {/if}
</div>

{/if}

<style>
  .machine-picker-label {
    display: block;
    min-width: 0;
    max-width: 9rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .machine-picker-menu {
    position: absolute;
    left: 0;
    bottom: calc(100% + var(--space-2));
    z-index: var(--z-popover);
    display: flex;
    flex-direction: column;
    width: 400px;
    max-width: calc(100vw - var(--space-8));
    max-height: calc(100vh - 80px);
    overflow: hidden;
    border: 1px solid var(--color-border);
    border-radius: var(--radius-xl);
    background: var(--color-surface-2);
    box-shadow: 0 var(--space-3) var(--space-8) rgba(0, 0, 0, 0.45);
  }

  .machine-picker-scroll {
    flex: 1 1 auto;
    min-height: 0;
    max-height: min(45vh, 334px);
    overflow-y: auto;
    padding: var(--space-3) var(--space-2);
  }

  .machine-group + .machine-group {
    margin-top: var(--space-2);
    padding-top: var(--space-3);
    border-top: 1px solid var(--color-border);
  }

  .machine-group-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    min-height: var(--size-7);
    padding: var(--space-1) var(--space-2) var(--space-2);
  }

  .group-name {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    min-width: 0;
    font-size: var(--text-xs);
    font-weight: 600;
    color: var(--color-text-secondary);
  }

  .group-tag {
    flex-shrink: 0;
    padding: 0 var(--space-1);
    border-radius: var(--radius-sm);
    background: var(--color-surface-3);
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    font-weight: 500;
  }

  .group-cap {
    flex-shrink: 0;
    font-size: var(--text-xs);
    color: var(--color-text-muted);
    white-space: nowrap;
  }
  .group-cap.offline { color: var(--color-error); }
  .group-cap.authentication { color: var(--color-warning); }

  .machine-row {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    width: 100%;
    min-width: 0;
    padding: var(--space-2);
    border-radius: var(--radius-md);
    text-align: left;
    color: var(--color-text-primary);
    transition: background-color var(--duration-fast);
  }
  .machine-row:hover:not(:disabled) { background: var(--color-surface-3); }
  .machine-row.active { background: color-mix(in srgb, var(--color-accent) 10%, var(--color-surface-2)); }
  .machine-row:disabled { cursor: not-allowed; opacity: 0.72; }

  .machine-row-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--size-5);
    height: var(--size-5);
    flex-shrink: 0;
  }

  .machine-row-main {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    flex: 1 1 0;
    min-width: 0;
  }
  .machine-row-name {
    font-size: var(--text-xs);
    font-weight: 600;
    line-height: var(--leading-snug);
    color: var(--color-text-primary);
  }
  .machine-row-sub {
    font-size: var(--text-xs);
    line-height: var(--leading-snug);
    color: var(--color-text-muted);
  }
  .machine-row-sub.disabled-reason { color: var(--color-warning); }

  .machine-row-side {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    flex-shrink: 0;
  }

  .machine-badge {
    display: inline-flex;
    align-items: center;
    height: var(--size-5);
    padding: 0 var(--space-2);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-full);
    background: var(--color-surface-1);
    color: var(--color-text-secondary);
    font-size: var(--text-xs);
    font-weight: 600;
    white-space: nowrap;
  }
  .machine-badge.isolation-kvm-vm {
    color: var(--color-info);
    border-color: color-mix(in srgb, var(--color-info) 40%, transparent);
    background: var(--color-info-bg);
  }
  .machine-badge.isolation-host-cgroup {
    color: var(--color-accent);
    border-color: color-mix(in srgb, var(--color-accent) 40%, transparent);
  }

  .machine-check {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--size-4);
    height: var(--size-4);
    color: var(--color-accent);
  }

  .machine-empty {
    margin: 0;
    padding: var(--space-4);
    text-align: center;
    font-size: var(--text-xs);
    color: var(--color-text-muted);
  }

  .machine-footer {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    padding: var(--space-4);
    border-top: 1px solid var(--color-border);
    background: var(--color-surface-1);
  }
  .machine-footer-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--space-3);
    font-size: var(--text-xs);
    font-weight: 600;
    color: var(--color-text-primary);
  }
  .machine-footer-node {
    font-weight: 500;
    color: var(--color-text-muted);
  }
  .machine-footer :global(.space-y-1) { row-gap: var(--space-1); }
  .machine-footer :global(.space-y-2) { row-gap: var(--space-2); }

  .machine-footer-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    min-height: var(--size-7);
  }
  .machine-gui-label {
    display: inline-flex;
    flex-direction: column;
    gap: var(--space-1);
    min-width: 0;
    font-size: var(--text-xs);
    font-weight: 500;
    line-height: var(--leading-snug);
    color: var(--color-text-secondary);
  }
  .machine-gui-note { font-size: var(--text-xs); color: var(--color-text-muted); }

  .machine-error {
    margin: 0;
    font-size: var(--text-xs);
    line-height: var(--leading-snug);
    color: var(--color-error);
  }

  .machine-start {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: var(--space-2);
    width: 100%;
    min-height: var(--size-button-height-md);
    border-radius: var(--radius-md);
    background: var(--color-accent);
    color: var(--color-on-accent);
    font-size: var(--text-sm);
    font-weight: 600;
  }
  .machine-start:disabled { opacity: 0.5; cursor: not-allowed; }
  .machine-start:hover:not(:disabled) { background: var(--color-accent-hover); }

  @container composer (max-width: 760px) {
    .machine-picker-trigger {
      gap: var(--space-1);
      padding-inline: var(--space-2);
      font-size: var(--text-xs);
    }
    .machine-picker-label { max-width: 6rem; }
  }
</style>
