import type { FeedEntryLocal } from '$lib/types';
import {
  noteToolPresentation,
  type ToolIntent,
  type WorkspaceIcon,
  type WorkspaceSurface,
} from './note-tool-presentation';
import { sessionStore } from '$lib/stores/sessions.svelte';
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
  | 'usage'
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

/** Canonical snake_case key for tool names and input fields. */
function snakeCase(value: string): string {
  return value
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase();
}

export function normalizeToolName(name: string): string {
  return snakeCase(withoutToolNamespace(name));
}

const FILE_READ_ALIASES = new Set([
  'read',
  'readfile',
  'file_read',
  'view',
  'view_file',
  'view_read_file',
  'view_code_item',
  'view_file_outline',
  'open_file',
  'cat',
  'notebook_read',
]);

export function normalizeNativeToolName(name: string): string {
  return FILE_READ_ALIASES.has(name) ? 'read_file' : name;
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

function normalizeKey(key: string): string {
  return snakeCase(key);
}

const FILE_PATH_KEYS = [
  'path',
  'file_path',
  'filepath',
  'file',
  'filename',
  'file_name',
  'target_file',
  'targetfile',
  'target_path',
  'absolute_path',
  'abs_path',
  'full_path',
  'source_path',
  'destination_path',
  'directory_path',
  'dir_path',
  'directory',
  'dir',
  'folder',
  'folder_path',
  'search_path',
  'search_directory',
  'search_dir',
  'root_path',
  'workspace_path',
  'workspace_file',
  'relative_path',
  'project_path',
  'resource',
  'uri',
  'file_location',
  'notebook_path',
  'base_path',
];
const FILE_PATH_KEY_SET = new Set(FILE_PATH_KEYS);
const FILE_LIST_KEYS = [
  'paths',
  'files',
  'file_paths',
  'filepaths',
  'file_names',
  'target_files',
  'uris',
  'locations',
  'changes',
  'resources',
  'directories',
  'dirs',
  'folders',
  'search_paths',
  'roots',
];
const COMMAND_KEYS = [
  'command',
  'cmd',
  'command_line',
  'script',
  'shell_command',
  'command_text',
  'bash_command',
  'exec_command',
  'full_command',
  'terminal_command',
];
const SEARCH_KEYS = [
  'pattern',
  'regex',
  'query',
  'q',
  'search',
  'search_term',
  'term',
  'needle',
  'glob_pattern',
  'pattern_text',
];
const URL_KEYS = ['url', 'href', 'endpoint', 'link', 'target_url'];
const PATCH_KEYS = ['patch_text', 'patch', 'diff', 'patch_content', 'input'];
const EDIT_ARRAY_KEYS = ['replacements', 'edits', 'replacement_chunks', 'chunks'];
const CONTENT_KEYS = [
  'content',
  'contents',
  'code',
  'code_content',
  'text_content',
  'file_content',
  'file_text',
  'new_content',
  'body',
];
const OLD_KEYS = [
  'old_string',
  'old_str',
  'old_text',
  'oldtext',
  'target_content',
  'target',
  'before',
  'old',
  'original_text',
];
const NEW_KEYS = [
  'new_string',
  'new_str',
  'new_text',
  'newtext',
  'replacement_content',
  'replacement',
  'after',
  'new',
];
const MOVE_SOURCE_KEYS = [
  'source',
  'src',
  'source_path',
  'old_path',
  'from',
  'old_name',
  'original_path',
];
const MOVE_DEST_KEYS = ['dest', 'destination', 'destination_path', 'new_path', 'to', 'new_name'];
const WORKDIR_KEYS = ['workdir', 'working_directory', 'working_dir', 'cwd'];
const WRAPPER_KEYS = new Set([
  'arguments',
  'args',
  'params',
  'parameters',
  'payload',
  'tool_input',
  'toolinput',
  'raw_input',
  'rawinput',
  'input_data',
  'input',
]);
const SIGNAL_KEYS = new Set([
  ...FILE_PATH_KEYS,
  ...FILE_LIST_KEYS,
  ...COMMAND_KEYS,
  ...SEARCH_KEYS,
  ...URL_KEYS,
  ...PATCH_KEYS,
  ...EDIT_ARRAY_KEYS,
  ...CONTENT_KEYS,
  ...OLD_KEYS,
  ...NEW_KEYS,
  ...MOVE_SOURCE_KEYS,
  ...MOVE_DEST_KEYS,
  ...WORKDIR_KEYS,
  'server_name',
  'tool_name',
  'skill',
  'title',
  'name',
  'question',
  'objective',
  'message',
  'prompt',
  'session_id',
  'agent_id',
  'device_id',
  'operation',
  'provider',
  'scope',
  'action',
  'kind',
  'monitor_id',
  'error_id',
  'language',
  'workflow',
  'terminal_id',
  'ref',
  'branch',
  'app_id',
  'window_id',
  'element_id',
  'domain',
  'agent_name',
  'to_project',
  'to_session_id',
  'to_agent',
  'text',
]);
const EXCLUDED_PATH_SCAN_KEYS = new Set([
  ...COMMAND_KEYS,
  ...SEARCH_KEYS,
  ...URL_KEYS,
  ...PATCH_KEYS,
  ...CONTENT_KEYS,
  ...OLD_KEYS,
  ...NEW_KEYS,
  'text',
  'title',
  'description',
  'question',
  'prompt',
  'message',
  'objective',
  'error',
  'output',
]);

function normalizedMap(input: Record<string, unknown>): Map<string, unknown> {
  const map = new Map<string, unknown>();
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    const normalized = normalizeKey(key);
    if (!map.has(normalized)) map.set(normalized, value);
  }
  return map;
}

function hasSignalField(input: Record<string, unknown>): boolean {
  return Object.entries(input).some(([key, value]) => {
    const normalized = normalizeKey(key);
    if (normalized === 'input') return typeof value === 'string';
    return SIGNAL_KEYS.has(normalized);
  });
}

function unwrapInput(value: unknown): Record<string, unknown> | undefined {
  let current = objectInput(value);
  if (!current) return undefined;
  for (let depth = 0; depth < 4; depth++) {
    if (hasSignalField(current)) break;
    const wrapperKey = Object.keys(current).find((key) => WRAPPER_KEYS.has(normalizeKey(key)));
    if (!wrapperKey) break;
    const nested = objectInput(current[wrapperKey]);
    if (!nested) break;
    current = nested;
  }
  return current;
}

function pickText(map: Map<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = map.get(key);
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

function pickArray(map: Map<string, unknown>, keys: readonly string[]): unknown[] {
  for (const key of keys) {
    const value = map.get(key);
    if (Array.isArray(value)) return value;
  }
  return [];
}

function looksLikePath(value: string): boolean {
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    /[\r\n]/.test(trimmed) ||
    /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
  ) {
    return false;
  }
  return /[/\\]/.test(trimmed) || /\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(trimmed);
}

function collectPathStrings(
  value: unknown,
  depth: number,
  allowBareStrings: boolean,
  out: string[],
): void {
  if (depth > 4 || value === undefined || value === null) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed && (allowBareStrings || looksLikePath(trimmed))) out.push(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPathStrings(item, depth + 1, allowBareStrings, out);
    return;
  }
  const object = objectInput(value);
  if (!object) return;
  const map = normalizedMap(object);
  const nested = pickText(map, FILE_PATH_KEYS);
  if (nested && (allowBareStrings || looksLikePath(nested))) {
    out.push(nested);
    return;
  }
  for (const [key, nestedValue] of map) {
    if (FILE_LIST_KEYS.includes(key) || WRAPPER_KEYS.has(key)) {
      collectPathStrings(nestedValue, depth + 1, false, out);
    }
  }
}

function findFallbackPath(input: Record<string, unknown>): string {
  for (const [key, value] of Object.entries(input)) {
    if (EXCLUDED_PATH_SCAN_KEYS.has(normalizeKey(key))) continue;
    if (typeof value === 'string' && looksLikePath(value)) return value.trim();
  }
  return '';
}

const READ_FILE_RE =
  /^(?:read|readfile|readfiles|file_read|notebook_read)$|^(?:read|view|open|get|show|cat|load)_(?:[a-z0-9]+_)*(?:file|files|image|content|contents|document|source|code|subtree|outline|text|notebook|media|asset|note)(?:_[a-z0-9]+)*$/;
const CREATE_FILE_RE = /^(?:create_file|new_file|createfile|newfile|file_create)$/;
const WRITE_FILE_RE =
  /^(?:write|write_file|write_to_file|writefile|file_write|create_note)$|^(?:write|save|put|store)_(?:[a-z0-9]+_)*(?:file|files|document|content|contents|text|note)(?:_[a-z0-9]+)*$/;
const EDIT_FILE_RE = /edit|replace|patch|^diff$|file_change|update_note|modify/;
const DELETE_FILE_RE =
  /^(?:delete|remove|erase|unlink|rm)_(?:[a-z0-9]+_)*(?:file|files|directory|path|note)(?:_[a-z0-9]+)*$/;
const MOVE_FILE_RE =
  /^(?:move|rename|mv)_(?:[a-z0-9]+_)*(?:file|files|path|directory|folder|note)(?:_[a-z0-9]+)*$/;
const COMMAND_TOOL_RE =
  /^(?:bash|sh|zsh|shell|shell_manage|terminal|terminal_execute|exec|run_command|run_shell_command|run_terminal_command|execute_command|execute_bash|execute_shell|command_execution|bash_command|shell_command|shell_exec|exec_command|run_cmd|cmd|powershell|start_process|run_process|terminal_command|bash_exec)$/;
const SEARCH_TOOL_RE = /grep|glob|search|find|recall|locate/;
const LIST_TOOL_RE =
  /^(?:ls|list|tree|dir)$|^(?:list|show|get|read|view)_(?:[a-z0-9]+_)*(?:dir|dirs|directory|directories|folder|folders|files|tree|workspace|entries)(?:_[a-z0-9]+)*$|^(?:directory_tree|file_tree)$/;
const FETCH_TOOL_RE =
  /^(?:web_?fetch|fetch|fetch_(?:url|page|content)|read_url(?:_content)?|http_(?:get|fetch)|browse(?:_url)?|open_url|read_(?:webpage|web_page|page)|web_read|url_fetch|get_url)$/;

function isFileishToolName(name: string): boolean {
  return (
    READ_FILE_RE.test(name) ||
    CREATE_FILE_RE.test(name) ||
    WRITE_FILE_RE.test(name) ||
    EDIT_FILE_RE.test(name) ||
    DELETE_FILE_RE.test(name) ||
    MOVE_FILE_RE.test(name) ||
    LIST_TOOL_RE.test(name)
  );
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
  const map = normalizedMap(input);
  if (pickText(map, COMMAND_KEYS)) return 'bash';
  if (pickText(map, SEARCH_KEYS)) return 'grep';
  if (
    pickText(map, OLD_KEYS) ||
    pickText(map, NEW_KEYS) ||
    pickText(map, PATCH_KEYS) ||
    pickArray(map, EDIT_ARRAY_KEYS).length > 0
  ) {
    return 'edit_file';
  }
  if (pickText(map, URL_KEYS)) return 'web_fetch';
  const explicit = pickText(map, FILE_PATH_KEYS);
  if (explicit) return pickText(map, CONTENT_KEYS) ? 'write_file' : 'read_file';
  for (const key of FILE_LIST_KEYS) {
    const value = map.get(key);
    if (value === undefined) continue;
    const collected: string[] = [];
    collectPathStrings(value, 0, key !== 'changes' && key !== 'locations', collected);
    if (collected.length) return pickText(map, CONTENT_KEYS) ? 'write_file' : 'read_file';
  }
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
  while (suffix < maxSuffix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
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

  const tailContext =
    suffix > 3 ? a.slice(a.length - suffix, a.length - suffix + 3) : a.slice(a.length - suffix);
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
      item.old_str ??
        item.old_string ??
        item.oldString ??
        item.oldText ??
        item.old_text ??
        item.Target ??
        item.TargetContent,
    ),
    after: text(
      item.new_str ??
        item.new_string ??
        item.newString ??
        item.newText ??
        item.new_text ??
        item.Replacement ??
        item.ReplacementContent,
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
  if (!isMcp || internalBridge) {
    name = normalizeNativeToolName(name);
    input = unwrapInput(input) ?? input;
  }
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
  // Only an exact session catalog match may provide branding. A lookalike
  // server name or output string cannot choose an asset.
  const mcpRegistryId = registered && !nativeActivity
    ? servers.find((server) => server.name === registered.server &&
      server.tools?.includes(registered.tool))?.registryId : undefined;
  const mcpIdentity =
    isMcp && !nativeActivity
      ? `${mcpServer ? `${mcpServer} MCP` : 'MCP tool'} · ${name === 'call_mcp_tool' ? 'identity unavailable' : name}`
      : '';
  const args = normalizedMap(input);
  const path = pickText(args, FILE_PATH_KEYS);
  const command = pickText(args, COMMAND_KEYS);
  const query = pickText(args, SEARCH_KEYS) || pickText(args, URL_KEYS);
  const patch = pickText(args, PATCH_KEYS);
  const patchPaths = [...patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map(
    (match) => match[1],
  );
  const pathList = path ? [path] : patchPaths;
  if (pathList.length === 0) {
    for (const key of FILE_LIST_KEYS) {
      collectPathStrings(args.get(key), 0, key !== 'changes', pathList);
    }
  }
  const paths = [...new Set(pathList)];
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
  } else if ((!isMcp || internalBridge) && [
    'connect_custom_provider','manage_settings','manage_desktop_ui','manage_memory',
    'search_chats','shell_manage','list_media_models','view_image',
  ].includes(name)) {
    const details: Record<string, [ToolIcon, string, string, string]> = {
      connect_custom_provider: ['network','Connecting provider','Connected provider','provider'],
      manage_settings: ['properties','Managing settings','Managed settings','settings'],
      manage_desktop_ui: ['computer','Managing desktop','Managed desktop','desktop'],
      manage_memory: ['memory','Managing memory','Managed memory','memory'],
      search_chats: ['search','Searching chats','Searched chats','chats'],
      shell_manage: ['command','Managing shell','Managed shell','terminal'],
      list_media_models: ['image','Listing media models','Listed media models','media models'],
      view_image: ['image','Viewing image','Viewed image','image'],
    };
    const mapped = details[name];
    icon = mapped[0]; action = mapped[complete ? 2 : 1];
    target = path || query || text(input.name) || text(input.sessionId) || mapped[3];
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
  } else if (name === 'load_skill_detail' || name === 'remind_of_skill' || name === 'skill') {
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
  } else if (name === 'delegate_to_worker' || (!isMcp && name === 'create_agent')) {
    action = name === 'create_agent' ? (complete ? 'Created agent' : 'Creating agent') : complete ? (failed ? 'Delegation failed' : 'Delegated') : 'Delegating';
    icon = 'agent';
    intent = 'create';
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
    icon = name === 'get_usage_summary' ? 'usage' : 'budget';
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
    // Agents address chats by id, but the user should see the chat's name as
    // the sidebar shows it. Prefer the live store title, then the title line
    // read_session prints, and only fall back to the raw id.
    const chatId = text(input.sessionId);
    const outputTitle = text(result?.output)
      .match(/^title:\s*(.+)$/m)?.[1]
      ?.trim();
    const submittedTargetTitle = text(result?.output)
      .match(/(?:Turn started|Queued) in [\"“]([^\"”]+)[\"”]/)?.[1]
      ?.trim();
    target =
      name === 'list_sessions'
        ? ''
        : text(input.title) ||
          (chatId ? sessionStore.getSession(chatId)?.title?.trim() : '') ||
          submittedTargetTitle ||
          outputTitle ||
          chatId ||
          'chats';
    icon = name === 'create_chat' ? 'agent' : 'session';
    if (name === 'create_chat') intent = 'create';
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
  } else if (name === 'detect_errors' || name === 'analyze_error' || name === 'suggest_fixes') {
    const labels: Record<string, [string, string]> = {
      detect_errors: ['Detecting errors', 'Detected errors'],
      analyze_error: ['Analyzing error', 'Analyzed error'],
      suggest_fixes: ['Suggesting fixes', 'Suggested fixes'],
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
  } else if (READ_FILE_RE.test(name) || name === 'read_subtree') {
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
  } else if (command || COMMAND_TOOL_RE.test(name)) {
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
    icon = 'note';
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
    } else if (
      Array.isArray(input.replacements) ||
      Array.isArray(input.edits) ||
      Array.isArray(input.Edits)
    ) {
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
          fileChunks.push(
            filePath ? `--- ${filePath}\n${hunkTexts.join('\n')}` : hunkTexts.join('\n'),
          );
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
  const hiddenKeys = new Set<string>();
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
    ([key, value]) =>
      !hiddenKeys.has(key) &&
      !(paths.length && FILE_PATH_KEY_SET.has(normalizeKey(key)) && value === path) &&
      value !== undefined,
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
  // Registered connector operations can carry both their brand and a
  // readable action badge. This is display-only; it never grants a tool.
  if (registered && !nativeActivity && intent === 'use') {
    const verb = snakeCase(registered.tool).split('_')[0];
    const externalIntents: Partial<Record<string, ToolIntent>> = {
      get:'read', read:'read', fetch:'read', list:'list', search:'search', find:'search',
      create:'create', add:'create', update:'edit', edit:'edit', delete:'delete', remove:'delete',
    };
    intent = externalIntents[verb] ?? intent;
  }
  return {
    name,
    toolName,
    displayName,
    mcpServer,
    mcpIdentity,
    mcpRegistryId,
    internalBridge,
    nativeActivity,
    action,
    failureLabel:
      icon === 'file-read' && (!isMcp || internalBridge)
        ? 'Read file failed'
        : name === 'rename_session'
          ? 'Rename session failed'
          : `${displayName || 'Tool'} failed`,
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
