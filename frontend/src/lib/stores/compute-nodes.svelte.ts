import type {
  ComputeNodeSummary,
  DiscoveredNode,
  ComputeExecutionTarget,
  MachineRecord,
  NodeInvite,
  TargetSidecar,
} from '@koryphaios/shared';
import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';

export interface ComputeTargetSelection {
  nodeId: string;
  targetId: string;
}

export interface ComputeAllocation {
  cpus: number;
  ramMb: number;
  gui: boolean;
  workspaceMode: 'repo-synced' | 'scratch';
}

type ApiEnvelope<T> = { ok?: boolean; data?: T; error?: string };

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await apiFetch(apiUrl(path), init);
  const body = await parseJsonResponse<ApiEnvelope<T>>(response);
  if (!response.ok || body.ok === false || body.data === undefined) {
    throw new Error(body.error || `Request failed (${response.status})`);
  }
  return body.data;
}

const LOCAL_NODE_ID = 'local';
const LOCAL_TARGET_ID = 'local:host';

class ComputeNodesStore {
  private loadGeneration = 0;
  nodes = $state<ComputeNodeSummary[]>([]);
  loaded = $state(false);
  loading = $state(false);
  error = $state('');
  discovered = $state<DiscoveredNode[]>([]);
  discovering = $state(false);
  discoverError = $state('');

  selectedNodeId = $state(LOCAL_NODE_ID);
  selectedTarget = $state<ComputeTargetSelection>({
    nodeId: LOCAL_NODE_ID,
    targetId: LOCAL_TARGET_ID,
  });
  allocation = $state<ComputeAllocation>({
    cpus: 2,
    ramMb: 2048,
    gui: false,
    workspaceMode: 'repo-synced',
  });

  machines = $state<MachineRecord[]>([]);
  activeMachine = $state<MachineRecord | null>(null);
  spawning = $state(false);
  spawnError = $state('');
  stopping = $state(false);

  localNode(): ComputeNodeSummary | undefined {
    return this.nodes.find((node) => node.is_local);
  }

  pairedNodes(): ComputeNodeSummary[] {
    return this.nodes.filter((node) => !node.is_local);
  }

  nodeById(nodeId: string): ComputeNodeSummary | undefined {
    return this.nodes.find((node) => node.id === nodeId);
  }

  /** The active target the next chat will use, or undefined while loading. */
  activeTarget(): ComputeExecutionTarget | undefined {
    const node = this.nodeById(this.selectedTarget.nodeId);
    return node?.manifest?.targets.find((entry) => entry.id === this.selectedTarget.targetId);
  }

  activeNode(): ComputeNodeSummary | undefined {
    return this.nodeById(this.selectedTarget.nodeId);
  }

  isRemoteSelected(): boolean {
    return this.selectedTarget.nodeId !== LOCAL_NODE_ID;
  }

  activeMachineInfo(): {
    machine: MachineRecord;
    nodeName: string;
    target?: ComputeExecutionTarget;
  } | null {
    const machine = this.activeMachine;
    if (!machine) return null;
    const node = this.nodeById(machine.node_id);
    const target = node?.manifest?.targets.find((entry) => entry.id === machine.target_id);
    return {
      machine,
      nodeName: node?.name ?? machine.node_id,
      ...(target ? { target } : {}),
    };
  }

  async load(): Promise<void> {
    // A background poll must not undo a newer pairing or removal.
    const generation = ++this.loadGeneration;
    this.loading = true;
    this.error = '';
    try {
      const data = await requestJson<{ nodes: ComputeNodeSummary[] }>('/api/compute-nodes');
      if (generation !== this.loadGeneration) return;
      this.nodes = data.nodes ?? [];
      this.loaded = true;
      // Keep the selected target alive; fall back to This Machine if it vanished.
      const stillThere = this.nodes.some(
        (node) =>
          node.id === this.selectedTarget.nodeId &&
          node.manifest?.targets.some((target) => target.id === this.selectedTarget.targetId),
      );
      if (!stillThere) {
        this.selectedTarget = { nodeId: LOCAL_NODE_ID, targetId: LOCAL_TARGET_ID };
      }
      if (
        this.selectedNodeId !== LOCAL_NODE_ID &&
        !this.nodes.some((node) => node.id === this.selectedNodeId)
      ) {
        this.selectedNodeId = LOCAL_NODE_ID;
      }
    } catch (error) {
      if (generation === this.loadGeneration)
        this.error = error instanceof Error ? error.message : 'Could not load compute nodes';
    } finally {
      if (generation === this.loadGeneration) this.loading = false;
    }
  }

  async discover(timeoutMs = 1500): Promise<void> {
    this.discovering = true;
    this.discoverError = '';
    try {
      const data = await requestJson<{ nodes: DiscoveredNode[] }>('/api/compute-nodes/discover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timeout_ms: timeoutMs }),
      });
      this.discovered = data.nodes ?? [];
    } catch (error) {
      this.discoverError = error instanceof Error ? error.message : 'LAN scan failed';
    } finally {
      this.discovering = false;
    }
  }

  async createInvite(targetOs: 'linux' | 'macos' | 'windows' = 'linux'): Promise<NodeInvite> {
    return requestJson<NodeInvite>('/api/compute-nodes/invite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target_os: targetOs }),
    });
  }

  async pair(input: {
    host: string;
    port?: number;
    token: string;
    name?: string;
  }): Promise<ComputeNodeSummary> {
    const node = await requestJson<ComputeNodeSummary>('/api/compute-nodes/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        host: input.host,
        port: input.port ?? 7777,
        token: input.token,
        ...(input.name ? { name: input.name } : {}),
      }),
    });
    await this.load();
    this.selectedNodeId = node.id;
    return node;
  }

  async removeNode(nodeId: string): Promise<void> {
    await requestJson<{ removed: string }>(`/api/compute-nodes/${encodeURIComponent(nodeId)}`, {
      method: 'DELETE',
    });
    if (this.selectedNodeId === nodeId) this.selectedNodeId = LOCAL_NODE_ID;
    await this.load();
  }

  async inspect(nodeId: string): Promise<{
    node: ComputeNodeSummary;
    manifest: ComputeNodeSummary['manifest'];
  }> {
    return requestJson(`/api/compute-nodes/${encodeURIComponent(nodeId)}/inspect`);
  }

  async overrideTarget(nodeId: string, targetId: string, patch: TargetSidecar): Promise<void> {
    await requestJson(
      `/api/compute-nodes/${encodeURIComponent(nodeId)}/targets/${encodeURIComponent(targetId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      },
    );
    await this.load();
  }

  async registerImage(
    nodeId: string,
    input: { path: string; display_name?: string; icon_id?: string; base_os?: string },
  ): Promise<void> {
    await requestJson(`/api/compute-nodes/${encodeURIComponent(nodeId)}/images`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    await this.load();
  }

  selectTarget(selection: ComputeTargetSelection): void {
    this.selectedTarget = selection;
    this.spawnError = '';
    const node = this.nodeById(selection.nodeId);
    const target = node?.manifest?.targets.find((entry) => entry.id === selection.targetId);
    if (!target || selection.nodeId === LOCAL_NODE_ID) {
      this.allocation = {
        ...this.allocation,
        cpus: target?.default_cpus ?? this.allocation.cpus,
        ramMb: target?.default_ram_mb ?? this.allocation.ramMb,
      };
      return;
    }
    const available = node?.manifest?.capacity?.available;
    const maxCpus = Math.max(1, available?.cpus ?? target.default_cpus);
    const maxRam = Math.max(target.min_ram_mb, available?.ram_mb ?? target.default_ram_mb);
    this.allocation = {
      ...this.allocation,
      cpus: Math.min(maxCpus, Math.max(1, target.default_cpus)),
      ramMb: Math.min(maxRam, Math.max(target.min_ram_mb, target.default_ram_mb)),
      gui: target.gui_capable ? this.allocation.gui : false,
    };
  }

  resetToLocal(): void {
    this.selectedTarget = { nodeId: LOCAL_NODE_ID, targetId: LOCAL_TARGET_ID };
    this.spawnError = '';
  }

  setAllocation(patch: Partial<ComputeAllocation>): void {
    this.allocation = { ...this.allocation, ...patch };
  }

  async refreshMachines(): Promise<void> {
    try {
      const data = await requestJson<{ machines: MachineRecord[] }>('/api/compute-nodes/machines');
      this.machines = data.machines ?? [];
      if (this.activeMachine) {
        const fresh = this.machines.find((machine) => machine.id === this.activeMachine?.id);
        this.activeMachine = fresh && fresh.status === 'running' ? fresh : null;
      }
    } catch {
      /* machine list is best-effort */
    }
  }

  async spawnMachine(): Promise<MachineRecord | null> {
    if (!this.isRemoteSelected() || this.spawning) return null;
    this.spawning = true;
    this.spawnError = '';
    try {
      const data = await requestJson<{ machine: MachineRecord }>('/api/compute-nodes/machines', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          node_id: this.selectedTarget.nodeId,
          target_id: this.selectedTarget.targetId,
          cpus: this.allocation.cpus,
          ram_mb: this.allocation.ramMb,
          gui: this.allocation.gui,
          workspace_mode: this.allocation.workspaceMode,
        }),
      });
      this.activeMachine = data.machine;
      await Promise.all([this.load(), this.refreshMachines()]);
      return data.machine;
    } catch (error) {
      this.spawnError = error instanceof Error ? error.message : 'Could not start the machine';
      return null;
    } finally {
      this.spawning = false;
    }
  }

  async stopMachine(machine?: MachineRecord): Promise<void> {
    const target = machine ?? this.activeMachine;
    if (!target || this.stopping) return;
    this.stopping = true;
    try {
      await requestJson(
        `/api/compute-nodes/machines/${encodeURIComponent(target.node_id)}/${encodeURIComponent(target.id)}`,
        {
          method: 'DELETE',
        },
      );
      if (this.activeMachine?.id === target.id) this.activeMachine = null;
      await Promise.all([this.load(), this.refreshMachines()]);
    } catch (error) {
      this.spawnError = error instanceof Error ? error.message : 'Could not stop the machine';
    } finally {
      this.stopping = false;
    }
  }
}

export const computeNodesStore = new ComputeNodesStore();
