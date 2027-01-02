import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DeviceService, deviceService } from './service';
import { WorkspaceNavigationStore } from '../stores/workspace-navigation-store';
import { getDb } from '../db';
import * as context from '../context';
import * as platform from '../runtime/platform';
import type { DeviceMachineTree } from '@koryphaios/shared/src/devices';
import { DeviceRelay } from '../../../relay/devices';
import { localAuth } from '../auth/local-auth';
import { buildLocalBearerToken } from '../auth/local-route-auth';
import { deviceRoutes } from '../routes/v1/devices';

let root = '';
let service: DeviceService;
const cleanup: Array<() => void> = [];
const previous = process.env.KORYPHAIOS_REMOTE_WORKSPACE;
afterEach(() => {
  service?.stop();
  for (const close of cleanup.splice(0).reverse()) close();
  if (root) rmSync(root, { recursive: true, force: true });
  if (previous === undefined) delete process.env.KORYPHAIOS_REMOTE_WORKSPACE;
  else process.env.KORYPHAIOS_REMOTE_WORKSPACE = previous;
  new WorkspaceNavigationStore(getDb()).clear();
});
test('workspace IDs are device-bound and symlink escapes and foreign OS paths never become filesystem authority', async () => {
  root = mkdtempSync(join(tmpdir(), 'device-paths-'));
  const workspace = join(root, 'workspace');
  const outside = join(root, 'private');
  mkdirSync(workspace);
  mkdirSync(outside);
  mkdirSync(join(workspace, 'project'));
  symlinkSync(outside, join(workspace, 'escape'), 'dir');
  process.env.KORYPHAIOS_REMOTE_WORKSPACE = workspace;
  service = new DeviceService(join(root, 'state'), '');
  await service.initialize();
  const roots = service.workspaces();
  expect(roots).toHaveLength(1);
  expect(roots[0]?.id).not.toContain(workspace);
  const other = new DeviceService(join(root, 'other-state'), '');
  await other.initialize();
  expect(other.workspaces()[0]?.id).not.toBe(roots[0]?.id);
  other.stop();
  const folders = await service.execute<Array<{ name: string }>>(
    null,
    'folders',
    { workspaceId: roots[0]!.id },
    'user',
    crypto.randomUUID(),
  );
  expect(folders.map((folder) => folder.name)).toEqual(['project']);
  await expect(
    service.execute(
      null,
      'folders',
      { workspaceId: 'C:\\Users\\Other\\project' },
      'user',
      crypto.randomUUID(),
    ),
  ).rejects.toThrow('unavailable');
  await expect(
    service.execute(null, 'folders', { workspaceId: '../../private' }, 'user', crypto.randomUUID()),
  ).rejects.toThrow('unavailable');
  await expect(
    service.execute(null, 'workspaces', {}, 'agent', crypto.randomUUID()),
  ).rejects.toThrow('remote-agent access');
});

test('machine inventory groups approved active chats and accepts opaque project and workspace IDs', async () => {
  root = mkdtempSync(join(tmpdir(), 'device-tree-'));
  const workspace = join(root, 'workspace');
  const project = join(workspace, 'project');
  const child = join(project, 'child');
  const standalone = join(root, 'standalone');
  const recentProject = join(standalone, 'nested', 'recent');
  const outside = join(root, 'private');
  for (const path of [child, recentProject, outside, join(workspace, 'empty')])
    mkdirSync(path, { recursive: true });
  symlinkSync(outside, join(workspace, 'escape'), 'dir');
  symlinkSync(recentProject, join(workspace, 'cross-workspace-alias'), 'dir');
  process.env.KORYPHAIOS_REMOTE_WORKSPACE = standalone;
  new WorkspaceNavigationStore(getDb()).openWorkspace(workspace);
  service = new DeviceService(join(root, 'state'), '');
  await service.initialize();
  const sessions = [
    { id: 'workspace-chat', title: 'Workspace chat', workingDirectory: workspace },
    { id: 'project-chat', title: 'Project chat', workingDirectory: child },
    { id: 'shared-cwd-chat', title: 'Same project cwd', workingDirectory: child },
    { id: 'standalone-chat', title: 'Standalone chat', workingDirectory: recentProject },
    { id: 'private-chat', title: 'Private chat', workingDirectory: outside },
    { id: 'escape-chat', title: 'Escape chat', workingDirectory: join(workspace, 'escape') },
  ];
  const created: string[] = [];
  const contextSpy = spyOn(context, 'getContext').mockReturnValue({
    sessions: {
      listActive: async (limit: number) => sessions.slice(0, limit),
      getActive: async (id: string) => sessions.find((session) => session.id === id),
      create: async (_owner: string, title: string, _parent: string, directory: string) => {
        created.push(directory);
        return { id: `new-${created.length}`, title, workingDirectory: directory };
      },
    },
    messages: { getRecent: async () => [] },
    runs: { get: () => undefined },
  } as unknown as context.AppContext);
  cleanup.push(() => contextSpy.mockRestore());
  const pathSpy = spyOn(platform, 'canonicalizePath');
  cleanup.push(() => pathSpy.mockRestore());
  const request = <T>(operation: string, input: Record<string, unknown> = {}) =>
    service.execute<T>(null, operation, input, 'user', crypto.randomUUID());
  const tree = await request<DeviceMachineTree>('machine_tree');
  expect(tree.truncated).toBe(false);
  expect(tree.workspaces.map((entry) => entry.name)).toEqual(['workspace', 'standalone']);
  expect(tree.workspaces[0]?.chats.map((chat) => chat.id)).toEqual(['workspace-chat']);
  expect(tree.workspaces[0]?.projects.map((entry) => [entry.name, entry.chats.map((chat) => chat.id)]))
    .toEqual([['empty', []], ['project', ['project-chat', 'shared-cwd-chat']]]);
  expect(tree.workspaces[1]?.projects.map((entry) => [entry.name, entry.chats.map((chat) => chat.id)]))
    .toEqual([['recent', ['standalone-chat']]]);
  expect(JSON.stringify(tree)).not.toContain(root);
  expect(JSON.stringify(tree)).not.toContain('private-chat');
  expect(JSON.stringify(tree)).not.toContain('escape-chat');
  expect(pathSpy.mock.calls.filter(([path]) => path === child)).toHaveLength(1);
  await request('create_chat', { workspaceId: tree.workspaces[0]!.id });
  await request('create_chat', { workspaceId: tree.workspaces[1]!.projects[0]!.id });
  expect(created).toEqual([platform.canonicalizePath(workspace), platform.canonicalizePath(recentProject)]);
  const opened = await request<{ chat: { id: string } }>('open_chat', { sessionId: 'project-chat' });
  expect(opened.chat.id).toBe('project-chat');
  await expect(request('create_chat', { workspaceId: recentProject })).rejects.toThrow('unavailable');
});

test('saved desktop identities gain the host icon without changing device identity or name', async () => {
  root = mkdtempSync(join(tmpdir(), 'device-legacy-icon-'));
  service = new DeviceService(root, '');
  await service.initialize();
  const filename = join(root, '.koryphaios', 'linked-devices.json');
  const state = JSON.parse(readFileSync(filename, 'utf8'));
  const previousId = state.identity.id;
  state.identity.name = 'Custom desktop name';
  state.identity.os = 'Legacy OS';
  delete state.identity.iconId;
  writeFileSync(filename, JSON.stringify(state));
  service.stop();

  service = new DeviceService(root, '');
  await service.initialize();
  const host = platform.probeHostIdentity();
  expect(service.status().local).toMatchObject({
    id: previousId,
    name: 'Custom desktop name',
    os: host.name.slice(0, 40),
    iconId: host.icon_id,
  });
  expect(JSON.parse(readFileSync(filename, 'utf8')).identity.iconId).toBe(host.icon_id);
});

test('the authenticated desktop route forwards machine_tree to a paired desktop and denies agents', async () => {
  root = mkdtempSync(join(tmpdir(), 'device-tree-relay-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  process.env.KORYPHAIOS_REMOTE_WORKSPACE = workspace;
  const relay = new DeviceRelay();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request, host) =>
      (await relay.fetch(request, host as never)) ?? new Response(null, { status: 404 }),
    websocket: {
      open: (socket) => relay.open(socket as never),
      message: (socket, message) => relay.message(socket as never, message),
      close: (socket) => relay.close(socket as never),
    },
  });
  cleanup.push(() => server.stop(true));
  const url = `http://127.0.0.1:${server.port}`;
  const target = new DeviceService(join(root, 'target'), url);
  service = new DeviceService(join(root, 'source'), url);
  cleanup.push(() => target.stop());
  await Promise.all([target.initialize(), service.initialize()]);
  const targetId = target.status().local!.id;
  const sourceId = service.status().local!.id;
  const contextSpy = spyOn(context, 'getContext').mockReturnValue({
    sessions: {
      listActive: async () => [{ id: 'target-chat', title: 'Remote chat', workingDirectory: workspace }],
    },
  } as unknown as context.AppContext);
  cleanup.push(() => contextSpy.mockRestore());

  const { code } = await target.invite();
  await service.pair(code);
  for (let i = 0; i < 100 && !target.status().requests.length; i++) await Bun.sleep(10);
  await target.decide(sourceId, true);
  for (let i = 0; i < 100 && !service.status().peers.some((peer) => peer.id === targetId); i++)
    await Bun.sleep(10);
  expect(service.status().peers.some((peer) => peer.id === targetId)).toBe(true);

  // Bind the production route to this isolated desktop without touching its
  // singleton's state file. The real source RPC and relay deliver to the target.
  const initSpy = spyOn(deviceService, 'initialize').mockImplementation(() => service.initialize());
  const statusSpy = spyOn(deviceService, 'status').mockImplementation(() => service.status());
  const rpcSpy = spyOn(deviceService, 'rpc').mockImplementation(service.rpc.bind(service));
  cleanup.push(() => {
    rpcSpy.mockRestore();
    statusSpy.mockRestore();
    initSpy.mockRestore();
  });
  const token = localAuth.createSession(['*']);
  cleanup.push(() => localAuth.revokeSession(token.sessionId));
  const response = await deviceRoutes.handle(new Request(`http://localhost/api/devices/${targetId}/rpc`, {
    method: 'POST',
    headers: { Authorization: buildLocalBearerToken(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ operation: 'machine_tree' }),
  }));
  expect(response.status).toBe(200);
  const tree = (await response.json() as { data: DeviceMachineTree }).data;
  expect(tree.deviceId).toBe(targetId);
  const targetIcon = target.status().local!.iconId;
  expect(tree.iconId).toBe(targetIcon);
  expect(tree.workspaces[0]?.chats[0]?.id).toBe('target-chat');
  target.grants(sourceId, true, true);
  service.grants(targetId, true, true);
  await expect(service.rpc(targetId, 'machine_tree', {}, 'agent')).rejects.toThrow(
    'Only users can browse a machine inventory',
  );
  service.stop();
  const filename = join(root, 'source', '.koryphaios', 'linked-devices.json');
  const state = JSON.parse(readFileSync(filename, 'utf8'));
  delete state.peers[0].iconId;
  state.peers[0].os = 'Legacy OS';
  writeFileSync(filename, JSON.stringify(state));
  service = new DeviceService(join(root, 'source'), url);
  await service.initialize();
  for (let i = 0; i < 100 && service.status().peers[0]?.iconId !== targetIcon; i++)
    await Bun.sleep(10);
  expect(service.status().peers[0]).toMatchObject({
    id: targetId,
    os: target.status().local!.os,
    iconId: targetIcon,
  });
});
