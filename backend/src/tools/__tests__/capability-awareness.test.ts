import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolRegistry, type ToolContext, type Tool } from '../registry';
import { DescribeCapabilitiesTool } from '../capability-awareness';
import { DEFAULT_AGENT_SETTINGS } from '../../agent-settings';
import { resolveToolPermissionPolicy } from '../permission-policy';
import { toolsForRole } from '../../providers/kory-mcp-bridge';
import { mcpProjectScope } from '../../mcp/project-scope';
import { canonicalizePath } from '../../runtime/platform';

let fixtureRoot = '';
let root = '';
let other = '';
beforeAll(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), 'kory-capability-awareness-'));
  const ownedRoot = canonicalizePath(fixtureRoot);
  const project = join(ownedRoot, 'project');
  const foreignProject = join(ownedRoot, 'other');
  mkdirSync(project);
  mkdirSync(foreignProject);
  // The inventory status reader deliberately uses exact project identity.
  // Both real fixture roots must agree with the production native resolver.
  root = canonicalizePath(project);
  other = canonicalizePath(foreignProject);
  expect(mcpProjectScope(root)).toBe(root);
  expect(mcpProjectScope(other)).toBe(other);
  expect(root).not.toBe(other);
});
afterAll(() => {
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});
const schema = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] };
function inert(
  name: string,
  role: Tool['role'] = 'any',
  projectRoot?: string,
  server?: string,
): Tool {
  return {
    name,
    role,
    projectRoot,
    mcpServerName: server,
    mcpToolName: server ? 'read' : undefined,
    description: 'synthetic local fixture',
    inputSchema: schema,
    async run(_ctx, call) {
      return { callId: call.id, name, output: 'synthetic', isError: false, durationMs: 0 };
    },
  };
}
function fixture() {
  const registry = new ToolRegistry();
  const statuses = [
    { name: 'connected', connected: true, configured: true },
    { name: 'offline', connected: false, configured: true },
  ];
  const tool = new DescribeCapabilitiesTool(registry, (project) =>
    project === root ? statuses : [],
  );
  registry.register(tool);
  registry.register(inert('manage_desktop_ui', 'manager'));
  registry.register(inert('manage_mcp_server', 'manager'));
  registry.register(inert('list_mcp_tools', 'worker'));
  registry.register(inert('invoke_mcp_tool', 'worker'));
  registry.register(inert('delegate_to_worker', 'manager'));
  registry.register(inert('read_file', 'worker'));
  registry.register(inert('mcp_connected_read', 'worker', root, 'connected'));
  registry.register(inert('mcp_offline_read', 'worker', root, 'offline'));
  registry.register(inert('mcp_foreign_read', 'worker', other, 'foreign'));
  // Witness that both the local record and the foreign negative really exist.
  expect(registry.get('mcp_connected_read', root)?.projectRoot).toBe(root);
  expect(registry.get('mcp_offline_read', root)?.projectRoot).toBe(root);
  expect(registry.get('mcp_foreign_read', other)?.projectRoot).toBe(other);
  expect(registry.get('mcp_foreign_read', root)).toBeUndefined();
  const ctx: ToolContext = {
    sessionId: 'fixture',
    workingDirectory: root,
    settingsRoot: root,
    callerRole: 'manager',
    activeProvider: 'openai',
    activeAccountId: 'SECRET_ACCOUNT_FIXTURE',
    permissionPolicy: resolveToolPermissionPolicy({
      ...DEFAULT_AGENT_SETTINGS,
      permissionMode: 'guarded',
    }),
    waitForUserInput: async () => 'Reject',
  };
  const query = async (context: ToolContext, input: Record<string, unknown> = {}) =>
    JSON.parse((await registry.execute(context, { id: 'q', name: tool.name, input })).output);
  return { registry, query, ctx, statuses };
}
test('manager sees compact current capabilities, action-specific UI and exact MCP install review', async () => {
  const { query, ctx } = fixture();
  const inventory = await query(ctx);
  expect(JSON.stringify(inventory)).not.toContain('SECRET_ACCOUNT_FIXTURE');
  expect(inventory.tools.find((t: any) => t.name === 'manage_desktop_ui').actions).toContainEqual({
    action: 'preview',
    status: 'available',
  });
  expect(inventory.tools.find((t: any) => t.name === 'manage_mcp_server').actions).toContainEqual({
    action: 'add',
    status: 'needs_approval',
  });
  expect(inventory.tools.find((t: any) => t.name === 'delegate_to_worker').status).toBe(
    'unavailable',
  );
  expect(inventory.tools.map((t: any) => t.name)).toContain('mcp_connected_read');
  expect(JSON.stringify(inventory.tools)).not.toContain('mcp_offline_read');
  expect(JSON.stringify(inventory.tools)).not.toContain('mcp_foreign_read');
  expect(inventory.mcp.servers).toContainEqual({
    name: 'offline',
    connected: false,
    configured: true,
    visibleToolCount: 0,
  });
  expect(inventory.tools.every((t: any) => !t.inputSchema)).toBe(true);
  expect((await query(ctx, { name: 'mcp_connected_read' })).tool.inputSchema).toEqual(schema);
  expect((await query(ctx, { name: 'mcp_offline_read' })).tool.inputSchema).toBeUndefined();
  expect(
    (
      await query(ctx, {
        name: 'manage_desktop_ui',
        input: { action: 'apply', patch: { accent: '#112233' } },
      })
    ).tool.status,
  ).toBe('available');
});
test('worker/critic, blocked discovery, denied dynamic names and provider subset remain truthful', async () => {
  const { query, ctx } = fixture();
  const worker = await query({ ...ctx, callerRole: 'worker' });
  expect(worker.tools.map((t: any) => t.name)).not.toContain('manage_desktop_ui');
  expect(worker.tools.map((t: any) => t.name)).toContain('mcp_connected_read');
  const critic = await query({ ...ctx, callerRole: 'critic' });
  expect(critic.tools.map((t: any) => t.name)).not.toContain('mcp_connected_read');
  expect(critic.mcp.status).toBe('unavailable');
  const blocked = {
    ...ctx,
    permissionPolicy: { ...ctx.permissionPolicy!, toolBlocklist: ['mcp_connected_read'] },
  };
  expect((await query(blocked, { name: 'mcp_connected_read' })).tool.inputSchema).toBeUndefined();
  const discoveryAsk = {
    ...ctx,
    permissionPolicy: { ...ctx.permissionPolicy!, toolAsklist: ['list_mcp_tools'] },
  };
  expect((await query(discoveryAsk)).mcp.status).toBe('needs_approval');
  expect(
    (await query(discoveryAsk, { name: 'mcp_connected_read' })).tool.inputSchema,
  ).toBeUndefined();
  const declared = {
    ...ctx,
    capabilityToolNames: new Set(['describe_capabilities', 'list_mcp_tools', 'invoke_mcp_tool']),
  };
  expect((await query(declared, { name: 'mcp_connected_read' })).tool.route).toBe(
    'invoke_mcp_tool',
  );
  expect((await query(declared, { name: 'manage_desktop_ui' })).tool.inputSchema).toBeUndefined();
  const denied = {
    ...declared,
    allowedToolNames: new Set(['describe_capabilities', 'list_mcp_tools']),
  };
  expect((await query(denied, { name: 'mcp_connected_read' })).tool.inputSchema).toBeUndefined();
  expect(toolsForRole('manager').map((t) => t.name)).toContain('kory__describe_capabilities');
  expect(toolsForRole('worker').map((t) => t.name)).toContain('kory__describe_capabilities');
  expect(toolsForRole('critic').map((t) => t.name)).toContain('kory__describe_capabilities');
});
test('inventory refreshes connected status and registry membership without connecting', async () => {
  const { registry, query, ctx, statuses } = fixture();
  expect((await query(ctx, { name: 'mcp_connected_read' })).tool.inputSchema).toEqual(schema);
  statuses[0].connected = false;
  expect((await query(ctx, { name: 'mcp_connected_read' })).tool.inputSchema).toBeUndefined();
  statuses.push({ name: 'new', connected: true, configured: true });
  registry.register(inert('mcp_new_read', 'worker', root, 'new'));
  expect((await query(ctx, { name: 'mcp_new_read' })).tool.inputSchema).toEqual(schema);
  registry.unregisterMcpServer('new', root);
  expect((await query(ctx, { name: 'mcp_new_read' })).tool.inputSchema).toBeUndefined();
});
