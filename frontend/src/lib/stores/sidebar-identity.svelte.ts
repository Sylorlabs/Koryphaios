import {
  isOsIconId,
  type OsIconId,
  normalizeProjectIconSpec,
  resolveOsIconId,
  type ComputeNodeSummary,
  type ProjectIdentity,
  type ProjectIconSpec,
} from '@koryphaios/shared';
import type {
  DeviceMachineTree,
  DeviceMachineProject,
  LinkedDevice,
} from '@koryphaios/shared/src/devices';
import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import { isPreviewPreferenceMode, previewPreferenceStorage } from '$lib/utils/preview-preference-storage';
import { apiUrl } from '$lib/utils/api-url';
import { machineFamily } from '$lib/utils/platform';
import { osIconLabel } from '$lib/utils/os-icons';
import { normalizeProjectPath, projectDisplayName, sameProjectPath } from '$lib/utils/project-path';
import { checkedMachineTree } from '$lib/components/sidebar/machine-tree';
import { projectStore, projectIdentityFor, type WorkspaceProjectEntry } from './project.svelte';
import { deviceStore } from './devices.svelte';
import { computeNodesStore } from './compute-nodes.svelte';

export type SidebarIdentity = ProjectIdentity & { systemIcon?: OsIconId };
export interface IdentityTarget {
  key: string;
  kind: 'project' | 'workspace' | 'machine';
  name: string;
  description: string;
  iconId?: string;
  projectPath?: string;
  identity: SidebarIdentity;
}

const prefix = 'koryphaios.sidebar-appearance.v1.';
let version = $state(0);
const cache = new Map<string, Partial<SidebarIdentity>>();
if (typeof window !== 'undefined' && !isPreviewPreferenceMode()) {
  const changed = (event: StorageEvent) => {
    if (event.key && !event.key.startsWith(prefix)) return;
    cache.clear();
    version++;
  };
  window.addEventListener('storage', changed);
  if (import.meta.hot)
    import.meta.hot.dispose(() => window.removeEventListener('storage', changed));
}
function png(value: unknown): value is string {
  return typeof value === 'string' && /^data:image\/png;base64,[a-zA-Z0-9+/]+=*$/.test(value);
}
function label(value: unknown) {
  return typeof value === 'string' && value.trim().length <= 120 && !/\p{Cc}/u.test(value)
    ? value.trim()
    : '';
}
function preferences(key: string) {
  version;
  let saved = cache.get(key);
  if (saved) return saved;
  saved = {};
  try {
    const entry = JSON.parse(previewPreferenceStorage()?.getItem(prefix + key) || 'null');
    if (entry) {
      const icon = normalizeProjectIconSpec(entry.icon);
      if (label(entry.name)) saved.name = label(entry.name);
      if (icon.mode === 'automatic' && isOsIconId(entry.systemIcon))
        saved.systemIcon = entry.systemIcon;
      if (icon.mode !== 'image') saved.icon = icon;
      else if (png(entry.assetUrl)) {
        saved.icon = icon;
        saved.assetUrl = entry.assetUrl;
      }
    }
  } catch {
    /* Storage is optional for defaults. */
  }
  cache.set(key, saved);
  return saved;
}
function display(target: Omit<IdentityTarget, 'identity'>): IdentityTarget {
  const { key, name } = target;
  return {
    ...target,
    identity: { id: key, name, icon: { mode: 'automatic' }, ...preferences(key) },
  };
}

export function saveIdentity(
  target: IdentityTarget,
  name: string,
  icon: ProjectIconSpec,
  dataUrl?: string,
  systemIcon?: string,
): SidebarIdentity {
  if (target.projectPath) throw new Error('Save this project through its project settings.');
  const alias = label(name);
  if (name.trim() && !alias) throw new Error('Choose a name with up to 120 characters.');
  const normalized = normalizeProjectIconSpec(icon);
  if (icon.mode !== normalized.mode) throw new Error('Choose a valid icon.');
  const saved: Partial<SidebarIdentity> = {};
  if (target.kind === 'machine' && normalized.mode === 'automatic' && isOsIconId(systemIcon))
    saved.systemIcon = systemIcon;
  if (alias && alias !== target.name) saved.name = alias;
  if (normalized.mode !== 'automatic') saved.icon = normalized;
  if (normalized.mode === 'image') {
    if (!png(dataUrl)) throw new Error('Choose a PNG image to use as the icon.');
    saved.assetUrl = dataUrl;
    saved.icon = { ...normalized, assetId: 'local-image' };
  }
  try {
    const storage = previewPreferenceStorage();
    if (!storage) throw new Error('Storage unavailable');
    if (saved.name || saved.icon || saved.systemIcon)
      storage.setItem(prefix + target.key, JSON.stringify(saved));
    else storage.removeItem(prefix + target.key);
  } catch {
    throw new Error('Could not save this appearance on this device. Check available storage.');
  }
  cache.set(target.key, saved);
  version++;
  return { id: target.key, name: target.name, icon: { mode: 'automatic' }, ...saved };
}
export function resetIdentity(target: IdentityTarget) {
  return saveIdentity(target, '', { mode: 'automatic' });
}

export function localTarget(): IdentityTarget {
  const local = deviceStore.status?.local;
  const manifest = computeNodesStore.localNode()?.manifest;
  return display({
    key: 'machine:local',
    kind: 'machine',
    name: 'Local',
    description:
      [local?.name, manifest?.host_os_name || local?.os].filter(Boolean).join(' · ') ||
      'This computer',
    iconId: resolveOsIconId(
      manifest?.icon_id ?? local?.iconId,
      manifest?.host_os ?? machineFamily(local?.os, true),
    ),
  });
}
export function computeTarget(node: ComputeNodeSummary): IdentityTarget {
  if (node.is_local) return localTarget();
  return display({
    key: 'machine:compute:' + node.id,
    kind: 'machine',
    name: node.name,
    description: [node.manifest?.host_os_name, node.host, 'Compute'].filter(Boolean).join(' · '),
    iconId: resolveOsIconId(node.manifest?.icon_id, node.manifest?.host_os),
  });
}
export function workspaceTarget(path: string): IdentityTarget {
  return display({
    key: 'workspace:local:' + normalizeProjectPath(path),
    kind: 'workspace',
    name: projectDisplayName(path),
    description: path,
  });
}
export function localProjectKey(path: string) {
  return 'project:local:' + normalizeProjectPath(path);
}
function projectTarget(entry: WorkspaceProjectEntry): IdentityTarget {
  return {
    key: localProjectKey(entry.path),
    kind: 'project',
    name: entry.name,
    projectPath: entry.path,
    description:
      (sameProjectPath(entry.path, projectStore.currentPath) ? 'Current project · ' : '') +
      entry.path,
    identity: projectIdentityFor(entry),
  };
}

type Folder = Pick<DeviceMachineProject, 'id' | 'name'>;
type Inventory = { iconId?: string; workspaces: Array<Folder & { projects: Folder[] }> };
let inventories = $state.raw(new Map<string, Inventory>());
// Share only display metadata with settings. Chat rows stay in their own sidebar.
export function rememberMachineTree(tree: DeviceMachineTree) {
  const folders = tree.workspaces.map(({ id, name, projects }) => ({
    id,
    name,
    projects: projects.map(({ id, name }) => ({ id, name })),
  }));
  inventories = new Map(inventories).set(tree.deviceId, {
    iconId: tree.iconId,
    workspaces: folders,
  });
}
export function linkedTarget(peer: LinkedDevice): IdentityTarget {
  const iconId = resolveOsIconId(
    inventories.get(peer.id)?.iconId ?? peer.iconId,
    machineFamily(peer.os),
  );
  const key = 'machine:desktop:' + peer.id;
  return display({
    key,
    kind: 'machine',
    name: peer.name,
    description: [
      preferences(key).name && peer.name,
      iconId === 'server' ? peer.os : osIconLabel(iconId),
      peer.online ? 'Linked desktop' : 'Offline',
    ]
      .filter(Boolean)
      .join(' · '),
    iconId,
  });
}
export function linkedFolderTarget(
  peer: LinkedDevice,
  folder: Folder,
  kind: 'workspace' | 'project',
  workspaceName?: string,
) {
  return display({
    key: kind + ':desktop:' + JSON.stringify([peer.id, folder.id]),
    kind,
    name: folder.name,
    description: [linkedTarget(peer).identity.name, workspaceName, folder.name]
      .filter(Boolean)
      .join(' · '),
  });
}

type PreviousFolders = { workspaces: string[]; projects: string[] };
let previous = $state.raw<PreviousFolders>({ workspaces: [], projects: [] });
let sequence = 0;
let preferred: string | null = null;
export function preferIdentityTarget(key: string) {
  preferred = key;
}
export function preferredIdentityTarget() {
  const key = preferred;
  preferred = null;
  return key;
}

export function identityTargets(): IdentityTarget[] {
  const targets = new Map<string, IdentityTarget>();
  function add(target: IdentityTarget) {
    if (!targets.has(target.key)) targets.set(target.key, target);
  }
  const root = projectStore.workspaceRoot;
  if (root) add(workspaceTarget(root));
  for (const path of previous.workspaces) add(workspaceTarget(path));
  for (const entry of projectStore.workspaceProjects) {
    if (!sameProjectPath(entry.path, root)) add(projectTarget(entry));
  }
  for (const path of [projectStore.currentPath, ...previous.projects]) {
    if (path && !sameProjectPath(path, root))
      add(projectTarget({ path, name: projectDisplayName(path), modifiedAt: 0 }));
  }
  add(localTarget());
  for (const peer of deviceStore.status?.peers ?? []) {
    if (peer.kind !== 'desktop') continue;
    add(linkedTarget(peer));
    if (deviceStore.status?.accountWideDeviceAccess === false) continue;
    for (const workspace of inventories.get(peer.id)?.workspaces ?? []) {
      add(linkedFolderTarget(peer, workspace, 'workspace'));
      for (const project of workspace.projects)
        add(linkedFolderTarget(peer, project, 'project', workspace.name));
    }
  }
  for (const node of computeNodesStore.pairedNodes()) add(computeTarget(node));
  return [...targets.values()];
}

export async function loadIdentityTargets() {
  const request = ++sequence;
  const origin = apiUrl('/api');
  const current = () => request === sequence && origin === apiUrl('/api');
  const status = deviceStore.status;
  const peers =
    status?.peers?.filter(
      (p) => p.kind === 'desktop' && p.online && status.accountWideDeviceAccess !== false,
    ) ?? [];
  const known = new Set((status?.peers ?? []).map((p) => p.id));
  inventories = new Map(
    [...inventories].filter(([id]) => known.has(id) && status?.accountWideDeviceAccess !== false),
  );
  previous = { workspaces: [], projects: [] };
  const local = async () => {
    if (!projectStore.openedProjects?.length) return;
    const response = await apiFetch(apiUrl('/api/workspace/identity-targets'));
    if (!response.ok) return;
    const body = await parseJsonResponse<{ data?: PreviousFolders }>(response);
    if (current() && Array.isArray(body.data?.workspaces) && Array.isArray(body.data?.projects))
      previous = body.data;
  };
  // An older or disconnected peer must never block editing a different machine.
  await Promise.allSettled([
    local(),
    ...peers.map(async (peer) => {
      const tree = await deviceStore.rpc<DeviceMachineTree>(peer.id, 'machine_tree');
      if (
        current() &&
        deviceStore.status?.accountWideDeviceAccess !== false &&
        deviceStore.status?.peers.some((p) => p.id === peer.id)
      )
        rememberMachineTree(checkedMachineTree(tree, peer.id));
    }),
  ]);
}
