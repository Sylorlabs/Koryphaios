// Live transcript tail for Devin `-p` runs.
//
// The CLI persists every step to <devinHome>/.local/share/devin/cli/sessions.db
// while it runs: `message_nodes` (assistant text/thinking, and one `tool` node
// per finished call carrying the result) and `tool_call_state` (the call ledger
// plus progress updates). Polling it surfaces reasoning, text, and tool activity
// DURING the turn — without it the provider could only emit the ATIF export
// after process exit, so a multi-minute turn showed a dead transcript the whole
// time.
//
// The `tool` message node is the authoritative result: `tool_call_state`'s
// update row is a progress record and often carries no text at all, which used
// to render a finished call as "No output was reported." even though the CLI
// had recorded the output a few rows later.
//
// The ATIF export stays authoritative: everything the tail emits is
// deduplicated against it at the end (tool ids differ between the DB and ATIF,
// so identity is tool name + canonical input). Every failure is fail-open —
// the tail is an enhancement, never a turn dependency.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { providerLog } from '../logger';
import type { ProviderEvent } from './types';

interface DevinChatMessage {
  role?: string;
  content?: unknown;
  thinking?: { thinking?: string } | string;
  /** Set on `role: 'tool'` nodes: the call this node is the result of. */
  tool_call_id?: string;
  metadata?: { extensions?: Record<string, unknown> };
}

interface DevinToolCallJson {
  toolCallId?: string;
  title?: string;
  rawInput?: unknown;
  _meta?: Record<string, unknown>;
}

interface DevinToolCallUpdateJson {
  toolCallId?: string;
  status?: string;
  content?: unknown;
  rawOutput?: unknown;
  _meta?: Record<string, unknown>;
}

type SqliteDatabase = import('bun:sqlite').Database;

/** Canonical JSON for cross-source dedup (key order differs between the CLI's
 *  serialization and ours). */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`)
    .join(',')}}`;
}

function toolEventKey(name: string | undefined, inputJson: string | undefined): string {
  let input: unknown = null;
  try {
    input = inputJson ? JSON.parse(inputJson) : null;
  } catch {
    input = inputJson ?? null;
  }
  return `${name ?? ''}|${stableJson(input)}`;
}

function textContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === 'string') {
      if (item) parts.push(item);
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const block = item as { type?: string; text?: string; content?: unknown };
    if (typeof block.text === 'string' && block.text) {
      parts.push(block.text);
      continue;
    }
    if (block.type !== 'content') continue;
    const nested =
      typeof block.content === 'string'
        ? block.content
        : block.content && typeof block.content === 'object'
          ? (block.content as { text?: unknown }).text
          : undefined;
    if (typeof nested === 'string' && nested) parts.push(nested);
  }
  return parts.join('\n');
}

function thinkingText(thinking: DevinChatMessage['thinking']): string {
  if (typeof thinking === 'string') return thinking;
  return thinking?.thinking ?? '';
}

function toolName(call: DevinToolCallJson): string {
  // For MCP calls the inference name is only the dispatcher (`mcp_call_tool`).
  const destination = call._meta?.['cognition.ai/toolName'];
  if (typeof destination === 'string' && destination.startsWith('mcp__')) return destination;
  const meta = call._meta?.['cognition.ai/inferenceToolName'];
  return (typeof meta === 'string' && meta) || call.title || 'unknown';
}

function rawOutputText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

function updateOutput(update: DevinToolCallUpdateJson): {
  output: string;
  isError: boolean;
  done: boolean;
} {
  const done = update.status === 'completed' || update.status === 'failed';
  const rejected = update._meta?.['cognition.ai/rejected'] === true;
  const isError = update.status === 'failed' || rejected;
  // ACP progress updates carry rendered blocks in `content` and the raw tool
  // payload in `rawOutput`; either one is the result when the other is absent.
  const output = textContent(update.content) || rawOutputText(update.rawOutput);
  return { output, isError, done };
}

/** Characters of one live text block released per drain. Devin persists a
 *  whole reasoning or answer step as a single message node, so emitting the
 *  node verbatim dumps hundreds of characters at once after a long silent
 *  generation gap. Releasing bounded slices on each poll (the provider
 *  polls every 100ms) turns that dump into visible progressive streaming
 *  without inventing text the CLI has not written yet. */
const LIVE_TAIL_SLICE_CHARS = 180;

/** Split text into a head slice of at most limit code points, preferring a
 *  word boundary so slices never cut a word or a surrogate pair. */
function takeTextSlice(text: string, limit: number): { head: string; rest: string } {
  const points = Array.from(text);
  if (points.length <= limit) return { head: text, rest: '' };
  let cut = limit;
  for (let i = limit; i > limit * 0.4; i--) {
    if (/\s/.test(points[i] ?? '')) {
      cut = i + 1;
      break;
    }
  }
  return { head: points.slice(0, cut).join(''), rest: points.slice(cut).join('') };
}

export class DevinLiveTail {
  private db: SqliteDatabase | null = null;
  private dbTried = false;
  private lastNodeRow = 0;
  private lastToolRow = 0;
  private readonly pendingTools = new Map<
    string,
    { name: string; input: string; done?: boolean; isError?: boolean }
  >();
  /** Results seen in `tool` message nodes before their call row was read. */
  private readonly toolResults = new Map<string, { output: string; isError: boolean }>();
  private readonly resolvedToolIds = new Set<string>();
  private readonly emittedToolKeys = new Set<string>();
  private readonly emittedThinking = new Set<string>();
  private readonly emittedContent = new Set<string>();
  /** Collected events not yet released by drain(), in transcript order. A
   *  large text event stays at the head across drains while its slices are
   *  released one per poll, so later events never overtake earlier text. */
  private pendingEvents: ProviderEvent[] = [];
  emittedAnyContent = false;

  constructor(private readonly devinHome: string) {}

  /** A tool the CLI started and has not finished yet. A call whose state row
   *  already completed but whose `tool` node has not been read counts as
   *  finished: nothing is running, the result is only still being collected. */
  get hasOpenToolCall(): boolean {
    for (const tool of this.pendingTools.values()) if (!tool.done) return true;
    return false;
  }

  private get dbPath(): string {
    return join(this.devinHome, '.local', 'share', 'devin', 'cli', 'sessions.db');
  }

  /** Call right before spawning the CLI so rows from earlier turns in the same
   *  per-session home are skipped. */
  snapshot(): void {
    const db = this.open();
    if (!db) return;
    try {
      this.lastNodeRow =
        (
          db.query('SELECT MAX(row_id) AS m FROM message_nodes').get() as {
            m: number | null;
          } | null
        )?.m ?? 0;
      this.lastToolRow =
        (
          db.query('SELECT MAX(rowid) AS m FROM tool_call_state').get() as {
            m: number | null;
          } | null
        )?.m ?? 0;
    } catch (err) {
      providerLog.debug({ err: String(err) }, 'Devin live tail snapshot failed — tail disabled');
      this.close();
    }
  }

  private open(): SqliteDatabase | null {
    if (this.db) return this.db;
    // The CLI creates sessions.db on its first write, which may be after our
    // first drain — only a real open failure permanently disables the tail.
    if (!existsSync(this.dbPath)) return null;
    if (this.dbTried) return null;
    this.dbTried = true;
    try {
      const { Database } = require('bun:sqlite') as typeof import('bun:sqlite');
      this.db = new Database(this.dbPath, { readonly: true });
      return this.db;
    } catch (err) {
      providerLog.debug({ err: String(err) }, 'Devin live tail could not open sessions.db');
      return null;
    }
  }

  private close(): void {
    try {
      this.db?.close();
    } catch {
      /* best effort */
    }
    this.db = null;
    this.dbTried = false;
  }

  /** Poll for rows appended since the last drain; yields them as events.
   *  Large text blocks are released one slice per call (see
   *  LIVE_TAIL_SLICE_CHARS); the remainder follows on later drains. */
  drain(): ProviderEvent[] {
    this.collect();
    return this.releaseSliced();
  }

  private collect(): void {
    const db = this.open();
    if (!db) return;
    const events = this.pendingEvents;
    try {
      const nodes = db
        .query('SELECT row_id, chat_message FROM message_nodes WHERE row_id > ? ORDER BY row_id')
        .all(this.lastNodeRow) as Array<{ row_id: number; chat_message: string }>;
      for (const node of nodes) {
        this.lastNodeRow = Math.max(this.lastNodeRow, node.row_id);
        let msg: DevinChatMessage;
        try {
          msg = JSON.parse(node.chat_message) as DevinChatMessage;
        } catch {
          continue;
        }
        if (msg.role === 'tool') {
          this.collectToolResult(msg, events);
          continue;
        }
        if (msg.role !== 'assistant') continue;
        const thinking = thinkingText(msg.thinking).trim();
        if (thinking && !this.emittedThinking.has(thinking)) {
          this.emittedThinking.add(thinking);
          events.push({ type: 'thinking_delta', thinking });
        }
        const content = textContent(msg.content).trim();
        if (content && !this.emittedContent.has(content)) {
          this.emittedContent.add(content);
          this.emittedAnyContent = true;
          events.push({ type: 'content_delta', content });
        }
      }
    } catch (err) {
      providerLog.debug({ err: String(err) }, 'Devin live tail message poll failed');
    }
    try {
      const calls = db
        .query(
          'SELECT rowid, tool_call_id, tool_call_json, tool_call_update_json FROM tool_call_state WHERE rowid > ? ORDER BY rowid',
        )
        .all(this.lastToolRow) as Array<{
        rowid: number;
        tool_call_id: string;
        tool_call_json: string | null;
        tool_call_update_json: string | null;
      }>;
      for (const row of calls) {
        this.lastToolRow = Math.max(this.lastToolRow, row.rowid);
        this.handleToolRow(row.tool_call_id, row.tool_call_json, row.tool_call_update_json, events);
      }
      if (this.pendingTools.size > 0) {
        const ids = [...this.pendingTools.keys()].slice(0, 200);
        const placeholders = ids.map(() => '?').join(',');
        const updates = db
          .query(
            `SELECT tool_call_id, tool_call_update_json FROM tool_call_state WHERE tool_call_id IN (${placeholders}) AND tool_call_update_json IS NOT NULL`,
          )
          .all(...ids) as Array<{ tool_call_id: string; tool_call_update_json: string }>;
        for (const row of updates) {
          this.handleToolRow(row.tool_call_id, null, row.tool_call_update_json, events);
        }
      }
    } catch (err) {
      providerLog.debug({ err: String(err) }, 'Devin live tail tool poll failed');
    }
  }

  /** Release queued events in order, pacing oversized text blocks: small
   *  events pass through immediately, one slice of a large block per drain,
   *  and nothing behind the block is released until it has fully drained. */
  private releaseSliced(): ProviderEvent[] {
    const out: ProviderEvent[] = [];
    while (this.pendingEvents.length > 0) {
      const head = this.pendingEvents[0]!;
      const text =
        head.type === 'content_delta'
          ? head.content
          : head.type === 'thinking_delta'
            ? head.thinking
            : undefined;
      if (text === undefined || text.length <= LIVE_TAIL_SLICE_CHARS) {
        out.push(head);
        this.pendingEvents.shift();
        continue;
      }
      const { head: slice, rest } = takeTextSlice(text, LIVE_TAIL_SLICE_CHARS);
      out.push(
        head.type === 'content_delta' ? { ...head, content: slice } : { ...head, thinking: slice },
      );
      this.pendingEvents[0] =
        head.type === 'content_delta'
          ? { type: 'content_delta', content: rest }
          : { type: 'thinking_delta', thinking: rest };
      break;
    }
    return out;
  }

  /** Final drain after process exit — flush any still-pending tool calls so
   *  they are never dropped, then release the handle. */
  drainFinal(): ProviderEvent[] {
    this.collect();
    const events = this.pendingEvents;
    for (const [id, tool] of [...this.pendingTools]) {
      // Whatever never reported text still gets a row: a call the CLI ran must
      // not vanish from the transcript at turn end.
      this.emitToolResult(id, tool, '', tool.isError === true, events);
    }
    this.pendingTools.clear();
    this.toolResults.clear();
    this.pendingEvents = [];
    this.close();
    return events;
  }

  /** The CLI records each finished call as a `role: 'tool'` message node whose
   *  content is the authoritative output and whose
   *  `chisel/tool_result_meta.success` flag is the failure signal. */
  private collectToolResult(msg: DevinChatMessage, events: ProviderEvent[]): void {
    const toolCallId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id : '';
    if (!toolCallId || this.resolvedToolIds.has(toolCallId)) return;
    const extensions = msg.metadata?.extensions;
    const meta =
      extensions && typeof extensions['chisel/tool_result_meta'] === 'object'
        ? (extensions['chisel/tool_result_meta'] as { success?: unknown })
        : undefined;
    const output = textContent(msg.content) || rawOutputText(msg.content);
    const isError = meta?.success === false;
    const pending = this.pendingTools.get(toolCallId);
    if (pending) {
      this.emitToolResult(toolCallId, pending, output, isError, events);
      return;
    }
    // The result was written before its call row was read; hold it until the
    // row arrives so the row keeps its real name and arguments.
    this.toolResults.set(toolCallId, { output, isError });
  }

  private emitToolResult(
    toolCallId: string,
    tool: { name: string; input: string },
    output: string,
    isError: boolean,
    events: ProviderEvent[],
  ): void {
    if (this.resolvedToolIds.has(toolCallId)) return;
    this.resolvedToolIds.add(toolCallId);
    this.pendingTools.delete(toolCallId);
    this.toolResults.delete(toolCallId);
    events.push({
      type: 'tool_executed',
      toolCallId,
      toolName: tool.name,
      toolInput: tool.input,
      toolOutput: output.slice(0, 8_000),
      isError,
    });
    this.emittedToolKeys.add(toolEventKey(tool.name, tool.input));
  }

  private handleToolRow(
    toolCallId: string,
    callJson: string | null,
    updateJson: string | null,
    events: ProviderEvent[],
  ): void {
    let call: DevinToolCallJson = {};
    if (callJson) {
      try {
        call = JSON.parse(callJson) as DevinToolCallJson;
      } catch {
        /* keep defaults */
      }
    }
    const known = this.pendingTools.get(toolCallId);
    const name = toolName(call);
    const input = callJson ? JSON.stringify(call.rawInput ?? {}) : (known?.input ?? '{}');
    if (callJson) {
      // The call row is written when the tool starts; its result is a later
      // update row or `tool` message node. Reasoning is over now, even though
      // the call is held until the result arrives so the feed can show it
      // complete.
      if (!known) events.push({ type: 'thinking_stop' });
      this.pendingTools.set(toolCallId, { name, input });
      const recorded = this.toolResults.get(toolCallId);
      if (recorded) {
        this.emitToolResult(toolCallId, { name, input }, recorded.output, recorded.isError, events);
        return;
      }
    }
    if (!updateJson) return;
    let update: DevinToolCallUpdateJson = {};
    try {
      update = JSON.parse(updateJson) as DevinToolCallUpdateJson;
    } catch {
      return;
    }
    const { output, isError, done } = updateOutput(update);
    if (!done) return;
    const entry = this.pendingTools.get(toolCallId) ?? known ?? { name, input };
    if (output) {
      this.emitToolResult(toolCallId, entry, output, isError, events);
      return;
    }
    // The call completed but its state row recorded no text. The output lives in
    // the call's `tool` message node, so hold the row for it instead of showing
    // a finished call with "No output was reported." midway through the turn.
    this.pendingTools.set(toolCallId, { ...entry, done: true, isError });
  }

  /** Remove ATIF-export events the live tail already emitted so the final
   *  replay does not duplicate them. Thinking/content dedupe by exact text.
   *  Tool calls cannot be matched field-wise — the DB stores the raw call
   *  input while ATIF carries the normalized/wrapped form — but the DB's
   *  tool_call_state is the CLI's complete record of every call, so once the
   *  tail has emitted any tool events the export's are dropped wholesale. */
  dedupeExportEvents(exportEvents: ProviderEvent[]): ProviderEvent[] {
    const dropAllToolEvents = this.emittedToolKeys.size > 0;
    return exportEvents.filter((event) => {
      if (event.type === 'thinking_delta') return !this.emittedThinking.has(event.thinking ?? '');
      if (event.type === 'content_delta') return !this.emittedContent.has(event.content ?? '');
      if (event.type === 'tool_executed') return !dropAllToolEvents;
      return true;
    });
  }
}
