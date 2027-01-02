import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LinkedDevice } from '@koryphaios/shared/src/devices';
import {
  linkedTarget,
  workspaceTarget,
  linkedFolderTarget,
  resetIdentity,
  saveIdentity,
  identityTargets,
  rememberMachineTree,
  localTarget,
  computeTarget,
} from './sidebar-identity.svelte';
import { projectStore } from './project.svelte';
import { setPlatformForTesting } from '$lib/utils/platform';

const state = vi.hoisted(() => ({ peers: [] as LinkedDevice[], accountWideDeviceAccess: true }));
vi.mock('./devices.svelte', () => ({ deviceStore: { status: state } }));
vi.mock('./compute-nodes.svelte', () => ({
  computeNodesStore: { localNode: () => undefined, pairedNodes: () => [] },
}));
vi.mock('$lib/api.svelte', () => ({ apiFetch: vi.fn() }));

function peer(id: string, os = 'Linux'): LinkedDevice {
  return {
    id,
    name: 'Laptop',
    os,
    kind: 'desktop',
    publicKey: {},
    online: true,
    allowAgents: false,
    linkedAt: 0,
  };
}
function refresh() {
  window.dispatchEvent(new StorageEvent('storage', { key: null }));
}
afterEach(() => {
  localStorage.clear();
  refresh();
  projectStore.clearWorkspace();
  state.peers = [];
  state.accountWideDeviceAccess = true;
  setPlatformForTesting(null);
  vi.restoreAllMocks();
});

describe('Names & icons', () => {
  it('resolves OS metadata on older desktops without borrowing the local platform', () => {
    setPlatformForTesting('mac');
    expect(localTarget().iconId).toBe('macos');
    expect(linkedTarget(peer('desktop')).iconId).toBe('linux');
    expect(linkedTarget(peer('pc', 'Windows')).iconId).toBe('windows11');
    expect(linkedTarget(peer('mac', 'macOS')).iconId).toBe('macos');
    expect(linkedTarget(peer('unknown', '')).iconId).toBe('server');
  });

  it('keeps a manual logo independent of changes to the real OS until reset', () => {
    const device = peer('retro');
    const custom = saveIdentity(
      linkedTarget(device),
      'ThinkPad',
      { mode: 'automatic' },
      undefined,
      'arch',
    );
    expect(custom.systemIcon).toBe('arch');
    refresh();
    device.iconId = 'cachyos';
    expect(linkedTarget(device).identity.systemIcon).toBe('arch');
    expect(linkedTarget(device).identity.name).toBe('ThinkPad');
    expect(device.name).toBe('Laptop');
    resetIdentity(linkedTarget(device));
    expect(linkedTarget(device).identity.systemIcon).toBeUndefined();
    expect(linkedTarget(device).iconId).toBe('cachyos');
    expect(linkedTarget(device).identity.name).toBe('Laptop');
  });

  it('uses opaque peer and folder IDs even for identically named workspaces and projects', () => {
    const a = peer('a');
    const b = peer('b');
    const folder = { id: 'shared', name: 'Client' };
    const target = linkedFolderTarget(a, folder, 'project');
    saveIdentity(target, 'Custom project', { mode: 'monogram', value: 'P' });
    saveIdentity(workspaceTarget('/one/Client'), 'First', { mode: 'color', color: 'teal' });
    refresh();
    expect(linkedFolderTarget(a, folder, 'workspace').identity.name).toBe('Client');
    expect(linkedFolderTarget(b, folder, 'project').identity.name).toBe('Client');
    expect(linkedFolderTarget(a, folder, 'project').identity.name).toBe('Custom project');
    expect(workspaceTarget('/one/Client/').identity.name).toBe('First');
    expect(workspaceTarget('/two/Client').identity.name).toBe('Client');
    expect(
      computeTarget({
        id: 'a',
        name: 'CPU',
        host: 'node',
        port: 80,
        manifest: null,
        is_local: false,
        online: false,
      }).key,
    ).not.toBe(linkedTarget(a).key);
  });

  it('retains PNGs locally and refuses to persist external references or active content', () => {
    const folder = workspaceTarget('/studio');
    const icon = { mode: 'image' as const, assetId: 'pending-upload' };
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    saveIdentity(folder, 'Studio', icon, png);
    refresh();
    expect(workspaceTarget('/studio').identity.assetUrl).toBe(png);
    expect(() => saveIdentity(folder, 'Unsafe', icon, 'https://example.org/icon.png')).toThrow();
    expect(() =>
      saveIdentity(folder, 'Unsafe', icon, 'data:image/svg+xml;base64,PHN2Zz4='),
    ).toThrow();
    expect(workspaceTarget('/studio').identity.name).toBe('Studio');
    const set = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('Quota');
    });
    expect(() => saveIdentity(folder, 'Oops', { mode: 'automatic' })).toThrow(/storage/);
    set.mockRestore();
    expect(workspaceTarget('/studio').identity.name).toBe('Studio');
  });

  it('only lists folders from accessible desktops and keeps the local machine editable alone', () => {
    const device = peer('server');
    state.peers = [device];
    rememberMachineTree({
      deviceId: 'server',
      truncated: false,
      workspaces: [
        {
          id: 'studio',
          name: 'Studio',
          chats: [],
          projects: [{ name: 'Demo', id: 'demo', chats: [] }],
        },
      ],
    });
    expect(identityTargets().map((item) => item.name)).toEqual([
      'Local',
      'Laptop',
      'Studio',
      'Demo',
    ]);
    state.accountWideDeviceAccess = false;
    expect(identityTargets().map((item) => item.name)).toEqual(['Local', 'Laptop']);
    state.peers = [];
    expect(identityTargets().map((item) => item.name)).toEqual(['Local']);
  });
});
