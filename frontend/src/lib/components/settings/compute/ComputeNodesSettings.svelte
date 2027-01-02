<script lang="ts">
  import { onMount } from 'svelte';
  import {
    isolationLabel,
    OS_ICON_IDS,
    resolveOsIconId,
    type ComputeNodeSummary,
    type DiscoveredNode,
    type ComputeExecutionTarget,
    type NodeCapacity,
    type NodeInvite,
    type OsIconId,
  } from '@koryphaios/shared';
  import { computeNodesStore } from '$lib/stores/compute-nodes.svelte';
  import SettingsPage from '../SettingsPage.svelte';
  import KorySelect from '../../KorySelect.svelte';
  import NumberStepper from '../../NumberStepper.svelte';
  import { computeTarget } from '$lib/stores/sidebar-identity.svelte';
  import SidebarIdentityIcon from '../../SidebarIdentityIcon.svelte';
  import MachineName from '../../MachineName.svelte';
  import { computeStatus, machineStatusLabels } from '$lib/utils/machine-status';
  import OsIcon from '../../OsIcon.svelte';
  import { osIconLabel } from '$lib/utils/os-icons';
  import Server from 'lucide-svelte/icons/server';
  import Plus from 'lucide-svelte/icons/plus';
  import Copy from 'lucide-svelte/icons/copy';
  import Check from 'lucide-svelte/icons/check';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import Wifi from 'lucide-svelte/icons/wifi';
  import Trash2 from 'lucide-svelte/icons/trash-2';
  import X from 'lucide-svelte/icons/x';

  type SetupOs = 'linux' | 'macos' | 'windows';
  let {embedded=false}:{embedded?:boolean}=$props();

  let addOpen = $state(false);
  let copiedKey = $state('');
  let copyError = $state('');
  let invite = $state<NodeInvite | null>(null);
  let inviteOs = $state<SetupOs>('linux');
  let inviteBusy = $state(false);
  let inviteError = $state('');

  let lanToken = $state('');
  let pairBusyId = $state('');
  let pairError = $state('');

  let manualHost = $state('');
  let manualPort = $state('7777');
  let manualToken = $state('');
  let manualName = $state('');
  let manualBusy = $state(false);
  let manualError = $state('');

  let editingTargetId = $state('');
  let editName = $state('');
  let editIcon = $state<OsIconId>('linux');
  let editCpus = $state(2);
  let editRam = $state(2048);
  let editBusy = $state(false);
  let editError = $state('');

  let vmDrawerOpen = $state(false);
  let vmPath = $state('');
  let vmName = $state('');
  let vmBusy = $state(false);
  let vmError = $state('');
  let vmMessage = $state('');
  let removeBusy = $state(false);

  const nodes = $derived(computeNodesStore.nodes);
  const paired = $derived(computeNodesStore.pairedNodes());
  const localNode = $derived(computeNodesStore.localNode());
  const selectedNode = $derived<ComputeNodeSummary | undefined>(
    nodes.find((node) => node.id === computeNodesStore.selectedNodeId) ?? localNode,
  );
  const selectedManifest = $derived(selectedNode?.manifest ?? null);
  const capacity = $derived<NodeCapacity | null>(selectedManifest?.capacity ?? null);
  const targets = $derived<ComputeExecutionTarget[]>(selectedManifest?.targets ?? []);
  const showOnboarding = $derived(paired.length === 0 || addOpen);

  const iconOptions = $derived(
    OS_ICON_IDS.map((id) => ({
      value: id,
      label: osIconLabel(id),
    })),
  );

  const debian13Command =
    'sudo mkdir -p /var/lib/koryphaios/images && sudo curl -fL -o /var/lib/koryphaios/images/debian-13-genericcloud-amd64.qcow2 https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2 && printf \'{"display_name":"Debian 13","base_os":"Debian 13","icon_id":"debian","default_cpus":2,"default_ram_mb":2048,"gui_capable":false,"backend":"kvm"}\\n\' | sudo tee /var/lib/koryphaios/images/debian-13-genericcloud-amd64.kory.json';
  const tiny11Prompt =
    'Prepare a Tiny 11 VM image for Koryphaios on this machine. 1) Install qemu-kvm, qemu-utils and qemu-system-x86. 2) Place the Tiny 11 ISO or .qcow2 you already have into /var/lib/koryphaios/images (or ~/.koryphaios/images when not root) without renaming it. 3) Write a sidecar manifest next to the image named <image-basename>.kory.json containing {"display_name":"Tiny 11","base_os":"Windows 11","icon_id":"windows11","min_ram_mb":4096,"default_ram_mb":6144,"default_cpus":4,"gui_capable":true,"backend":"kvm"}. 4) Do not modify the base image. 5) Report the final image path and whether /dev/kvm exists.';

  onMount(() => {
    void computeNodesStore.load();
  });

  function isRemoteNode(node: ComputeNodeSummary | undefined): boolean {
    return Boolean(node && !node.is_local);
  }

  async function copyText(text: string, key: string): Promise<void> {
    copyError = '';
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(area);
        if (!ok) throw new Error('copy rejected');
      } catch {
        copyError = 'Copy failed. Select the text and copy it manually.';
        return;
      }
    }
    copiedKey = key;
    setTimeout(() => {
      if (copiedKey === key) copiedKey = '';
    }, 1800);
  }

  async function makeInvite(mode: 'command' | 'prompt'): Promise<void> {
    inviteBusy = true;
    inviteError = '';
    try {
      const created = await computeNodesStore.createInvite(inviteOs);
      invite = created;
      await copyText(mode === 'command' ? created.setup_command : created.agent_prompt, mode);
    } catch (error) {
      inviteError = error instanceof Error ? error.message : 'Could not create an invite';
    } finally {
      inviteBusy = false;
    }
  }

  async function pairDiscovered(node: DiscoveredNode): Promise<void> {
    if (!lanToken.trim()) {
      pairError = 'Enter the pairing token shown by the node banner first.';
      return;
    }
    pairBusyId = node.node_id;
    pairError = '';
    try {
      await computeNodesStore.pair({
        host: node.host,
        port: node.port,
        token: lanToken.trim(),
        name: node.name,
      });
      lanToken = '';
      addOpen = false;
    } catch (error) {
      pairError = error instanceof Error ? error.message : 'Pairing failed';
    } finally {
      pairBusyId = '';
    }
  }

  async function pairManual(): Promise<void> {
    if (!manualHost.trim()) {
      manualError = 'Enter the node host address.';
      return;
    }
    if (!manualToken.trim()) {
      manualError = 'Enter the pairing token.';
      return;
    }
    const port = Number(manualPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      manualError = 'Port must be between 1 and 65535.';
      return;
    }
    manualBusy = true;
    manualError = '';
    try {
      await computeNodesStore.pair({
        host: manualHost.trim(),
        port,
        token: manualToken.trim(),
        ...(manualName.trim() ? { name: manualName.trim() } : {}),
      });
      manualHost = '';
      manualToken = '';
      manualName = '';
      addOpen = false;
    } catch (error) {
      manualError = error instanceof Error ? error.message : 'Pairing failed';
    } finally {
      manualBusy = false;
    }
  }

  function selectNode(nodeId: string): void {
    computeNodesStore.selectedNodeId = nodeId;
    editingTargetId = '';
    editError = '';
    vmError = '';
    vmMessage = '';
  }

  function startEdit(node: ComputeNodeSummary, target: ComputeExecutionTarget): void {
    if (!isRemoteNode(node)) return;
    editingTargetId = target.id;
    editName = target.display_name;
    editIcon = resolveOsIconId(target.icon_id, target.os_family);
    editCpus = target.default_cpus;
    editRam = target.default_ram_mb;
    editError = '';
  }

  async function saveEdit(node: ComputeNodeSummary, target: ComputeExecutionTarget): Promise<void> {
    if (editBusy || !isRemoteNode(node)) return;
    editBusy = true;
    editError = '';
    try {
      await computeNodesStore.overrideTarget(node.id, target.id, {
        display_name: editName.trim() || target.display_name,
        icon_id: editIcon,
        default_cpus: editCpus,
        default_ram_mb: editRam,
      });
      editingTargetId = '';
    } catch (error) {
      editError = error instanceof Error ? error.message : 'Could not save target settings';
    } finally {
      editBusy = false;
    }
  }

  async function registerImage(): Promise<void> {
    if (!selectedNode || !isRemoteNode(selectedNode) || vmBusy) return;
    if (!vmPath.trim()) {
      vmError = 'Enter the absolute image path on the node.';
      return;
    }
    vmBusy = true;
    vmError = '';
    vmMessage = '';
    try {
      await computeNodesStore.registerImage(selectedNode.id, {
        path: vmPath.trim(),
        ...(vmName.trim() ? { display_name: vmName.trim() } : {}),
      });
      vmPath = '';
      vmName = '';
      vmMessage = 'Image registered on the node.';
    } catch (error) {
      vmError = error instanceof Error ? error.message : 'Could not register the image';
    } finally {
      vmBusy = false;
    }
  }

  async function removeSelectedNode(): Promise<void> {
    if (!selectedNode || !isRemoteNode(selectedNode) || removeBusy) return;
    removeBusy = true;
    try {
      await computeNodesStore.removeNode(selectedNode.id);
    } finally {
      removeBusy = false;
    }
  }

  function percent(part: number, total: number): number {
    if (!total || total <= 0) return 0;
    return Math.max(0, Math.min(100, (part / total) * 100));
  }

  function targetAvailabilityLabel(target: ComputeExecutionTarget): string {
    return target.available ? 'Available' : (target.unavailable_reason ?? 'Unavailable');
  }
</script>

<div class="compute-settings">
  <SettingsPage
    title="Compute nodes"
    {embedded}
    description="Pair another computer to register remote execution targets. Capacity is reservation accounting, not a promise of hard CPU or RAM limits for an agent."
    width="wide"
  >
    {#snippet actions()}
      {#if paired.length > 0}
        <button
          type="button"
          class="btn-primary"
          aria-expanded={addOpen}
          onclick={() => (addOpen = !addOpen)}
        >
          {#if addOpen}<X size={14} />{:else}<Plus size={14} />{/if}
          {addOpen ? 'Close' : 'Add compute node'}
        </button>
      {/if}
    {/snippet}

    {#if computeNodesStore.error}
      <p class="form-message error" role="alert">{computeNodesStore.error}</p>
    {/if}

    <!-- Empty / onboarding state -->
    {#if paired.length === 0}
      <section class="empty-card" data-testid="compute-empty-state">
        <div class="empty-head">
          <span class="icon-box large"><Server size={20} /></span>
          <div class="min-w-0">
            <h3>This Machine is ready with zero setup</h3>
            <p>
              Every new chat runs locally by default. Paired compute nodes are separate execution targets,
              not pooled CPU or RAM. Per-agent resource enforcement is not available yet.
            </p>
          </div>
        </div>
      </section>
    {/if}

    <!-- Add compute node flow -->
    {#if showOnboarding}
      <section class="panel" data-testid="compute-add-flow">
        <header class="panel-head">
          <div>
            <h3>Add a compute node</h3>
            <p>Install the small <code>koryphaios-node</code> daemon on the second machine, then pair it.</p>
          </div>
        </header>

        <div class="add-grid">
          <!-- Discovered on LAN -->
          <div class="card">
            <div class="card-head">
              <h4><Wifi size={14} /> LAN discovery</h4>
              <button
                type="button"
                class="btn-secondary small"
                disabled={computeNodesStore.discovering}
                onclick={() => void computeNodesStore.discover()}
              >
                <RefreshCw size={13} class={computeNodesStore.discovering ? 'spin' : ''} />
                {computeNodesStore.discovering ? 'Scanning…' : 'Scan LAN'}
              </button>
            </div>
            <label class="field">
              <span>Pairing token from the node banner</span>
              <input
                type="text"
                bind:value={lanToken}
                placeholder="One-time token printed by koryphaios-node"
                autocomplete="off"
                spellcheck="false"
              />
            </label>
            {#if computeNodesStore.discovered.length > 0}
              <ul class="row-list">
                {#each computeNodesStore.discovered as node (node.node_id)}
                  <li class="discovered-row">
                    <span class="icon-box"><Server size={16} /></span>
                    <span class="grow">
                      <span class="row-title truncate" title={node.name}>{node.name}</span>
                      <span class="row-meta truncate">{node.host}:{node.port}{node.os ? ` · ${node.os}` : ''}</span>
                    </span>
                    <button
                      type="button"
                      class="btn-secondary small"
                      disabled={pairBusyId === node.node_id}
                      onclick={() => void pairDiscovered(node)}
                    >
                      {pairBusyId === node.node_id ? 'Pairing…' : 'Pair'}
                    </button>
                  </li>
                {/each}
              </ul>
            {:else if computeNodesStore.discoverError}
              <p class="form-message error" role="alert">{computeNodesStore.discoverError}</p>
            {:else}
              <p class="hint">Scan finds nodes advertising on this LAN over mDNS.</p>
            {/if}
            {#if pairError}
              <p class="form-message error" role="alert">{pairError}</p>
            {/if}
          </div>

          <!-- Copy install & pair command -->
          <div class="card">
            <div class="card-head">
              <h4><Copy size={14} /> Install &amp; pair command</h4>
              <div class="inline-select">
                <span class="sr-only">Target OS for setup command</span>
                <KorySelect
                  id="invite-os"
                  label="Target OS"
                  value={inviteOs}
                  options={[
                    { value: 'linux', label: 'Linux', description: 'Host-specific cgroup / KVM detection' },
                    { value: 'macos', label: 'macOS', description: 'Host processes; no hard quota' },
                    { value: 'windows', label: 'Windows', description: 'Host processes; no hard quota' },
                  ]}
                  compact
                  onchange={(value) => (inviteOs = value as SetupOs)}
                >
                  {#snippet leading(option)}
                    <OsIcon iconId={option?.value === 'windows' ? 'windows11' : option?.value ?? 'linux'} size={16} />
                  {/snippet}
                </KorySelect>
              </div>
            </div>
            <div class="button-row">
              <button
                type="button"
                class="btn-primary"
                disabled={inviteBusy}
                onclick={() => void makeInvite('command')}
              >
                {#if copiedKey === 'command'}<Check size={14} /> Copied{:else}<Copy size={14} /> Copy install &amp; pair command{/if}
              </button>
              <button
                type="button"
                class="btn-secondary"
                disabled={inviteBusy}
                onclick={() => void makeInvite('prompt')}
              >
                {#if copiedKey === 'prompt'}<Check size={14} /> Copied{:else}<Copy size={14} /> Copy agent setup prompt{/if}
              </button>
            </div>
            {#if inviteError}
              <p class="form-message error" role="alert">{inviteError}</p>
            {/if}
            {#if copyError}
              <p class="form-message error" role="alert">{copyError}</p>
            {/if}
            {#if invite}
              <div class="command-block" data-testid="compute-invite-command">
                <span class="command-label">One-time invite · expires {new Date(invite.expires_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                <code>{invite.setup_command}</code>
              </div>
            {:else}
              <p class="hint">
                Creates a 15-minute one-time invite and copies a self-contained command for the second
                machine. Bun and Git are required. Linux distro icons are identification, not a tested
                installation-support list. Controller, systemd and KVM availability depend on the machine.
              </p>
            {/if}
          </div>

          <!-- Manual fallback -->
          <div class="card">
            <div class="card-head">
              <h4>Manual host:port + token</h4>
            </div>
            <div class="manual-grid">
              <label class="field grow-2">
                <span>Host</span>
                <input type="text" bind:value={manualHost} placeholder="192.168.1.50" spellcheck="false" />
              </label>
              <label class="field port-field">
                <span>Port</span>
                <input type="text" bind:value={manualPort} inputmode="numeric" placeholder="7777" />
              </label>
            </div>
            <label class="field">
              <span>Pairing token</span>
              <input type="password" bind:value={manualToken} placeholder="One-time pairing token" autocomplete="off" spellcheck="false" />
            </label>
            <label class="field">
              <span>Display name (optional)</span>
              <input type="text" bind:value={manualName} placeholder="ROG G713PV" />
            </label>
            <button type="button" class="btn-secondary" disabled={manualBusy} onclick={() => void pairManual()}>
              {manualBusy ? 'Pairing…' : 'Pair this node'}
            </button>
            {#if manualError}
              <p class="form-message error" role="alert">{manualError}</p>
            {/if}
          </div>
        </div>
      </section>
    {/if}

    <!-- Paired node management -->
    {#if !showOnboarding && nodes.length > 0}
      <section class="nodes-layout" data-testid="compute-nodes-layout">
        <aside class="node-list" aria-label="Compute nodes">
          {#each nodes as node (node.id)}
            {@const status = computeStatus(node)}
            <button
              type="button"
              class="node-list-row"
              aria-pressed={selectedNode?.id === node.id}
              onclick={() => selectNode(node.id)}
            >
              <SidebarIdentityIcon target={computeTarget(node)} size={20} />
              <span class="grow">
                <span class="row-title" title={node.name}>
                  <MachineName name={computeTarget(node).identity.name} {status} />
                </span>
                <span class="row-meta truncate">
                  {node.is_local ? 'Local · zero setup' : status === 'online' ? `${node.host}:${node.port}` : machineStatusLabels[status]}
                </span>
              </span>
            </button>
          {/each}
        </aside>

        <div class="node-detail" data-testid="compute-node-detail">
          {#if selectedNode}
            <header class="detail-head">
              <span class="icon-box large">
                <SidebarIdentityIcon target={computeTarget(selectedNode)} size={20} />
              </span>
              <div class="grow min-w-0">
                <h3 class="truncate" title={selectedNode.name}>{selectedNode.name}</h3>
                <p class="truncate">
                  {selectedNode.manifest?.host_os_name ?? 'Status unknown'}
                  {#if !selectedNode.is_local} · {selectedNode.host}:{selectedNode.port}{/if}
                  {#if selectedNode.manifest}
                    · {selectedNode.manifest.kvm?.available ? 'KVM detected' : 'KVM not detected'}
                  {/if}
                </p>
              </div>
              <button
                type="button"
                class="btn-secondary small"
                disabled={computeNodesStore.loading}
                onclick={() => void computeNodesStore.load()}
              >
                <RefreshCw size={13} class={computeNodesStore.loading ? 'spin' : ''} /> Refresh
              </button>
              {#if isRemoteNode(selectedNode)}
                <button
                  type="button"
                  class="btn-secondary small danger"
                  disabled={removeBusy}
                  onclick={() => void removeSelectedNode()}
                >
                  <Trash2 size={13} /> Remove
                </button>
              {/if}
            </header>

            {#if selectedNode.authentication_required}
              <p class="form-message warning" role="status">
                Sign-in required. Pair this machine again to restore access.
              </p>
            {:else if selectedNode.online === false}
              <p class="form-message warning" role="status">
                Node is offline{selectedNode.error ? `: ${selectedNode.error}` : ''}. Showing the last known
                targets; spawn actions are disabled.
              </p>
            {/if}

            <!-- Capacity bar -->
            {#if capacity}
              <div class="capacity-block" data-testid="compute-capacity">
                <div class="capacity-head">
                  <h4>{selectedNode.is_local ? 'Estimated host capacity' : 'CPU &amp; RAM reservation ledger'}</h4>
                  <span class="row-meta">
                    {capacity.available.cpus} CPUs · {Math.round(capacity.available.ram_mb / 102.4) / 10} GB allocatable
                  </span>
                </div>
                <p class="hint">{selectedNode.is_local
                  ? 'Estimated from host totals; local agent consumption and current free memory are not measured here.'
                  : 'Reported by the node’s reservation ledger. These amounts are not measured CPU usage, OS free RAM, or enforced per-agent limits.'}</p>
                <div class="capacity-bars">
                  <div class="capacity-bar-group">
                    <span class="bar-label">CPU · {capacity.total.cpus} logical</span>
                    <div class="bar" role="img" aria-label={`CPU reserved ${capacity.reserved.cpus}, allocated ${capacity.allocated.cpus}, allocatable ${capacity.available.cpus}`}>
                      <span class="seg reserved" style="width: {percent(capacity.reserved.cpus, capacity.total.cpus)}%"></span>
                      <span class="seg allocated" style="width: {percent(capacity.allocated.cpus, capacity.total.cpus)}%"></span>
                      <span class="seg free" style="width: {percent(capacity.available.cpus, capacity.total.cpus)}%"></span>
                    </div>
                  </div>
                  <div class="capacity-bar-group">
                    <span class="bar-label">RAM · {Math.round(capacity.total.ram_mb / 102.4) / 10} GB</span>
                    <div class="bar" role="img" aria-label={`RAM reserved ${capacity.reserved.ram_mb} MB, allocated ${capacity.allocated.ram_mb} MB, allocatable ${capacity.available.ram_mb} MB`}>
                      <span class="seg reserved" style="width: {percent(capacity.reserved.ram_mb, capacity.total.ram_mb)}%"></span>
                      <span class="seg allocated" style="width: {percent(capacity.allocated.ram_mb, capacity.total.ram_mb)}%"></span>
                      <span class="seg free" style="width: {percent(capacity.available.ram_mb, capacity.total.ram_mb)}%"></span>
                    </div>
                  </div>
                </div>
                <div class="capacity-legend">
                  <span><i class="dot reserved"></i>Host reserve {capacity.reserved.cpus} CPUs · {capacity.reserved.ram_mb} MB</span>
                  <span><i class="dot allocated"></i>Allocated {capacity.allocated.cpus} CPUs · {capacity.allocated.ram_mb} MB</span>
                  <span><i class="dot free"></i>Unreserved {capacity.available.cpus} CPUs · {capacity.available.ram_mb} MB</span>
                  <span class="legend-total">Total {capacity.total.cpus} CPUs · {capacity.total.ram_mb} MB</span>
                </div>
              </div>
            {:else}
              <p class="hint">Capacity is unavailable until this node reconnects.</p>
            {/if}

            <!-- Targets -->
            <div class="targets-block">
              <div class="capacity-head">
                <h4>Execution targets</h4>
                <span class="row-meta">{targets.length} detected</span>
              </div>
              {#if targets.length === 0}
                <p class="hint">No OS targets reported yet. Scan or refresh the node.</p>
              {/if}
              <ul class="target-list" data-testid="compute-target-list">
                {#each targets as target (target.id)}
                  <li class="target-card">
                    <div class="target-row">
                      <span class="icon-box">
                        <OsIcon iconId={target.icon_id} osFamily={target.os_family} size={18} />
                      </span>
                      <div class="grow min-w-0">
                        <div class="target-title-line">
                          <span class="row-title truncate" title={target.display_name}>{target.display_name}</span>
                          <span class="badge isolation-{target.isolation}">{isolationLabel(target.isolation)}</span>
                          {#if !target.available}
                            <span class="badge unavailable">Unavailable</span>
                          {/if}
                        </div>
                        <span class="row-meta truncate" title={target.base_os}>{target.base_os}</span>
                        <span
                          class="row-meta truncate"
                          title={target.image_path
                            ? `${target.default_cpus} CPUs · ${target.default_ram_mb} MB RAM default · ${target.image_path}`
                            : `${target.default_cpus} CPUs · ${target.default_ram_mb} MB RAM default`}
                        >
                          {target.default_cpus} CPUs · {target.default_ram_mb} MB RAM default{#if target.image_path}
                            · {target.image_path}{/if}
                        </span>
                        {#if !target.available}
                          <p class="target-reason">{targetAvailabilityLabel(target)}</p>
                        {:else}
                          <p class="hint">{target.isolation === 'host-process'
                            ? 'Reservation only. Host processes are not hard-limited.'
                            : target.isolation === 'host-cgroup'
                              ? 'Per-command quota support is detected, not verified as a shared machine limit.'
                              : 'VM image target; guest agent execution is not available.'}</p>
                        {/if}
                      </div>
                      {#if isRemoteNode(selectedNode) && !target.image_path && target.source === 'host'}
                        <span class="row-meta target-source">Host OS</span>
                      {:else if target.source === 'sidecar' || target.source === 'heuristic'}
                        <span class="row-meta target-source">
                          {target.source === 'sidecar' ? '.kory.json' : 'Detected'}
                        </span>
                      {/if}
                      {#if isRemoteNode(selectedNode)}
                        <button
                          type="button"
                          class="btn-secondary small"
                          aria-expanded={editingTargetId === target.id}
                          onclick={() =>
                            editingTargetId === target.id
                              ? (editingTargetId = '')
                              : startEdit(selectedNode, target)}
                        >
                          Edit
                        </button>
                      {/if}
                    </div>

                    {#if editingTargetId === target.id}
                      <div class="target-editor" data-testid="target-editor">
                        <label class="field grow">
                          <span>Display name</span>
                          <input
                            type="text"
                            bind:value={editName}
                            maxlength="80"
                            disabled={editBusy}
                          />
                        </label>
                        <div class="field icon-field">
                          <span>Icon</span>
                          <KorySelect
                            id={`target-icon-${target.id}`}
                            label="Target icon"
                            value={editIcon}
                            options={iconOptions}
                            compact
                            disabled={editBusy}
                            onchange={(value) => (editIcon = value as OsIconId)}
                          />
                        </div>
                        <div class="field stepper-field">
                          <span>Default CPUs</span>
                          <NumberStepper
                            label="Default CPUs"
                            value={editCpus}
                            min={1}
                            max={64}
                            step={1}
                            compact
                            disabled={editBusy}
                            onchange={(value) => (editCpus = value)}
                          />
                        </div>
                        <div class="field stepper-field">
                          <span>Default RAM (MB)</span>
                          <NumberStepper
                            label="Default RAM"
                            value={editRam}
                            min={256}
                            max={262144}
                            step={512}
                            compact
                            disabled={editBusy}
                            onchange={(value) => (editRam = value)}
                          />
                        </div>
                        <div class="editor-actions">
                          <button
                            type="button"
                            class="btn-primary small"
                            disabled={editBusy}
                            onclick={() => void saveEdit(selectedNode, target)}
                          >
                            {editBusy ? 'Saving…' : 'Save'}
                          </button>
                          <button
                            type="button"
                            class="btn-secondary small"
                            disabled={editBusy}
                            onclick={() => (editingTargetId = '')}
                          >
                            Cancel
                          </button>
                        </div>
                        {#if editError}
                          <p class="form-message error" role="alert">{editError}</p>
                        {/if}
                      </div>
                    {/if}
                  </li>
                {/each}
              </ul>
            </div>

            <!-- Add VM image drawer -->
            {#if isRemoteNode(selectedNode)}
              <div class="vm-block">
                <button
                  type="button"
                  class="btn-secondary"
                  aria-expanded={vmDrawerOpen}
                  onclick={() => (vmDrawerOpen = !vmDrawerOpen)}
                >
                  <Plus size={14} /> Add VM image
                </button>
                {#if vmDrawerOpen}
                  <div class="vm-drawer" data-testid="vm-image-drawer">
                    <header>
                      <h4>Add a VM image</h4>
                      <p>VM image targets require usable Linux KVM and QEMU. The node creates copy-on-write overlays; launching an agent inside the guest is not supported yet.</p>
                    </header>
                    <div class="manual-grid">
                      <label class="field grow-2">
                        <span>Local path on the node</span>
                        <input
                          type="text"
                          bind:value={vmPath}
                          placeholder="/var/lib/koryphaios/images/debian-13.qcow2"
                          spellcheck="false"
                        />
                      </label>
                      <label class="field">
                        <span>Display name (optional)</span>
                        <input type="text" bind:value={vmName} placeholder="Debian 13" />
                      </label>
                    </div>
                    <button
                      type="button"
                      class="btn-primary small"
                      disabled={vmBusy}
                      onclick={() => void registerImage()}
                    >
                      {vmBusy ? 'Registering…' : 'Register image'}
                    </button>
                    {#if vmError}<p class="form-message error" role="alert">{vmError}</p>{/if}
                    {#if vmMessage}<p class="form-message success" role="status">{vmMessage}</p>{/if}

                    <div class="prepare-list">
                      <div class="prepare-card">
                        <div class="card-head">
                          <h4>Prepare Debian 13</h4>
                          <button
                            type="button"
                            class="btn-secondary small"
                            onclick={() => void copyText(debian13Command, 'debian-command')}
                          >
                            {#if copiedKey === 'debian-command'}<Check size={13} /> Copied{:else}<Copy size={13} />{/if}
                            Copy command
                          </button>
                        </div>
                        <code class="prepare-code">{debian13Command}</code>
                      </div>
                      <div class="prepare-card">
                        <div class="card-head">
                          <h4>Prepare Tiny 11</h4>
                          <button
                            type="button"
                            class="btn-secondary small"
                            onclick={() => void copyText(tiny11Prompt, 'tiny11-prompt')}
                          >
                            {#if copiedKey === 'tiny11-prompt'}<Check size={13} /> Copied{:else}<Copy size={13} />{/if}
                            Copy agent prompt
                          </button>
                        </div>
                        <p class="prepare-text">{tiny11Prompt}</p>
                      </div>
                    </div>
                  </div>
                {/if}
              </div>
            {/if}
          {/if}
        </div>
      </section>
    {/if}

    <!-- Local only state: still show This Machine detail below onboarding when empty -->
    {#if paired.length === 0 && localNode?.manifest}
      <section class="capacity-block local-capacity" data-testid="compute-local-capacity">
        <div class="capacity-head">
          <h4>This Machine estimated capacity</h4>
          <span class="row-meta">
            {localNode.manifest.host_os_name} · {localNode.manifest.capacity.available.cpus} CPUs · {Math.round(localNode.manifest.capacity.available.ram_mb / 102.4) / 10} GB allocatable
          </span>
        </div>
        <div class="capacity-legend">
          <span><i class="dot reserved"></i>Host reserve {localNode.manifest.capacity.reserved.cpus} CPUs · {localNode.manifest.capacity.reserved.ram_mb} MB</span>
          <span><i class="dot allocated"></i>Allocated {localNode.manifest.capacity.allocated.cpus} CPUs · {localNode.manifest.capacity.allocated.ram_mb} MB</span>
          <span><i class="dot free"></i>Unreserved {localNode.manifest.capacity.available.cpus} CPUs · {localNode.manifest.capacity.available.ram_mb} MB</span>
        </div>
        <p class="hint">
          Local chats stay local. This is an estimate from host totals; current resource use and hard per-agent quotas are not tracked here. Paired nodes report separate reservation ledgers.
        </p>
      </section>
    {/if}
  </SettingsPage>
</div>

<style>
  .compute-settings {
    --row-gap: var(--space-3);
    container-type: inline-size;
    min-width: 0;
  }
  .btn-primary,
  .btn-secondary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: var(--space-2);
    min-height: var(--size-button-height-md);
    padding: 0 var(--space-3);
    border-radius: var(--radius-md);
    font-size: var(--text-sm);
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
    transition: background-color var(--duration-fast), border-color var(--duration-fast), opacity var(--duration-fast);
  }
  .btn-primary {
    background: var(--color-accent);
    color: var(--color-on-accent);
    border: 1px solid transparent;
  }
  .btn-primary:hover:not(:disabled) { background: var(--color-accent-hover); }
  .btn-secondary {
    background: var(--color-surface-2);
    color: var(--color-text-secondary);
    border: 1px solid var(--color-border);
  }
  .btn-secondary:hover:not(:disabled) {
    color: var(--color-text-primary);
    border-color: var(--color-border-bright);
  }
  .btn-secondary.danger:hover:not(:disabled) { color: var(--color-error); border-color: var(--color-error); }
  .small { min-height: var(--size-button-height-sm); padding: 0 var(--space-2); font-size: var(--text-xs); }
  .btn-primary:disabled,
  .btn-secondary:disabled { opacity: 0.5; cursor: not-allowed; }
  .spin { animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }

  .grow { flex: 1 1 0; min-width: 0; }
  .grow-2 { flex: 2 1 0; min-width: 0; }
  .min-w-0 { min-width: 0; }
  .truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .icon-box {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--size-5);
    height: var(--size-5);
    flex-shrink: 0;
    color: var(--color-text-secondary);
  }
  .icon-box.large {
    width: var(--size-10);
    height: var(--size-10);
    border-radius: var(--radius-md);
    background: var(--color-surface-2);
    color: var(--color-accent);
  }
  code { font-family: var(--font-mono); font-size: var(--text-xs); }

  .empty-card,
  .panel,
  .card,
  .capacity-block,
  .target-card,
  .vm-drawer,
  .prepare-card,
  .node-list,
  .node-detail {
    border: 1px solid var(--color-border);
    border-radius: var(--radius-lg);
    background: var(--color-surface-2);
  }
  .empty-card { padding: var(--space-4); }
  .empty-head { display: flex; align-items: flex-start; gap: var(--space-3); }
  .empty-head h3 { margin: 0; font-size: var(--text-base); font-weight: 600; color: var(--color-text-primary); }
  .empty-head p { margin: var(--space-1) 0 0; font-size: var(--text-sm); line-height: var(--leading-relaxed); color: var(--color-text-muted); }

  .panel { display: flex; flex-direction: column; gap: var(--space-4); padding: var(--space-4); min-width: 0; }
  .panel-head h3 { margin: 0; font-size: var(--text-base); font-weight: 600; color: var(--color-text-primary); }
  .panel-head p { margin: var(--space-1) 0 0; font-size: var(--text-sm); color: var(--color-text-muted); }
  .add-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: var(--space-4); align-items: start; }
  .card { display: flex; flex-direction: column; gap: var(--space-4); min-width: 0; padding: var(--space-4); background: var(--color-surface-1); }
  .card > .btn-secondary,
  .vm-drawer > .btn-primary { align-self: flex-start; }
  .card-head,
  .capacity-head,
  .detail-head,
  .target-row {
    display: flex;
    align-items: center;
    gap: var(--space-3);
  }
  .card-head { justify-content: space-between; flex-wrap: wrap; column-gap: var(--space-2); }
  .card-head h4,
  .capacity-head h4,
  .vm-drawer h4 {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    flex-shrink: 0;
    margin: 0;
    font-size: var(--text-sm);
    font-weight: 600;
    white-space: nowrap;
    color: var(--color-text-primary);
  }
  .capacity-head { justify-content: space-between; margin-bottom: var(--space-3); }

  .field { display: flex; flex-direction: column; gap: var(--space-2); min-width: 0; }
  .field > span { font-size: var(--text-xs); font-weight: 500; color: var(--color-text-secondary); }
  .field input {
    min-height: var(--size-input-height-md);
    width: 100%;
    padding: 0 var(--space-3);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    background: var(--color-surface-0);
    color: var(--color-text-primary);
    font-size: var(--text-sm);
    outline: none;
  }
  .field input:focus { border-color: var(--color-accent); }
  .inline-select { width: 132px; }
  .inline-select :global(button) { min-height: var(--size-button-height-sm) !important; }

  .manual-grid { display: flex; gap: var(--space-3); align-items: flex-end; }
  .port-field { width: 88px; flex: 0 0 88px; }

  .button-row { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  .hint { margin: 0; font-size: var(--text-xs); line-height: var(--leading-relaxed); color: var(--color-text-muted); }
  .form-message {
    margin: 0;
    margin-top: var(--space-2);
    font-size: var(--text-xs);
    line-height: var(--leading-relaxed);
  }
  .form-message.error { color: var(--color-error); }
  .form-message.warning { color: var(--color-warning); }
  .form-message.success { color: var(--color-success); }

  .command-block {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    padding: var(--space-3);
    border-radius: var(--radius-md);
    background: var(--color-surface-0);
    border: 1px solid var(--color-border);
  }
  .command-label { font-size: var(--text-xs); color: var(--color-text-muted); }
  .command-block code { overflow-wrap: anywhere; white-space: pre-wrap; color: var(--color-text-secondary); line-height: var(--leading-relaxed); }

  .row-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-1); }
  .discovered-row {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-2);
    border-radius: var(--radius-md);
    background: var(--color-surface-2);
  }
  .row-title { display: block; font-size: var(--text-xs); font-weight: 600; color: var(--color-text-primary); }
  .row-meta { display: block; font-size: var(--text-xs); color: var(--color-text-muted); line-height: var(--leading-snug); }
  .discovered-row > .grow,
  .node-list-row > .grow,
  .target-row > .grow {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    min-width: 0;
  }

  .nodes-layout { display: grid; grid-template-columns: minmax(200px, 240px) minmax(0, 1fr); gap: var(--space-4); align-items: start; }
  .node-list { display: flex; flex-direction: column; gap: var(--space-1); padding: var(--space-2); background: var(--color-surface-1); }
  .node-list-row {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    min-height: var(--size-10);
    padding: var(--space-2) var(--space-2);
    border-radius: var(--radius-md);
    text-align: left;
    color: var(--color-text-secondary);
  }
  .node-list-row:hover { background: var(--color-surface-2); }
  .node-list-row[aria-pressed='true'] { background: var(--color-surface-3); color: var(--color-text-primary); }

  .node-detail { display: flex; flex-direction: column; gap: var(--space-4); padding: var(--space-4); min-width: 0; }
  .detail-head h3 { margin: 0; font-size: var(--text-lg); font-weight: 600; color: var(--color-text-primary); }
  .detail-head p { margin: var(--space-1) 0 0; font-size: var(--text-xs); color: var(--color-text-muted); }

  .capacity-block { padding: var(--space-4); background: var(--color-surface-1); }
  .capacity-bars { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: var(--space-4); }
  .capacity-bar-group { display: flex; flex-direction: column; gap: var(--space-2); }
  .bar-label { font-size: var(--text-xs); font-weight: 500; color: var(--color-text-secondary); }
  .bar { display: flex; height: var(--size-2); width: 100%; overflow: hidden; border-radius: var(--radius-full); background: var(--color-surface-3); }
  .seg { display: block; height: 100%; }
  .seg.reserved { background: var(--color-surface-4); }
  .seg.allocated { background: var(--color-accent); }
  .seg.free { background: var(--color-success); opacity: 0.65; }
  .capacity-legend {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2) var(--space-4);
    margin-top: var(--space-3);
    font-size: var(--text-xs);
    color: var(--color-text-secondary);
  }
  .capacity-legend span { display: inline-flex; align-items: center; gap: var(--space-2); }
  .capacity-legend .legend-total { margin-left: auto; color: var(--color-text-muted); }
  .dot { display: inline-block; width: var(--space-2); height: var(--space-2); border-radius: var(--radius-full); }
  .dot.reserved { background: var(--color-surface-4); border: 1px solid var(--color-border); }
  .dot.allocated { background: var(--color-accent); }
  .dot.free { background: var(--color-success); opacity: 0.65; }
  .local-capacity { gap: var(--space-2); }

  .targets-block { display: flex; flex-direction: column; }
  .target-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-3); }
  .target-card { display: flex; flex-direction: column; gap: var(--space-3); padding: var(--space-3); background: var(--color-surface-1); }
  .target-title-line { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); min-width: 0; }
  .target-source { flex-shrink: 0; }
  .target-reason { margin: var(--space-1) 0 0; font-size: var(--text-xs); line-height: var(--leading-relaxed); color: var(--color-warning); }
  .badge {
    display: inline-flex;
    align-items: center;
    height: var(--size-5);
    padding: 0 var(--space-2);
    border-radius: var(--radius-full);
    font-size: var(--text-xs);
    font-weight: 600;
    white-space: nowrap;
    border: 1px solid var(--color-border);
    background: var(--color-surface-2);
    color: var(--color-text-secondary);
  }
  .badge.isolation-kvm-vm { color: var(--color-info); border-color: color-mix(in srgb, var(--color-info) 40%, transparent); background: var(--color-info-bg); }
  .badge.isolation-host-cgroup { color: var(--color-accent); border-color: color-mix(in srgb, var(--color-accent) 40%, transparent); }
  .badge.unavailable { color: var(--color-warning); border-color: color-mix(in srgb, var(--color-warning) 40%, transparent); background: var(--color-warning-bg); }

  .target-editor {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
    gap: var(--space-3);
    align-items: end;
    padding: var(--space-3);
    border-top: 1px solid var(--color-border);
  }
  .editor-actions { display: flex; align-items: center; gap: var(--space-2); }
  .target-editor .form-message { grid-column: 1 / -1; }

  .vm-block { display: flex; flex-direction: column; gap: var(--space-3); border-top: 1px solid var(--color-border); padding-top: var(--space-4); }
  .vm-drawer { display: flex; flex-direction: column; gap: var(--space-3); padding: var(--space-4); background: var(--color-surface-1); }
  .vm-drawer header p { margin: var(--space-1) 0 0; font-size: var(--text-xs); line-height: var(--leading-relaxed); color: var(--color-text-muted); }
  .prepare-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: var(--space-3); }
  .prepare-card { display: flex; flex-direction: column; gap: var(--space-2); padding: var(--space-3); background: var(--color-surface-2); }
  .prepare-code { overflow-wrap: anywhere; white-space: pre-wrap; color: var(--color-text-secondary); line-height: var(--leading-relaxed); }
  .prepare-text { margin: 0; font-size: var(--text-xs); line-height: var(--leading-relaxed); color: var(--color-text-secondary); }

  @container (max-width: 820px) {
    .compute-settings .nodes-layout { grid-template-columns: minmax(0, 1fr); }
    .compute-settings .node-list {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: var(--space-2);
    }
    .compute-settings .node-list-row { min-height: var(--size-10); }
  }
</style>
