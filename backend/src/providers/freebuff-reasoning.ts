/**
 * Freebuff's reasoning. `log.jsonl` never records it: the CLI keeps reasoning
 * only in its own `chat-messages.json`, as root-level
 * `{ type: 'text', textType: 'reasoning' }` blocks between the text and tool
 * blocks of the answer. The log still decides when a step happened; this module
 * supplies the reasoning that led to that step's text and tools.
 */
import type { ProviderEvent } from './types';

// Read INSIDE bwrap, for the same symlink reason as the log reader. Only
// reasoning text, tool call ids and short text tails leave the sandbox.
export const FREEBUFF_CHAT_READER = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const [root, rawSeen] = process.argv.slice(1);
const seen = new Map(JSON.parse(rawSeen));
const files = [];
let visited = 0;
function visit(dir, depth = 0) {
  if (depth > 12 || ++visited > 256) return;
  if (!fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory()) return;
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) visit(file, depth + 1);
    else if (entry.isFile() && entry.name === 'chat-messages.json') files.push(file);
  }
}
visit(root);
const blocks = [];
let budget = 256 * 1024;
for (const file of files.sort()) {
  let messages;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (fs.fstatSync(fd).size > 32 * 1024 * 1024) continue;
    messages = JSON.parse(fs.readFileSync(fd, 'utf8'));
  } catch { continue; } finally { fs.closeSync(fd); }
  if (!Array.isArray(messages)) continue;
  messages.forEach((message, messageIndex) => {
    if (!message || message.variant !== 'ai' || !Array.isArray(message.blocks)) return;
    message.blocks.forEach((block, index) => {
      if (!block) return;
      if (block.type === 'tool' && typeof block.toolCallId === 'string') {
        blocks.push({kind: 'tool', id: block.toolCallId});
      } else if (block.type === 'text' && typeof block.content === 'string') {
        if (block.textType !== 'reasoning') {
          blocks.push({kind: 'text', tail: block.content.trim().slice(-200)});
          return;
        }
        const key = file + '|' + (message.id || messageIndex) + '|' + (block.thinkingId || index);
        const from = seen.get(key) || 0;
        const text = block.content.slice(from, from + budget);
        budget -= text.length;
        blocks.push({kind: 'reasoning', key, from, text});
      }
    });
  });
}
process.stdout.write(JSON.stringify(blocks));
`;

export type FreebuffChatBlock =
  | { kind: 'reasoning'; key: string; from: number; text: string }
  | { kind: 'text'; tail: string }
  | { kind: 'tool'; id: string };

export async function readFreebuffChatBlocks(
  runtime: { bunBinary: string; exec: FreebuffExec },
  root: string,
  seen: ReadonlyMap<string, number>,
): Promise<FreebuffChatBlock[]> {
  const raw = await runtime.exec(
    runtime.bunBinary,
    ['-e', FREEBUFF_CHAT_READER, root, JSON.stringify([...seen])],
    { timeout: 10_000 },
  );
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((block): block is FreebuffChatBlock => {
    if (!block || typeof block !== 'object') return false;
    if (block.kind === 'tool') return typeof block.id === 'string';
    if (block.kind === 'text') return typeof block.tail === 'string';
    return (
      block.kind === 'reasoning' &&
      typeof block.key === 'string' &&
      typeof block.text === 'string' &&
      Number.isSafeInteger(block.from)
    );
  });
}

type FreebuffExec = (
  file: string,
  args: string[],
  options?: { timeout?: number },
) => Promise<string>;

export interface FreebuffStepReasoning {
  /** Reasoning that came before the step's text. */
  lead: ProviderEvent[];
  /** Reasoning that came between the step's text and one of its tool calls. */
  beforeTool: Map<string, ProviderEvent[]>;
}

/** A finished block whose duration the CLI does not record. */
function reasoningEvents(text: string): ProviderEvent[] {
  return [
    { type: 'thinking_delta', thinking: text },
    { type: 'thinking_stop', timeUnknown: true },
  ];
}

/** Only the root agent's finished steps (and the main prompt) own reasoning. */
export function freebuffStepFromLogRow(
  row: Record<string, unknown>,
): { toolCallIds: string[]; response: string; durationMs?: number } | null {
  const msg = typeof row.msg === 'string' ? row.msg : '';
  const data =
    row.data && typeof row.data === 'object' ? (row.data as Record<string, unknown>) : {};
  const rootStep = msg.startsWith('End agent ') && data.agentId === 'main-agent';
  if (!rootStep && msg !== 'Main prompt finished') return null;
  const toolCallIds = (Array.isArray(data.toolCalls) ? data.toolCalls : []).flatMap((call) =>
    call && typeof call.toolCallId === 'string' ? [call.toolCallId as string] : [],
  );
  return {
    toolCallIds,
    response: typeof data.fullResponse === 'string' ? data.fullResponse.trim() : '',
    ...(typeof data.duration === 'number' && data.duration > 0
      ? { durationMs: data.duration }
      : {}),
  };
}

export class FreebuffReasoningTracker {
  /** Characters already emitted per reasoning block. */
  private readonly seen = new Map<string, number>();
  /** Blocks already attributed to an earlier step. */
  private cursor = 0;

  constructor(
    private readonly read: (seen: ReadonlyMap<string, number>) => Promise<FreebuffChatBlock[]>,
    private readonly wait: (ms: number) => Promise<void>,
    private readonly attempts = 10,
  ) {}

  /**
   * The CLI saves the chat shortly after it logs a step, so wait (bounded) until
   * the file shows this step. Reasoning is display evidence: a read failure
   * never fails the turn.
   */
  async step(row: Record<string, unknown>): Promise<FreebuffStepReasoning> {
    const result: FreebuffStepReasoning = { lead: [], beforeTool: new Map() };
    const step = freebuffStepFromLogRow(row);
    if (!step) return result;
    const ids = new Set(step.toolCallIds);
    let blocks: FreebuffChatBlock[] = [];
    for (let attempt = 1; ; attempt++) {
      try {
        blocks = await this.read(this.seen);
      } catch {
        return result;
      }
      const saved = ids.size
        ? blocks.some((block) => block.kind === 'tool' && ids.has(block.id))
        : !step.response ||
          blocks.some(
            (block) => block.kind === 'text' && !!block.tail && step.response.includes(block.tail),
          );
      if (saved || attempt >= this.attempts) break;
      await this.wait(150);
    }
    const lastTool = blocks.findLastIndex((block) => block.kind === 'tool' && ids.has(block.id));
    // A step whose tools have no block of their own (hidden tools) owns the rest.
    const end = lastTool < 0 ? blocks.length : lastTool + 1;
    let pending: ProviderEvent[] = [];
    let leadClosed = false;
    for (let index = 0; index < end; index++) {
      const block = blocks[index]!;
      if (block.kind === 'reasoning') {
        const consumed = this.seen.get(block.key) ?? 0;
        if (block.from !== consumed || !block.text) continue;
        this.seen.set(block.key, consumed + block.text.length);
        if (block.text.trim()) pending.push(...reasoningEvents(block.text));
        continue;
      }
      const marker = block.kind === 'text' || ids.has(block.id);
      if (index < this.cursor || !marker) continue;
      if (!leadClosed) result.lead = pending;
      else if (block.kind === 'tool') result.beforeTool.set(block.id, pending);
      else continue;
      leadClosed = true;
      pending = [];
    }
    if (!leadClosed) result.lead = pending;
    else result.lead.push(...pending);
    this.cursor = Math.max(this.cursor, end);
    // The CLI times the step, not the thought. Report it once per step, so a
    // step with several thoughts does not read as several times as long.
    const first = [result.lead, ...result.beforeTool.values()]
      .flat()
      .find((event) => event.type === 'thinking_stop');
    if (first && step.durationMs !== undefined) first.stepMs = step.durationMs;
    return result;
  }
}
