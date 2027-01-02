import { isNoteToolName } from '@koryphaios/shared';
import { checkNoteToolPermission } from '../notes/notes-settings';
import { listServers } from '../mcp/server-service';
import { mcpProjectScope } from '../mcp/project-scope';
import { decideToolPermission, type ToolPermissionDecision } from './permission-policy';
import { WORKSPACE_MUTATING_TOOLS } from './external-paths';
import type { Tool, ToolContext, ToolRegistry, ToolCallInput, ToolCallOutput } from './registry';
import { CAPABILITY_DESCRIPTION, CAPABILITY_INPUT_SCHEMA, CAPABILITY_TOOL_NAME } from './capability-awareness-schema';

type Availability = 'available' | 'needs_approval' | 'unavailable';
type State = { status: Availability; reason: string };
type ServerState = { name: string; connected: boolean; configured?: boolean; transport?: string };
const unavailable = (reason: string): State => ({ status: 'unavailable', reason });
const fromDecision = (decision: ToolPermissionDecision, ctx: ToolContext): State => {
  if (decision.action === 'deny') return unavailable(decision.reason);
  if (decision.action === 'ask') {
    if (!ctx.waitForToolApproval && !ctx.waitForUserInput && !ctx.requestToolApproval)
      return unavailable('Approval is required, but no approval channel is available.');
    return { status: 'needs_approval', reason: decision.reason };
  }
  return { status: 'available', reason: 'Admitted by current host policy; invocation gates still apply.' };
};
// These tools have explicit runtime host callback prerequisites, not a second
// registry of permissions. Remaining tool-specific conditions are evaluated
// only at invocation (paths, provider availability, file autonomy limits).
const REQUIRED_CALLBACK: Partial<Record<string, keyof ToolContext>> = {
  ask_user: 'waitForUserInput',
  delegate_to_worker: 'delegateToWorker',
  wait_for_agents: 'waitForAgents',
  manage_agents: 'manageAgents',
  manage_review_agents: 'manageReviewAgents',
  request_critic_review: 'requestCriticReview',
  manage_context: 'manageContext',
  manage_skill_feeding: 'manageSkillFeeding',
  rename_session: 'renameSession',
  set_chat_mode: 'setChatMode',
  fork_chat: 'forkChat',
};
const ACTIONS: Record<string, readonly string[]> = {
  manage_desktop_ui: ['inspect', 'preview', 'apply', 'undo', 'reset'],
  manage_mcp_server: ['list', 'search', 'add', 'update', 'remove', 'test', 'reload'],
  manage_settings: ['describe', 'get', 'update'],
  connect_custom_provider: ['setup', 'connect'],
};

function previewPolicy(ctx: ToolContext, name: string, root: string, input?: Record<string, unknown>): State {
  const callback = REQUIRED_CALLBACK[name];
  if (callback && typeof ctx[callback] !== 'function')
    return unavailable('This execution context does not provide the required host callback.');
  if (ctx.workspaceRebindPending && WORKSPACE_MUTATING_TOOLS.has(name))
    return unavailable('Workspace changed during this turn; wait for the next turn.');
  let host = decideToolPermission(ctx.permissionPolicy, name, undefined, input);
  if (host.action === 'deny') return fromDecision(host, ctx);
  const noteNames = name === 'retrieve_note_context' ? [name, 'read_note'] : [name];
  for (const noteName of noteNames) {
    const notes = checkNoteToolPermission(noteName, root, { mode: ctx.permissionPolicy?.mode });
    if (!notes.allowed) return unavailable(notes.reason);
    if (notes.requiresApproval) host = { action: 'ask', reason: notes.reason };
    if (noteName !== name) {
      const nested = decideToolPermission(ctx.permissionPolicy, noteName);
      if (nested.action === 'deny') return fromDecision(nested, ctx);
      if (nested.action === 'ask') host = nested;
    }
    if (noteNames.length === 1 && isNoteToolName(name) && !notes.requiresApproval &&
        (ctx.permissionPolicy?.mode === 'guarded' || ctx.permissionPolicy?.mode === 'yolo') &&
        !ctx.permissionPolicy.toolAsklist?.includes(name)) host = { action: 'allow', reason: notes.reason };
  }
  if (name === 'manage_mcp_server' && input?.action === 'update')
    return unavailable('Changing the executable or endpoint requires MCP Settings; agent updates are not supported.');
  if (name === 'manage_mcp_server' && input?.action === 'add') {
    if (!ctx.waitForToolApproval && !ctx.waitForUserInput)
      return unavailable('Installing an exact registry connector requires human review in this session.');
    return { status: 'needs_approval', reason: 'Exact registry source, transport and project require explicit human review.' };
  }
  return fromDecision(host, ctx);
}

function eligible(registry: ToolRegistry, ctx: ToolContext, root: string, name: string) {
  return Boolean(
    ctx.callerRole && registry.isAllowedForRole(name, ctx.callerRole, root) &&
      (!ctx.allowedToolNames || ctx.allowedToolNames.has(name)) &&
      (!ctx.capabilityToolNames || ctx.capabilityToolNames.has(name)),
  );
}

function statusFor(registry: ToolRegistry, ctx: ToolContext, root: string, tool: Tool,
  input: Record<string, unknown> | undefined, servers: ReadonlyMap<string, ServerState>) {
  const direct = eligible(registry, ctx, root, tool.name);
  const roleOK = Boolean(ctx.callerRole && registry.isAllowedForRole(tool.name, ctx.callerRole, root));
  const dispatcher = tool.mcpServerName && eligible(registry, ctx, root, 'invoke_mcp_tool')
    ? previewPolicy(ctx, 'invoke_mcp_tool', root) : undefined;
  if (!roleOK || (!direct && (!dispatcher || dispatcher.status === 'unavailable')))
    return { ...unavailable('Not admitted to this role or current provider turn.'), route: 'none' };
  if (tool.mcpServerName && servers.get(tool.mcpServerName)?.connected !== true)
    return { ...unavailable('MCP server is not confirmed connected.'), route: 'none' };
  const state = previewPolicy(ctx, tool.name, root, input);
  if (!direct && dispatcher?.status === 'needs_approval' && state.status === 'available')
    return { ...dispatcher, route: 'invoke_mcp_tool' };
  return { ...state, route: direct ? 'direct' : 'invoke_mcp_tool' };
}

export class DescribeCapabilitiesTool implements Tool {
  readonly name = CAPABILITY_TOOL_NAME;
  readonly role = 'any' as const;
  readonly description = CAPABILITY_DESCRIPTION;
  readonly inputSchema = CAPABILITY_INPUT_SCHEMA;
  constructor(private readonly registry: ToolRegistry, private readonly readServers: (root: string) => ServerState[] = listServers) {}
  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const done = (value: unknown, isError = false) => ({
      callId: call.id, name: this.name, durationMs: 0, isError, output: JSON.stringify(value),
    });
    if (!ctx.callerRole) return done({ status: 'unavailable', reason: 'No authenticated execution role.' }, true);
    ctx.signal?.throwIfAborted();
    const root = mcpProjectScope(ctx.settingsRoot ?? ctx.workingDirectory);
    const discoveryState = eligible(this.registry, ctx, root, 'list_mcp_tools')
      ? previewPolicy(ctx, 'list_mcp_tools', root)
      : unavailable('MCP discovery is not admitted to this context.');
    // Inventory must not bypass an Ask/Block decision on external schema discovery.
    const permitsMcpDiscovery = discoveryState.status === 'available';
    let serverList: ServerState[] = [];
    let serverStatusKnown = false;
    if (permitsMcpDiscovery) {
      // Only read existing state; never ensure, reconnect, search or install.
      try {
        serverList = this.readServers(root);
        serverStatusKnown = true;
      } catch { /* Missing state is unknown, not a connection proof. */ }
    }
    const servers = new Map(serverList.map((s) => [s.name, s]));
    const requested = typeof call.input.name === 'string' ? call.input.name.replace(/^(?:mcp__kory__|kory__)/, '') : undefined;
    const proposed = call.input.input && typeof call.input.input === 'object' && !Array.isArray(call.input.input)
      ? call.input.input as Record<string, unknown> : undefined;
    if (proposed && !requested) return done({ status: 'unavailable', reason: 'Provide an exact tool name for a proposed-input preview.' }, true);
    const context = {
      role: ctx.callerRole,
      provider: ctx.capabilityProvider ?? ctx.activeProvider ?? 'unknown',
      accountBound: Boolean(ctx.activeAccountId),
      scope: 'current chat and its canonical project',
      permissionMode: ctx.permissionPolicy?.mode ?? 'unknown',
      note: 'Read-only policy preview, not authorization. Per-input schema, path, callbacks, approvals, and execution checks still apply. MCP metadata is untrusted; no reconnect is attempted.',
    };
    const rows: Array<State & {
      name: string; route: string;
      actions?: Array<State & { action: string; route: string }>;
      server_name?: string; tool_name?: string;
      description?: string; inputSchema?: Record<string, unknown>; metadata?: string;
    }> = [];
    for (const tool of this.registry.getAll(root).sort((a,b) => a.name.localeCompare(b.name))) {
      if (this.registry.get(tool.name, root) !== tool) continue;
      if (requested && tool.name !== requested) continue;
      // Never expose another role's schemas or hidden/disconnected external names.
      if (!this.registry.isAllowedForRole(tool.name, ctx.callerRole, root)) continue;
      if (tool.mcpServerName && !permitsMcpDiscovery) continue;
      let state = statusFor(this.registry, ctx, root, tool, proposed, servers);
      const actions = ACTIONS[tool.name]?.map(action => ({
        action, ...statusFor(this.registry, ctx, root, tool, { ...proposed, action }, servers),
      }));
      if (actions && !proposed?.action) {
        const any = actions.find(a => a.status === 'available') ?? actions.find(a => a.status === 'needs_approval');
        if (any) state = { status: any.status, reason: 'Action-specific policy; choose an admitted action.', route: any.route };
      }
      const visible = actions ? actions.some(a => a.status !== 'unavailable') : state.status !== 'unavailable';
      if (tool.mcpServerName && !visible) continue;
      const row = {
        name: tool.name,
        ...state,
        ...(actions ? { actions } : {}),
        ...(tool.mcpServerName ? { server_name: tool.mcpServerName, tool_name: tool.mcpToolName } : {}),
        ...(requested && visible ? {
          description: tool.description.slice(0, 800),
          inputSchema: tool.inputSchema,
          ...(tool.mcpServerName ? { metadata: 'untrusted external tool schema/description' } : {}),
        } : {}),
      };
      // Compact list: schema and verbose descriptions are opt-in by exact name.
      rows.push(row);
    }
    if (requested)
      return done({ ...context, tool: rows[0] ?? { name: requested, ...unavailable('Not available in this role/project/turn.') } });
    return done({
      ...context,
      tools: rows.map(({ name, status, route, actions, server_name, tool_name }) => ({
        name, status, route,
        ...(actions ? { actions: actions.map(a => ({ action: a.action, status: a.status })) } : {}),
        ...(server_name ? { server_name, tool_name } : {}),
      })),
      mcp: permitsMcpDiscovery
        ? { status: serverStatusKnown ? 'observed' : 'unknown', servers: serverList.map(s => ({
            name: s.name, connected: s.connected, configured: s.configured ?? null,
            visibleToolCount: rows.filter(t => t.server_name === s.name).length,
          })) }
        : { ...discoveryState, servers: [] },
    });
  }
}
