import type { FeedEntryLocal } from '$lib/types';
import {
  noteToolPresentation,
  type ToolIntent,
  type WorkspaceIcon,
  type WorkspaceSurface,
} from './note-tool-presentation';
import { getSessionMcpToolRegistry } from '$lib/stores/mcp-tool-registry.svelte';
import { resolveRegisteredMcpTool } from './mcp-tool-identity';
import type { ComputerUseReceipt } from '@koryphaios/shared';

export type ToolIcon =
  | WorkspaceIcon
  | 'file-read'
  | 'file-create'
  | 'file-edit'
  | 'file-delete'
  | 'file-move'
  | 'command'
  | 'search'
  | 'folder'
  | 'web'
  | 'fetch'
  | 'checklist'
  | 'critic'
  | 'agent'
  | 'session'
  | 'git'
  | 'context'
  | 'skill'
  | 'computer'
  | 'ask'
  | 'relay'
  | 'memory'
  | 'mcp'
  | 'goal'
  | 'workflow'
  | 'monitor'
  | 'device'
  | 'budget'
  | 'archive'
  | 'image'
  | 'video'
  | 'tool';

/** Brand spellings for the MCP servers users connect most often. */
const MCP_SERVER_LABELS: Record<string, string> = {
  github: 'GitHub',
  gitlab: 'GitLab',
  playwright: 'Playwright',
  filesystem: 'Filesystem',
  postgres: 'Postgres',
  postgresql: 'PostgreSQL',
  sqlite: 'SQLite',
  youtube: 'YouTube',
  linkedin: 'LinkedIn',
  openai: 'OpenAI',
  huggingface: 'HuggingFace',
};

/** Turn a raw MCP server key into a readable integration name. */
function mcpIntegrationLabel(server: string): string {
  const key = server.trim();
  if (!key) return '';
  const known = MCP_SERVER_LABELS[key.toLowerCase()];
  if (known) return known;
  return key
    .replace(/[-_]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((word) =>
      word.length <= 3 && word === word.toUpperCase()
        ? word
        : word.charAt(0).toUpperCase() + word.slice(1),
    )
    .join(' ');
}

const COMPUTER_ACTION_LABELS: Record<string, [string, string]> = {
  computer_status: ['Checking computer status', 'Checked computer status'],
  computer_list_apps: ['Discovering applications', 'Discovered applications'],
  computer_observe: ['Observing', 'Observed'],
  computer_list_elements: ['Listing controls', 'Listed controls'],
  computer_click: ['Clicking', 'Clicked'],
  computer_double_click: ['Double-clicking', 'Double-clicked'],
  computer_move: ['Moving pointer', 'Moved pointer'],
  computer_drag: ['Dragging', 'Dragged'],
  computer_type: ['Typing into', 'Typed into'],
  computer_key: ['Sending key', 'Sent key'],
  computer_scroll: ['Scrolling', 'Scrolled'],
  computer_focus: ['Focusing', 'Focused'],
  computer_wait: ['Waiting', 'Waited'],
  computer_place_window: ['Moving window', 'Moved window'],
  computer_sequence: ['Running computer steps', 'Ran computer steps'],
};

function withoutToolNamespace(name: string): string {
  return (
    name
      .replace(/^freebuff_sandbox__/, '')
      .replace(/^mcp__.+?__/, '')
      .replace(/^.*kory__/, '')
      .split(/[./]/)
      .pop() ?? ''
  );
}

export function normalizeToolName(name: string): string {
  return withoutToolNamespace(name).toLowerCase();
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function displayToolName(value: unknown): string {
  const name = text(value)
    .trim()
    .replace(/^freebuff_sandbox__/, '');
  return /^(?:tool|generic|unknown|unknown_tool|freebuff_tool)$/i.test(name) ? '' : name;
}

function objectInput(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** CLI meta-tools that forward to an MCP destination named in their input. */
const MCP_DISPATCHERS = ['call_mcp_tool', 'mcp_call_tool', 'invoke_mcp_tool'];
/** CLI meta-tools which only look at the tool catalog. */
const MCP_CATALOG_TOOLS = [
  'mcp_list_tools',
  'mcp_list_servers',
  'list_mcp_tools',
  'list_mcp_servers',
];

/** Name a Kory call whose destination was not recorded by what it was given. */
function toolFromInput(input: Record<string, unknown>): string {
  if (text(input.command)) return 'bash';
  if (text(input.pattern)) return 'grep';
  if (text(input.old_str ?? input.old_string) || input.edits || text(input.patch))
    return 'edit_file';
  if (text(input.path)) return text(input.content) ? 'write_file' : 'read_file';
  return '';
}

function computerReceipt(value: unknown): ComputerUseReceipt | undefined {
  const parsed = objectInput(value);
  const receipt =
    parsed?.computerUse &&
    typeof parsed.computerUse === 'object' &&
    !Array.isArray(parsed.computerUse)
      ? (parsed.computerUse as Record<string, unknown>)
      : undefined;
  return receipt && receipt.version === 1 && typeof receipt.action === 'string'
    ? (receipt as unknown as ComputerUseReceipt)
    : undefined;
}

export interface ToolDiffStats {
  added: number;
  deleted: number;
}

/** Split text into logical lines, ignoring a single trailing newline so `"a\n"` counts as 1 line. */
function splitContentLines(value: string): string[] {
  if (!value) return [];
  const normalized = value.replace(/\r\n/g, '\n');
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return trimmed.split('\n');
}

/** Compute an exact line-level diff with LCS matching so unchanged context lines
 *  are neither counted as added nor deleted. Falls back to block diff on very large
 *  hunks so the UI thread never stalls. */
export function computeLineDiff(
  before: string,
  after: string,
): { text: string; added: number; deleted: number } {
  const a = splitContentLines(before);
  const b = splitContentLines(after);
  if (a.length === 0 && b.length === 0) return { text: '', added: 0, deleted: 0 };
  if (a.length === 0) {
    return {
      text: b.map((line) => `+ ${line}`).join('\n'),
      added: b.length,
      deleted: 0,
    };
  }
  if (b.length === 0) {
    return {
      text: a.map((line) => `- ${line}`).join('\n'),
      added: 0,
      deleted: a.length,
    };
  }

  let prefix = 0;
  const maxPrefix = Math.min(a.length, b.length);
  while (prefix < maxPrefix && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  const maxSuffix = Math.min(a.length - prefix, b.length - prefix);
  while (
    suffix < maxSuffix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const lines: string[] = [];

  // Keep up to 3 lines of leading context so edits remain readable in the preview.
  const leadContext = prefix > 3 ? a.slice(prefix - 3, prefix) : a.slice(0, prefix);
  for (const line of leadContext) lines.push(`  ${line}`);

  let added = 0;
  let deleted = 0;

  if (aMid.length === 0 && bMid.length === 0) {
    // Identical content; no additions or deletions.
  } else if (aMid.length === 0) {
    for (const line of bMid) lines.push(`+ ${line}`);
    added = bMid.length;
  } else if (bMid.length === 0) {
    for (const line of aMid) lines.push(`- ${line}`);
    deleted = aMid.length;
  } else if (aMid.length * bMid.length <= 100_000) {
    const m = aMid.length;
    const n = bMid.length;
    const cols = n + 1;
    const dp = new Uint32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i--) {
      const row = i * cols;
      const nextRow = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j--) {
        if (aMid[i] === bMid[j]) {
          dp[row + j] = dp[nextRow + j + 1] + 1;
        } else {
          const down = dp[nextRow + j];
          const right = dp[row + j + 1];
          dp[row + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        lines.push(`  ${aMid[i]}`);
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
        lines.push(`- ${aMid[i]}`);
        deleted++;
        i++;
      } else {
        lines.push(`+ ${bMid[j]}`);
        added++;
        j++;
      }
    }
    while (i < m) {
      lines.push(`- ${aMid[i]}`);
      deleted++;
      i++;
    }
    while (j < n) {
      lines.push(`+ ${bMid[j]}`);
      added++;
      j++;
    }
  } else {
    for (const line of aMid) lines.push(`- ${line}`);
    for (const line of bMid) lines.push(`+ ${line}`);
    deleted = aMid.length;
    added = bMid.length;
  }

  const tailContext = suffix > 3 ? a.slice(a.length - suffix, a.length - suffix + 3) : a.slice(a.length - suffix);
  for (const line of tailContext) lines.push(`  ${line}`);

  return { text: lines.join('\n'), added, deleted };
}

/** Count added and deleted lines in a unified diff or apply_patch payload. */
function parsePatchDiffStats(patchText: string): ToolDiffStats | null {
  if (!patchText) return null;
  let added = 0;
  let deleted = 0;
  for (const line of patchText.replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++;
    else if (line.startsWith('-') && !line.startsWith('---')) deleted++;
  }
  return added > 0 || deleted > 0 ? { added, deleted } : null;
}

/** Extract an `{ oldText, newText }` pair from any common edit-item shape. */
function editItemPair(item: Record<string, unknown>): { before: string; after: string } {
  return {
    before: text(
      item.old_str ?? item.old_string ?? item.oldString ?? item.oldText ?? item.old_text ?? item.Target ?? item.TargetContent,
    ),
    after: text(
      item.new_str ?? item.new_string ?? item.newString ?? item.newText ?? item.new_text ?? item.Replacement ?? item.ReplacementContent,
    ),
  };
}

export function toolPresentation(entry: FeedEntryLocal) {
  const call = entry.metadata?.toolCall as
    { name?: string; input?: Record<string, unknown> } | undefined;
  const result = entry.metadata?.toolResult as
    | { name?: string; output?: string; isError?: boolean; computerUse?: ComputerUseReceipt }
    | undefined;
  let toolName = displayToolName(result?.name) || displayToolName(call?.name);
  let input = call?.input ?? objectInput(entry.metadata?.toolInputPreview) ?? {};
  const computerUse = result?.computerUse ?? computerReceipt(result?.output);
  const dispatcher = MCP_DISPATCHERS.includes(normalizeToolName(toolName));
  // Devin's own dispatcher. A managed turn only lets it reach Kory, so a row
  // which lost its server name is still Kory's.
  const devinDispatcher = normalizeToolName(toolName) === 'mcp_call_tool';
  const dispatcherInput = dispatcher ? input : undefined;
  const recordedMcpServer = toolName.match(/^mcp__(.+?)__/i)?.[1] ?? '';
  let mcpServer = recordedMcpServer;
  if (dispatcher) {
    // Older CLI transcripts persisted the MCP dispatcher. Prefer the actual
    // destination recorded on the call; validation diagnostics can recover it
    // even when a denied call did not retain its arguments.
    const destination =
      text(input.tool_name) ||
      text(input.toolName) ||
      text(input.ToolName) ||
      (call?.name && !MCP_DISPATCHERS.includes(normalizeToolName(call.name)) ? call.name : '');
    const diagnosticName = result?.isError
      ? text(result.output || entry.text).match(
          /\bInvalid arguments for tool\s+['"`]?([\w./-]+)/i,
        )?.[1]
      : undefined;
    toolName = destination || diagnosticName || toolName;
    mcpServer =
      text(input.server_name) ||
      text(input.serverName) ||
      text(input.ServerName) ||
      mcpServer ||
      (devinDispatcher ? 'kory' : '');
    input =
      objectInput(input.arguments) ??
      objectInput(input.Arguments) ??
      objectInput(input.args) ??
      input;
  }
  let name = normalizeToolName(toolName);
  // `kory` is Kory's own bridge, never a third-party server, although the session
  // context lists it for CLI providers. Matching it labelled every tool
  // "kory MCP · kory__…".
  const servers = getSessionMcpToolRegistry(entry.metadata?.sessionId).filter(
    (server) => server.name.toLowerCase() !== 'kory',
  );
  // A registered MCP can itself be called through Kory's CLI bridge. Resolve
  // the destination registration rather than showing the outer bridge as the
  // server which performed the work.
  const registered =
    resolveRegisteredMcpTool(toolName, servers) ||
    resolveRegisteredMcpTool(withoutToolNamespace(toolName), servers);
  if (registered) {
    mcpServer = registered.server;
    name = registered.tool;
  }
  const catalogLookup = MCP_CATALOG_TOOLS.includes(name);
  const registryAlias =
    name.startsWith('mcp_') &&
    !name.startsWith('mcp__') &&
    !catalogLookup &&
    !MCP_DISPATCHERS.includes(name);
  if (registryAlias && !registered) mcpServer = '';
  // The bridge's reserved kory__ namespace carries its server identity even
  // in older saved events which only retained the destination name.
  if (!mcpServer && !registryAlias && /(?:^|[.__/])kory__/.test(toolName)) mcpServer = 'kory';
  const isMcp = dispatcher || registryAlias || !!mcpServer;
  // Kory is transport for native operations. Resolve external registrations
  // first so a nested bridge call keeps the actual server's attribution.
  const internalBridge = !registered && !registryAlias && mcpServer.toLowerCase() === 'kory';
  if (internalBridge && MCP_DISPATCHERS.includes(name)) name = toolFromInput(input) || name;
  const unresolvedInternal = internalBridge && MCP_DISPATCHERS.includes(name);
  const nativeActivity =
    internalBridge ||
    catalogLookup ||
    (!isMcp && ['rename_session', 'manage_mcp_server', 'suggest_next_step'].includes(name));
  const displayName = internalBridge
    ? unresolvedInternal
      ? 'Tool'
      : name.replace(/_/g, ' ') || 'Tool'
    : name;
  const mcpIdentity =
    isMcp && !nativeActivity
      ? `${mcpServer ? `${mcpServer} MCP` : 'MCP tool'} · ${name === 'call_mcp_tool' ? 'identity unavailable' : name}`
      : '';
  const path = text(
    input.path ??
      input.file_path ??
      input.filepath ??
      input.target_file ??
      input.TargetFile ??
      input.AbsolutePath,
  );
  const command = text(
    input.command ??
      input.cmd ??
      input.commandLine ??
      input.command_line ??
      input.CommandLine ??
      input.script ??
      input.shell_command,
  );
  const query = text(
    input.pattern ?? input.regex ?? input.query ?? input.q ?? input.search ?? input.url,
  );
  const patch = text(input.patchText ?? input.patch ?? input.diff ?? input.input);
  const patchPaths = [...patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map(
    (match) => match[1],
  );
  // `paths` is how Freebuff's own read tools name their files.
  const files = Array.isArray(input.paths)
    ? input.paths
    : Array.isArray(input.files)
      ? input.files
      : Array.isArray(input.changes)
        ? input.changes
        : [];
  const paths = path
    ? [path]
    : patchPaths.length
      ? [...new Set(patchPaths)]
      : files.flatMap((file) => {
          const filePath =
            typeof file === 'object' && file
              ? text((file as Record<string, unknown>).path)
              : text(file);
          return filePath ? [filePath] : [];
        });
  const complete = entry.type === 'tool_result';
  const failed = result?.isError === true;
  const commandIsLong = command.length > 88;
  let action = toolName ? (complete ? 'Used' : 'Using') : complete ? 'Completed' : 'Running';
  let target = internalBridge ? displayName : toolName || 'Tool name unavailable';
  let kind: 'file' | 'command' | 'search' | 'other' | WorkspaceSurface = 'other';
  let icon: ToolIcon = 'tool';
  let intent: ToolIntent = 'use';
  const workspace = noteToolPresentation(name, input, text(result?.output), complete);

  if (unresolvedInternal) {
    action = complete ? 'Completed' : 'Running';
    target = 'tool';
  } else if (catalogLookup) {
    action = complete ? 'Checked' : 'Checking';
    target = 'available tools';
    icon = 'mcp';
  } else if (computerUse) {
    const [running, completed] = COMPUTER_ACTION_LABELS[name] ?? ['Used', 'computer'];
    action = complete ? (failed ? `${completed} failed` : completed) : running;
    target = computerUse.target
      ? `${computerUse.target.title || computerUse.target.appId} · ${computerUse.target.appId}`
      : computerUse.action.replace(/^computer_/, '').replace(/_/g, ' ');
    icon = 'computer';
    intent = 'use';
  } else if (name.startsWith('computer_')) {
    const [running, completed] = COMPUTER_ACTION_LABELS[name] ?? [
      'Using computer',
      'Used computer',
    ];
    action = complete ? (failed ? `${completed} failed` : completed) : running;
    target = text(input.appId) || text(input.windowId) || 'computer';
    icon = 'computer';
  } else if (name === 'rename_session') {
    action = complete ? 'Renamed session' : 'Renaming session';
    target =
      text(input.title) ||
      text(result?.output).match(/^Session renamed to:\s*(.+)$/)?.[1] ||
      'this chat';
    icon = 'session';
    intent = 'edit';
  } else if (name === 'transfer_session') {
    // The move is announced by the tool itself, so the row repeats the machine
    // the user will find the work on. `to`/`from` comes from the receipt.
    const moved = text(result?.output).match(/Transferred session (to|from) "([^"]+)"/);
    const preposition = moved?.[1] ?? 'to';
    action = complete
      ? `Transferred session ${preposition}`
      : `Transferring session ${preposition}`;
    target = moved?.[2] ?? 'another computer';
    icon = 'session';
    intent = 'edit';
  } else if (name === 'suggest_next_step') {
    action = complete ? 'Offered next step' : 'Offering next step';
    target = text(input.question) || 'a decision';
    icon = 'session';
    intent = 'use';
  } else if (name === 'manage_mcp_server') {
    const actions: Record<string, [string, string]> = {
      list: ['Listing', 'Listed'],
      add: ['Adding MCP server', 'Added MCP server'],
      update: ['Updating MCP server', 'Updated MCP server'],
      remove: ['Removing MCP server', 'Removed MCP server'],
      test: ['Testing MCP server', 'Tested MCP server'],
      reload: ['Reloading MCP server', 'Reloaded MCP server'],
    };
    action = actions[text(input.action)]?.[complete ? 1 : 0] ?? 'Managing MCP servers';
    target = text(input.name) || 'MCP servers';
    icon = 'mcp';
  } else if (name === 'load_skill_detail' || name === 'skill') {
    // A skill is guidance, not a file or a note: it gets its own mark and
    // names the skill that was loaded instead of the tool that read it.
    action = complete ? 'Used skill' : 'Using skill';
    icon = 'skill';
    const skillName = text(input.name) || text(input.skill);
    target = skillName ? `“${skillName}”` : 'skill';
  } else if (name === 'fetch_context') {
    action = complete ? 'Fetched context' : 'Fetching context';
    target = text(input.query) || 'conversation context';
    icon = 'context';
    intent = 'read';
  } else if (name === 'critic_review' || name === 'request_critic_review') {
    icon = 'critic';
    intent = 'review';
    action = 'Critic';
    target = complete ? (failed ? 'failed' : 'completed') : 'running';
  } else if (name === 'delegate_to_worker') {
    action = complete ? (failed ? 'Delegation failed' : 'Delegated') : 'Delegating';
    icon = 'agent';
    target = text(input.agentName) || text(input.domain) || 'agent';
  } else if (workspace) {
    kind = workspace.surface;
    ({ action, target, icon, intent } = workspace);
  } else if (name === 'ask_user' || name === 'ask_manager') {
    const you = name === 'ask_user';
    action = complete
      ? failed
        ? you
          ? 'Question failed'
          : 'Manager question failed'
        : you
          ? 'Asked you'
          : 'Asked manager'
      : you
        ? 'Asking you'
        : 'Asking manager';
    target = text(input.question) || (you ? 'a question' : 'manager');
    icon = 'ask';
  } else if (
    name === 'send_agent_message' ||
    name === 'list_agent_messages' ||
    name === 'request_manager_relay'
  ) {
    if (name === 'send_agent_message') {
      action = complete ? 'Sent message to' : 'Sending message to';
      target = text(input.toProject) || text(input.toSessionId) || text(input.toAgent) || 'agent';
    } else if (name === 'list_agent_messages') {
      action = complete ? 'Checked agent messages' : 'Checking agent messages';
      target = 'inbox';
    } else {
      action = complete ? 'Requested relay to' : 'Requesting relay to';
      target = text(input.toProject) || 'another project';
    }
    icon = 'relay';
  } else if (name === 'remember' || name === 'forget' || name === 'recall') {
    const labels: Record<string, [string, string]> = {
      remember: ['Remembering', 'Remembered'],
      forget: ['Forgetting', 'Forgot'],
      recall: ['Recalling', 'Recalled'],
    };
    const [running, completed] = labels[name];
    action = complete ? (failed ? `${completed} failed` : completed) : running;
    target = text(input.text) || text(input.query) || 'memory';
    icon = 'memory';
  } else if (name === 'create_goal' || name === 'update_goal' || name === 'edit_goal_checklist') {
    const labels: Record<string, [string, string]> = {
      create_goal: ['Creating goal', 'Created goal'],
      update_goal: ['Updating goal', 'Updated goal'],
      edit_goal_checklist: ['Updating goal plan', 'Updated goal plan'],
    };
    action = complete ? labels[name][1] : labels[name][0];
    target = text(input.objective) || text(input.message) || 'goal';
    icon = 'goal';
  } else if (
    name === 'list_workflows' ||
    name === 'start_workflow' ||
    name === 'create_workflow_draft' ||
    name === 'update_workflow'
  ) {
    const labels: Record<string, [string, string]> = {
      list_workflows: ['Listing workflows', 'Listed workflows'],
      start_workflow: ['Starting workflow', 'Started workflow'],
      create_workflow_draft: ['Drafting workflow', 'Drafted workflow'],
      update_workflow: ['Updating workflow', 'Updated workflow'],
    };
    action = complete ? labels[name][1] : labels[name][0];
    target = text(input.name) || text(input.workflow) || 'workflows';
    icon = 'workflow';
  } else if (name === 'schedule_monitor') {
    const monitorAction = text(input.action);
    const labels: Record<string, [string, string]> = {
      list: ['Listing monitors', 'Listed monitors'],
      cancel: ['Cancelling monitor', 'Cancelled monitor'],
    };
    action =
      labels[monitorAction]?.[complete ? 1 : 0] ??
      (complete ? 'Scheduled monitor' : 'Scheduling monitor');
    target =
      text(input.monitorId) ||
      (monitorAction === 'create' ? text(input.kind) || 'monitor' : monitorAction || 'monitor');
    icon = 'monitor';
  } else if (name === 'list_linked_devices' || name === 'control_linked_device') {
    action =
      name === 'list_linked_devices'
        ? complete
          ? 'Listed linked devices'
          : 'Listing linked devices'
        : complete
          ? 'Controlled linked device'
          : 'Controlling linked device';
    target = text(input.deviceId) || text(input.operation) || 'linked devices';
    icon = 'device';
  } else if (
    name === 'get_resource_budget' ||
    name === 'get_usage_summary' ||
    name === 'get_model_pricing'
  ) {
    const labels: Record<string, [string, string]> = {
      get_resource_budget: ['Checking budget', 'Checked budget'],
      get_usage_summary: ['Summarizing usage', 'Summarized usage'],
      get_model_pricing: ['Checking pricing', 'Checked pricing'],
    };
    action = complete ? labels[name][1] : labels[name][0];
    target = text(input.provider) || text(input.scope) || 'usage and budget';
    icon = 'budget';
  } else if (name === 'archive_chat') {
    action = complete ? 'Archived chat' : 'Archiving chat';
    target = text(input.title) || text(input.sessionId) || 'chat';
    icon = 'archive';
  } else if (name === 'generate_image') {
    action = complete ? 'Created image' : 'Creating image';
    target = text(input.prompt) || 'image';
    icon = 'image';
  } else if (name === 'generate_video') {
    action = complete ? 'Created video' : 'Creating video';
    target = text(input.prompt) || 'video';
    icon = 'video';
  } else if (
    name === 'manage_agents' ||
    name === 'wait_for_agents' ||
    name === 'manage_review_agents'
  ) {
    const managed = text(input.action);
    const actions: Record<string, [string, string]> = {
      list: ['Listing agents', 'Listed agents'],
      message: ['Messaging agent', 'Messaged agent'],
      cancel: ['Cancelling agent', 'Cancelled agent'],
      set_controls: ['Updating agent', 'Updated agent'],
      prune_context: ['Pruning agent context', 'Pruned agent context'],
    };
    if (name === 'manage_agents') {
      action =
        actions[managed]?.[complete ? 1 : 0] ?? (complete ? 'Managed agents' : 'Managing agents');
    } else if (name === 'wait_for_agents') {
      action = complete ? 'Joined agents' : 'Waiting for agents';
    } else {
      action = complete ? 'Reviewed agents' : 'Reviewing agents';
    }
    target = text(input.agentId) || 'agents';
    icon = 'agent';
  } else if (
    name === 'create_chat' ||
    name === 'send_to_chat' ||
    name === 'wait_for_chat' ||
    name === 'list_sessions' ||
    name === 'read_session' ||
    name === 'read_session_events' ||
    name === 'set_chat_mode' ||
    name === 'interrupt_chat'
  ) {
    const labels: Record<string, [string, string]> = {
      create_chat: ['Creating chat', 'Created chat'],
      send_to_chat: ['Sending message to chat', 'Sent message to chat'],
      wait_for_chat: ['Waiting for chat', 'Chat settled'],
      list_sessions: ['Listing chats', 'Listed chats'],
      read_session: ['Reading chat', 'Read chat'],
      read_session_events: ['Reading chat events', 'Read chat events'],
      set_chat_mode: ['Updating chat mode', 'Updated chat mode'],
      interrupt_chat: ['Stopping chat', 'Stopped chat'],
    };
    action = complete ? labels[name][1] : labels[name][0];
    target = text(input.title) || text(input.sessionId) || 'chats';
    icon = 'session';
  } else if (
    name === 'ghost_commit' ||
    name === 'git_inspect' ||
    name === 'git_switch' ||
    name === 'commit_and_create_pr' ||
    name === 'fork_chat' ||
    name === 'isolate_chat' ||
    name === 'merge_chat_back'
  ) {
    const labels: Record<string, [string, string]> = {
      ghost_commit: ['Checkpointing work', 'Checkpointed work'],
      git_inspect: ['Inspecting Git state', 'Inspected Git state'],
      git_switch: ['Switching Git state', 'Switched Git state'],
      commit_and_create_pr: ['Committing and opening PR', 'Committed and opened PR'],
      fork_chat: ['Forking chat', 'Forked chat'],
      isolate_chat: ['Isolating chat', 'Isolated chat'],
      merge_chat_back: ['Merging chat back', 'Merged chat back'],
    };
    action = complete ? labels[name][1] : labels[name][0];
    target = text(input.title) || text(input.ref) || text(input.branch) || 'workspace';
    icon = 'git';
  } else if (name === 'manage_context' || name === 'prune_context') {
    action =
      name === 'manage_context'
        ? complete
          ? 'Managed context'
          : 'Managing context'
        : complete
          ? 'Pruned context'
          : 'Pruning context';
    target = 'context';
    icon = 'context';
  } else if (name === 'manage_skill_feeding') {
    action = complete ? 'Updated skill feeding' : 'Updating skill feeding';
    target = 'skills';
    icon = 'skill';
  } else if (name === 'read_terminal') {
    action = complete ? 'Read terminal' : 'Reading terminal';
    target = text(input.terminalId) || 'terminal';
    icon = 'command';
  } else if (name === 'detect-errors' || name === 'analyze-error' || name === 'suggest-fixes') {
    const labels: Record<string, [string, string]> = {
      'detect-errors': ['Detecting errors', 'Detected errors'],
      'analyze-error': ['Analyzing error', 'Analyzed error'],
      'suggest-fixes': ['Suggesting fixes', 'Suggested fixes'],
    };
    action = complete ? labels[name][1] : labels[name][0];
    target = text(input.errorId) || text(input.language) || 'errors';
    icon = 'critic';
  } else if (/checklist/.test(name)) {
    const creating = name.startsWith('create_');
    const reading = /^(read|list)_/.test(name);
    const deleting = name.startsWith('delete_');
    action = creating
      ? complete
        ? 'Created'
        : 'Creating'
      : reading
        ? complete
          ? 'Read'
          : 'Reading'
        : deleting
          ? complete
            ? 'Deleted'
            : 'Deleting'
          : complete
            ? 'Updated'
            : 'Updating';
    icon = 'checklist';
    intent = creating ? 'create' : reading ? 'read' : deleting ? 'delete' : 'edit';
    target = text(input.title) || 'checklist';
  } else if (
    /^(read|read_file|read_files|read_subtree|view_file|view_image|read_note)$/.test(name)
  ) {
    action = complete ? 'Read' : 'Reading';
    kind = 'file';
    icon = 'file-read';
    intent = 'read';
  } else if (/^(write|write_file|write_to_file|create_note)$/.test(name)) {
    action = complete ? 'Wrote' : 'Writing';
    kind = 'file';
    icon = 'file-edit';
    intent = 'edit';
  } else if (name === 'create_file') {
    action = complete ? 'Created' : 'Creating';
    kind = 'file';
    icon = 'file-create';
    intent = 'create';
  } else if (/edit|replace|patch|^diff$|file_change|update_note/.test(name)) {
    action = complete ? 'Edited' : 'Editing';
    kind = 'file';
    icon = 'file-edit';
    intent = 'edit';
    if (
      patch &&
      /^\*\*\* Add File:/m.test(patch) &&
      !/^\*\*\* (Update|Delete) File:/m.test(patch)
    ) {
      action = complete ? 'Created' : 'Creating';
      icon = 'file-create';
      intent = 'create';
    } else if (
      patch &&
      /^\*\*\* Delete File:/m.test(patch) &&
      !/^\*\*\* (Update|Add) File:/m.test(patch)
    ) {
      action = complete ? 'Deleted' : 'Deleting';
      icon = 'file-delete';
      intent = 'delete';
    }
  } else if (name === 'delete_file') {
    action = complete ? 'Deleted' : 'Deleting';
    kind = 'file';
    icon = 'file-delete';
    intent = 'delete';
  } else if (name === 'move_file') {
    action = complete ? 'Moved' : 'Moving';
    kind = 'file';
    icon = 'file-move';
    intent = 'edit';
    const source = text(input.source ?? input.src);
    const destination = text(input.dest ?? input.destination);
    target =
      [source, destination]
        .filter(Boolean)
        .map((item) => item.split(/[/\\]/).pop())
        .join(' → ') || 'file';
  } else if (
    command ||
    /^(bash|shell|shell_manage|run_terminal_command|run_command|command_execution|exec|terminal)$/.test(
      name,
    )
  ) {
    action = complete ? 'Ran' : 'Running';
    kind = 'command';
    icon = /^git(?:\s|$)/i.test(command.trim()) ? 'git' : 'command';
    target = command || 'command';
  } else if (/grep|glob|search|find|recall/.test(name)) {
    action = complete ? 'Searched' : 'Searching';
    kind = 'search';
    icon = /web/.test(name) ? 'web' : 'search';
    intent = 'search';
    target = query || 'workspace';
  } else if (/^ls$|list_directory/.test(name)) {
    action = complete ? 'Listed' : 'Listing';
    icon = 'folder';
    intent = 'list';
    target = path || 'workspace';
  } else if (/web_fetch|read_url/.test(name)) {
    action = complete ? 'Fetched' : 'Fetching';
    // A fetch has its own mark: reusing the globe made "read this page" look
    // identical to "search the web".
    icon = 'fetch';
    intent = 'read';
    target = query || 'page';
  } else if (name === 'record_work_note') {
    action = complete ? 'Recorded' : 'Recording';
    target = text(input.title) || 'work note';
  }

  if (kind === 'file' && name !== 'move_file') {
    target =
      paths.length > 1
        ? `${paths.length} files`
        : paths[0]?.split(/[/\\]/).pop() || text(input.title) || 'file';
  }
  const oldText = text(
    input.old_string ?? input.old_str ?? input.oldText ?? input.old_text ?? input.TargetContent,
  );
  const newText = text(
    input.new_string ??
      input.new_str ??
      input.newText ??
      input.new_text ??
      input.ReplacementContent,
  );
  const content = text(input.content ?? input.contents ?? input.code);
  const isFileEditTool = kind === 'file' && /edit|replace|patch|diff/.test(name);
  const isFileWriteTool =
    kind === 'file' && /^(write|write_file|write_to_file|create_file|create_note)$/.test(name);
  const isFileDeleteTool = kind === 'file' && name === 'delete_file';

  let changes = '';
  let diffStats: ToolDiffStats | null = null;
  let usedEditsArray = false;
  let usedFilesArray = false;

  if (isFileEditTool) {
    if (patch) {
      changes = patch;
      diffStats = parsePatchDiffStats(patch);
    } else if (oldText || newText) {
      const diff = computeLineDiff(oldText, newText);
      changes = diff.text;
      if (diff.added > 0 || diff.deleted > 0) {
        diffStats = { added: diff.added, deleted: diff.deleted };
      }
    } else if (Array.isArray(input.replacements) || Array.isArray(input.edits) || Array.isArray(input.Edits)) {
      const rawList = Array.isArray(input.replacements)
        ? input.replacements
        : Array.isArray(input.edits)
          ? input.edits
          : (input.Edits as unknown[]);
      usedEditsArray = true;
      const chunks: string[] = [];
      let added = 0;
      let deleted = 0;
      for (const value of rawList) {
        const item = objectInput(value);
        if (!item) continue;
        const { before, after } = editItemPair(item);
        const diff = computeLineDiff(before, after);
        if (diff.text) chunks.push(diff.text);
        added += diff.added;
        deleted += diff.deleted;
      }
      changes = chunks.join('\n');
      if (added > 0 || deleted > 0) diffStats = { added, deleted };
    } else if (Array.isArray(input.files)) {
      // batch_edit: { files: [{ path, edits: [{ old_str, new_str }] }] }
      usedFilesArray = true;
      const fileChunks: string[] = [];
      let added = 0;
      let deleted = 0;
      for (const fileEntry of input.files) {
        const fileObj = objectInput(fileEntry);
        if (!fileObj) continue;
        const fileEdits = Array.isArray(fileObj.edits) ? fileObj.edits : [];
        const hunkTexts: string[] = [];
        for (const editEntry of fileEdits) {
          const item = objectInput(editEntry);
          if (!item) continue;
          const { before, after } = editItemPair(item);
          const diff = computeLineDiff(before, after);
          if (diff.text) hunkTexts.push(diff.text);
          added += diff.added;
          deleted += diff.deleted;
        }
        if (hunkTexts.length) {
          const filePath = text(fileObj.path);
          fileChunks.push(filePath ? `--- ${filePath}\n${hunkTexts.join('\n')}` : hunkTexts.join('\n'));
        }
      }
      changes = fileChunks.join('\n\n');
      if (added > 0 || deleted > 0) diffStats = { added, deleted };
    }
  } else if (isFileWriteTool && content) {
    const diff = computeLineDiff('', content);
    changes = diff.text;
    if (diff.added > 0) diffStats = { added: diff.added, deleted: 0 };
  } else if (isFileDeleteTool) {
    if (oldText) {
      const diff = computeLineDiff(oldText, '');
      changes = diff.text;
      if (diff.deleted > 0) diffStats = { added: 0, deleted: diff.deleted };
    }
  }
  const output = text(result?.output) || (failed ? entry.text : '');
  if (!diffStats && isFileWriteTool && output) {
    const wroteMatch = output.match(/\bWrote\s+(\d+)\s+lines?\b/i);
    if (wroteMatch) {
      const count = Number.parseInt(wroteMatch[1], 10);
      if (Number.isFinite(count) && count > 0) diffStats = { added: count, deleted: 0 };
    }
  }
  const hiddenKeys = new Set([
    'path',
    'file_path',
    'filepath',
    'target_file',
    'TargetFile',
    'AbsolutePath',
  ]);
  if (internalBridge && input === dispatcherInput) {
    for (const key of [
      'server_name',
      'serverName',
      'ServerName',
      'tool_name',
      'toolName',
      'ToolName',
    ]) {
      hiddenKeys.add(key);
    }
  }
  const fields = Object.entries(input).filter(
    ([key, value]) => !hiddenKeys.has(key) && value !== undefined,
  );
  // Keep secondary parameters available without repeating the command or diff.
  const primaryKeys = new Set([
    'command',
    'cmd',
    'commandLine',
    'command_line',
    'CommandLine',
    'script',
    'shell_command',
    'workdir',
    'workingDirectory',
    'cwd',
    'old_string',
    'old_str',
    'oldText',
    'old_text',
    'TargetContent',
    'new_string',
    'new_str',
    'newText',
    'new_text',
    'ReplacementContent',
    ...(changes && usedEditsArray ? ['replacements', 'edits', 'Edits'] : []),
    ...(changes && usedFilesArray ? ['files'] : []),
    'content',
    'contents',
    'code',
    'patchText',
    'patch',
    'diff',
    'input',
  ]);
  const additionalFields =
    failed && kind !== 'command' ? fields : fields.filter(([key]) => !primaryKeys.has(key));
  const workingDirectory = text(input.workdir ?? input.workingDirectory ?? input.cwd);
  if (isMcp && kind === 'other' && !workspace && !nativeActivity && icon === 'tool') {
    icon = 'mcp';
    const integration = mcpIntegrationLabel(mcpServer);
    action = complete
      ? integration
        ? `Used ${integration} integration`
        : 'Used MCP tool'
      : integration
        ? `Using ${integration} integration`
        : 'Using MCP tool';
    target = name === 'call_mcp_tool' ? 'MCP tool · identity unavailable' : name;
  }
  return {
    name,
    toolName,
    displayName,
    mcpServer,
    mcpIdentity,
    internalBridge,
    nativeActivity,
    action,
    failureLabel:
      name === 'rename_session' ? 'Rename session failed' : `${displayName || 'Tool'} failed`,
    target: target.replace(/\s+/g, ' ').trim(),
    kind,
    icon,
    intent,
    workspace: workspace !== null,
    input,
    paths,
    command,
    commandIsLong,
    output,
    changes,
    diffStats,
    content,
    fields,
    additionalFields,
    failed,
    complete,
    workingDirectory,
    computerUse,
  };
}
