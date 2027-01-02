// ACP (Agent Client Protocol) wire types, permission policy and session-update
// mapping shared by every ACP-driven provider (opencode, generic `acp:<id>`).
//
// Transport lives in ./client.ts. Nothing in this module touches processes,
// credentials or configuration.

// Optional read-only inventory evidence never authorizes ACP model selection.
import type { HermesReadOnlyModelInventory } from './hermes-model-inventory';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface AcpStdioMcpServer {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export type AcpPromptBlock =
  { type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string };

/** System instructions supplied at session creation when the agent advertises
 *  sessionCapabilities.systemPrompt. ACP v1 accepts text blocks only. */
export interface AcpSystemPrompt {
  mode: 'append' | 'override';
  content: Array<{ type: 'text'; text: string }>;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  type: string;
  currentValue?: string;
  options?: Array<{ value: string; name?: string; description?: string }>;
  description?: string;
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentCapabilities?: {
    loadSession?: boolean;
    mcpCapabilities?: { http?: boolean; sse?: boolean };
    promptCapabilities?: { image?: boolean; embeddedContext?: boolean };
    sessionCapabilities?: Record<string, unknown>;
  };
  authMethods?: Array<{ id?: string; name?: string }>;
  agentInfo?: { name?: string; version?: string };
}

export interface AcpNewSessionResult {
  sessionId: string;
  configOptions?: AcpConfigOption[];
  /** Only for a separately scope-verified Hermes inventory reader; not selection. */
  reportedHermesInventory?: HermesReadOnlyModelInventory;
}

export interface AcpPromptResult {
  stopReason?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    thoughtTokens?: number;
  };
}

export type AcpSessionEvent =
  | { type: 'agent_message_chunk'; text: string }
  | { type: 'agent_thought_chunk'; text: string }
  | {
      type: 'tool_call';
      toolCallId: string;
      name: string;
      title?: string;
      kind?: string;
      status?: string;
      rawInput?: Record<string, unknown>;
      content?: Array<{ type: string; content?: { type: string; text?: string } }>;
      rawOutput?: unknown;
      locations?: Array<{ path?: string }>;
    }
  | {
      type: 'tool_call_update';
      toolCallId: string;
      name?: string;
      title?: string;
      kind?: string;
      status?: string;
      rawInput?: Record<string, unknown>;
      content?: Array<{ type: string; content?: { type: string; text?: string } }>;
      rawOutput?: unknown;
      locations?: Array<{ path?: string }>;
    }
  | {
      type: 'usage_update';
      used?: number;
      size?: number;
      cost?: { amount?: number; currency?: string };
      /** Per-inference-request token evidence agents may publish in `_meta`
       * (Devin: `cognition.ai/inputTokens` / `cognition.ai/outputTokens`). */
      inputTokens?: number;
      outputTokens?: number;
    }
  | { type: 'available_commands_update' }
  | { type: 'unknown'; sessionUpdate: string };

export interface AcpPermissionRequest {
  sessionId: string;
  toolCall?: {
    toolCallId?: string;
    name?: string;
    title?: string;
    kind?: string;
    status?: string;
    rawInput?: Record<string, unknown>;
  };
  options?: Array<{ optionId: string; name?: string; kind?: string }>;
}

export type AcpPermissionDecision =
  /** Select the first allow option; fall back to approving once by kind. */
  | { action: 'allow' }
  /** Select the first reject option; fall back to cancelled. */
  | { action: 'reject' };

/**
 * Per-agent permission profile. Every profile answers `session/request_permission`
 * fail-closed: anything that is not explicitly read-like is rejected, because the
 * Kory MCP bridge is the only mutation path Kory can enforce.
 *
 * - `bridge-only` (default): read / search / fetch / think / other / switch_mode
 *   are allowed. native edit / delete / move / execute are rejected.
 * - `read-only`: read / search / think only. Fetch and other kinds are rejected
 *   too, so a turn cannot reach the network or dispatch untyped native tools.
 */
export type AcpPermissionProfile = 'bridge-only' | 'read-only';

export const ACP_PERMISSION_PROFILES: readonly AcpPermissionProfile[] = [
  'bridge-only',
  'read-only',
] as const;

const BRIDGE_ONLY_KINDS = new Set(['read', 'search', 'fetch', 'think', 'other', 'switch_mode']);
const READ_ONLY_KINDS = new Set(['read', 'search', 'think']);

export function decideAcpPermission(
  request: AcpPermissionRequest,
  profile: AcpPermissionProfile = 'bridge-only',
): AcpPermissionDecision {
  // The Kory MCP bridge is itself the enforcement boundary. Devin reports its
  // dispatcher as kind=execute even when the destination is kory__bash; rejecting
  // on that kind would disable the very tools the bridge-only profile exists to
  // allow. Native execute/edit calls still fail closed below.
  if (profile === 'bridge-only' && isKoryBridgeToolCall(request)) return { action: 'allow' };
  const kind = (request.toolCall?.kind ?? 'other').toLowerCase();
  const allowed = profile === 'read-only' ? READ_ONLY_KINDS : BRIDGE_ONLY_KINDS;
  return allowed.has(kind) ? { action: 'allow' } : { action: 'reject' };
}

function isKoryBridgeToolName(name: string | undefined): boolean {
  if (!name) return false;
  const normalized = name.toLowerCase();
  return normalized.startsWith('kory__') || normalized.includes('mcp__kory__');
}

function isKoryBridgeToolCall(request: AcpPermissionRequest): boolean {
  const toolCall = request.toolCall as Record<string, unknown> | undefined;
  if (!toolCall) return false;
  const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined;
  if (
    rawInput?.server_name === 'kory' ||
    isKoryBridgeToolName(typeof rawInput?.tool_name === 'string' ? rawInput.tool_name : undefined)
  ) {
    return true;
  }
  const meta = isRecord(toolCall._meta) ? toolCall._meta : undefined;
  const names = [
    typeof toolCall.name === 'string' ? toolCall.name : undefined,
    typeof meta?.['cognition.ai/toolName'] === 'string'
      ? (meta['cognition.ai/toolName'] as string)
      : undefined,
    typeof meta?.['codebuddy.ai/toolName'] === 'string'
      ? (meta['codebuddy.ai/toolName'] as string)
      : undefined,
  ];
  return names.some(isKoryBridgeToolName);
}

/** Pick the option id the client should answer with for a decision. */
export function pickAcpPermissionOption(
  decision: AcpPermissionDecision,
  options: AcpPermissionRequest['options'] | undefined,
): { optionId?: string; cancelled?: boolean } {
  const list = options ?? [];
  const isAllow = (kind: string) => kind.startsWith('allow');
  const isReject = (kind: string) => kind.startsWith('reject');
  if (decision.action === 'allow') {
    const allow = list.find((o) => o.kind && isAllow(o.kind.toLowerCase()));
    return allow ? { optionId: allow.optionId } : { cancelled: true };
  }
  const reject = list.find((o) => o.kind && isReject(o.kind.toLowerCase()));
  return reject ? { optionId: reject.optionId } : { cancelled: true };
}

// ─── session/update mapping ──────────────────────────────────────────────────

/** ACP has no portable tool-name field of its own. CodeBuddy and Devin publish
 *  the destination in `_meta`; Devin also records its MCP dispatcher separately
 *  as cognition.ai/inferenceToolName. Prefer that dispatcher when the raw input
 *  carries server_name/tool_name so recordedToolIdentity can unwrap the real
 *  destination exactly like the print-mode transcript does. */
function toolNameOf(record: Record<string, unknown>): string | undefined {
  if (typeof record.name === 'string') return record.name;
  const meta = isRecord(record._meta) ? record._meta : undefined;
  const rawInput = isRecord(record.rawInput) ? record.rawInput : undefined;
  const inference = meta?.['cognition.ai/inferenceToolName'];
  if (
    inference === 'mcp_call_tool' &&
    typeof rawInput?.tool_name === 'string' &&
    typeof rawInput?.server_name === 'string'
  ) {
    return inference;
  }
  for (const key of ['cognition.ai/toolName', 'codebuddy.ai/toolName']) {
    const value = meta?.[key];
    if (typeof value === 'string') return value;
  }
  // Devin's non-dispatcher inference tools (mcp_list_tools, exec, grep, …)
  // carry no destination meta and no portable name; the inference name is the
  // most accurate identity available. Dispatcher calls without their rawInput
  // destination still degrade to 'mcp_call_tool' rather than vanishing.
  if (typeof inference === 'string' && inference) return inference;
  return undefined;
}

/** Conservative probe for the optional systemPrompt capability. The stable
 *  schema is still rolling out across agents, so accept the plain advertised
 *  shapes and otherwise leave the instructions in the prompt body. */
export function acpSystemPromptModeSupported(
  init: AcpInitializeResult,
  mode: 'append' | 'override',
): boolean {
  const capabilities = init.agentCapabilities?.sessionCapabilities;
  const systemPrompt = isRecord(capabilities?.systemPrompt) ? capabilities.systemPrompt : undefined;
  if (!systemPrompt) return false;
  if (systemPrompt[mode] === true) return true;
  const modes = systemPrompt.modes ?? systemPrompt.mode;
  if (Array.isArray(modes)) return modes.includes(mode);
  if (isRecord(modes)) {
    const entry = modes[mode];
    return entry === true || isRecord(entry);
  }
  return false;
}

/** Translate one `session/update` into a typed event. Returns null for kinds the
 *  adapter does not consume. */
export function mapSessionUpdate(update: Record<string, unknown>): AcpSessionEvent | null {
  const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
  const record = update as Record<string, unknown>;
  switch (kind) {
    case 'agent_message_chunk': {
      const content = record.content as { text?: string } | undefined;
      const text = typeof content?.text === 'string' ? content.text : '';
      return text ? { type: 'agent_message_chunk', text } : null;
    }
    case 'agent_thought_chunk': {
      const content = record.content as { text?: string } | undefined;
      const text = typeof content?.text === 'string' ? content.text : '';
      return text ? { type: 'agent_thought_chunk', text } : null;
    }
    case 'tool_call': {
      const toolCallId = typeof record.toolCallId === 'string' ? record.toolCallId : '';
      if (!toolCallId) return null;
      return {
        type: 'tool_call',
        toolCallId,
        name: toolNameOf(record) ?? '',
        title: typeof record.title === 'string' ? record.title : undefined,
        kind: typeof record.kind === 'string' ? record.kind : undefined,
        status: typeof record.status === 'string' ? record.status : undefined,
        rawInput: isRecord(record.rawInput) ? record.rawInput : undefined,
        content: normalizeContent(record.content),
        rawOutput: record.rawOutput,
        locations: normalizeLocations(record.locations),
      };
    }
    case 'tool_call_update': {
      const toolCallId = typeof record.toolCallId === 'string' ? record.toolCallId : '';
      if (!toolCallId) return null;
      return {
        type: 'tool_call_update',
        toolCallId,
        name: toolNameOf(record),
        title: typeof record.title === 'string' ? record.title : undefined,
        kind: typeof record.kind === 'string' ? record.kind : undefined,
        status: typeof record.status === 'string' ? record.status : undefined,
        rawInput: isRecord(record.rawInput) ? record.rawInput : undefined,
        content: normalizeContent(record.content),
        rawOutput: record.rawOutput,
        locations: normalizeLocations(record.locations),
      };
    }
    case 'usage_update': {
      const cost = isRecord(record.cost) ? record.cost : undefined;
      const meta = isRecord(record._meta) ? record._meta : undefined;
      return {
        type: 'usage_update',
        used: typeof record.used === 'number' ? record.used : undefined,
        size: typeof record.size === 'number' ? record.size : undefined,
        cost: cost
          ? {
              amount: typeof cost.amount === 'number' ? cost.amount : undefined,
              currency: typeof cost.currency === 'string' ? cost.currency : undefined,
            }
          : undefined,
        inputTokens:
          typeof meta?.['cognition.ai/inputTokens'] === 'number'
            ? (meta['cognition.ai/inputTokens'] as number)
            : undefined,
        outputTokens:
          typeof meta?.['cognition.ai/outputTokens'] === 'number'
            ? (meta['cognition.ai/outputTokens'] as number)
            : undefined,
      };
    }
    case 'available_commands_update':
      return { type: 'available_commands_update' };
    default:
      return { type: 'unknown', sessionUpdate: kind };
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeLocations(value: unknown): Array<{ path?: string }> | undefined {
  if (!Array.isArray(value)) return undefined;
  const locations = value
    .map((entry) =>
      isRecord(entry) && typeof entry.path === 'string' ? { path: entry.path } : null,
    )
    .filter((entry): entry is { path: string } => !!entry);
  return locations.length > 0 ? locations : undefined;
}

function normalizeContent(
  value: unknown,
): Array<{ type: string; content?: { type: string; text?: string } }> | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: Array<{ type: string; content?: { type: string; text?: string } }> = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const content = isRecord(entry.content) ? entry.content : undefined;
    out.push({
      type: typeof entry.type === 'string' ? entry.type : 'content',
      content: content
        ? {
            type: typeof content.type === 'string' ? content.type : 'text',
            text: typeof content.text === 'string' ? content.text : undefined,
          }
        : undefined,
    });
  }
  return out;
}
