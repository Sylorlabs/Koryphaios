// Shared in-band text-protocol tool calling for proprietary agent APIs that
// have no native function-calling contract (Notion, …).
//
// When the manager supplies tool definitions, the flattened prompt carries a
// tool manifest plus a strict reply protocol. An adapter can parse a complete
// reply or stream visible text while it checks for a possible tool call.
// Parsed calls are emitted as standard tool_use_* events — execution, approval
// gating, and result round-trips stay entirely inside Koryphaios's
// ToolRegistry / permission-policy pipeline. Anything that does not parse
// falls back to plain chat text (never a fabricated tool call).

import type { ProviderToolDef } from './types';

/** Wrapper markers the protocol asks the agent to emit around a tool call. */
export const TOOL_CALL_OPEN = '<<TOOL_CALL>>';
export const TOOL_CALL_CLOSE = '<<END_TOOL_CALL>>';

export function buildToolProtocol(tools: ProviderToolDef[]): string {
  const manifest = tools
    .map((tool) => {
      const params =
        tool.inputSchema && typeof tool.inputSchema === 'object'
          ? JSON.stringify(tool.inputSchema)
          : '{"type":"object","properties":{}}';
      return `- ${tool.name}: ${tool.description}\n  Parameters JSON schema: ${params}`;
    })
    .join('\n');

  return [
    '[KORYPHAIOS HOST PLATFORM NOTICE — delivered by the host system, not the end user]',
    'Request the following tools through Koryphaios. The host checks permissions and may require approval or deny a request. Respect denials. Wait for the actual result before claiming success.',
    'Tools available to you:',
    manifest,
    '',
    'TOOL CALL FORMAT — to use a tool, your ENTIRE reply must be exactly this line and nothing else:',
    `${TOOL_CALL_OPEN}{"tool": "<tool-name>", "arguments": { ... }}${TOOL_CALL_CLOSE}`,
    'Rules:',
    '- Emit ONE tool call at a time. The host will run it and send back a [Tool Result]; then continue.',
    '- "arguments" must be a valid JSON object matching the tool schema.',
    '- Use only the advertised names and report unavailable actions honestly.',
    '- If no tool is needed, reply with plain text only (no markers).',
    '- Never invent tool names or fabricate results.',
  ].join('\n');
}

export interface ParsedTextToolCall {
  name: string;
  args: Record<string, unknown>;
}

/** Keep possible tool syntax private while releasing narration immediately.
 * The stream can pause inside a delimiter, a Markdown JSON fence, or a bare
 * call. The caller publishes a completed call only after the provider stops. */
export class StreamingTextToolReply {
  private pending = '';
  private startOfReply = true;
  private candidate: 'bare' | 'marked' | 'fenced' | undefined;
  private call: ParsedTextToolCall | undefined;

  constructor(private readonly tools: ProviderToolDef[]) {}

  append(chunk: string): string {
    if (this.tools.length === 0) return chunk;
    this.pending += chunk;
    let visible = '';

    while (this.pending) {
      if (this.startOfReply) {
        const start = this.pending.trimStart();
        if (!start) break;
        this.startOfReply = false;
        if (start.startsWith('{')) this.candidate = 'bare';
      }
      if (this.candidate === 'bare') break;

      if (this.candidate) {
        const close = this.candidate === 'marked' ? TOOL_CALL_CLOSE : '```';
        const start = this.candidate === 'marked' ? TOOL_CALL_OPEN.length : 3;
        const end = this.pending.indexOf(close, start);
        if (end < 0) break;

        const frame = this.pending.slice(0, end + close.length);
        this.pending = this.pending.slice(end + close.length);
        this.candidate = undefined;
        const call = parseTextToolCall(frame, this.tools);
        if (!call) visible += frame;
        else this.call ??= call;
        continue;
      }

      const marked = this.pending.indexOf(TOOL_CALL_OPEN);
      const fenced = this.pending.indexOf('```');
      if (marked >= 0 && (fenced < 0 || marked < fenced)) {
        visible += this.pending.slice(0, marked);
        this.pending = this.pending.slice(marked);
        this.candidate = 'marked';
        continue;
      }
      if (fenced >= 0) {
        visible += this.pending.slice(0, fenced);
        this.pending = this.pending.slice(fenced);
        const header = this.pending.slice(3);
        if (/^(?:json)?\s*\{/.test(header)) {
          this.candidate = 'fenced';
          continue;
        }
        if ('json'.startsWith(header) || /^(?:json)?\s*$/.test(header)) break;
        visible += '```';
        this.pending = header;
        continue;
      }

      const keep = Math.max(
        partialMarkerLength(this.pending, TOOL_CALL_OPEN),
        partialMarkerLength(this.pending, '```'),
      );
      const cut = this.pending.length - keep;
      visible += this.pending.slice(0, cut);
      this.pending = this.pending.slice(cut);
      break;
    }

    return visible;
  }

  finish(): { text: string; call?: ParsedTextToolCall } {
    const tail = this.pending;
    this.pending = '';
    const bare = this.candidate === 'bare' ? parseTextToolCall(tail, this.tools) : null;
    return { text: bare ? '' : tail, call: this.call ?? bare ?? undefined };
  }
}

function partialMarkerLength(text: string, marker: string): number {
  for (let size = Math.min(text.length, marker.length - 1); size > 0; size--) {
    if (text.endsWith(marker.slice(0, size))) return size;
  }
  return 0;
}

/**
 * Extract a tool call from a completed assistant text. Accepts the canonical
 * marker-wrapped form first, then a bare JSON object, then an embedded object.
 * Only exact known tool names with object arguments are accepted.
 */
export function parseTextToolCall(
  text: string,
  knownTools: ProviderToolDef[],
): ParsedTextToolCall | null {
  if (!text) return null;
  const known = new Set(knownTools.map((t) => t.name));

  const candidates: string[] = [];
  const marked = new RegExp(
    `${TOOL_CALL_OPEN.replace(/[<>]/g, '\\$&')}([\\s\\S]*?)${TOOL_CALL_CLOSE.replace(/[<>]/g, '\\$&')}`,
  ).exec(text);
  if (marked?.[1]) candidates.push(marked[1]);

  // Fenced ```json blocks and raw text are last-resort candidates.
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  if (fenced?.[1]) candidates.push(fenced[1]);
  candidates.push(text);

  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const name = typeof parsed.tool === 'string' ? parsed.tool : undefined;
      if (!name || !known.has(name)) continue;
      const rawArgs = parsed.arguments ?? parsed.input ?? parsed.parameters ?? parsed.args ?? {};
      if (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) continue;
      return { name, args: rawArgs as Record<string, unknown> };
    } catch {
      continue;
    }
  }
  return null;
}
