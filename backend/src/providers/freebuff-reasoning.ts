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
let textBudget = 64 * 1024;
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
        const key = file + '|' + (message.id || messageIndex) + '|' + (block.thinkingId || index);
        // A saved, completed message is history; an unfinished one can still grow.
        const done = message.isComplete === true;
        if (block.textType !== 'reasoning') {
          // Answer text grows in place while the step runs. Only the unseen
          // growth is returned (its offsets live in the same map under a
          // '#text' key), so a live poll costs the delta, not the whole answer.
          const from = seen.get(key + '#text') || 0;
          const text = block.content.slice(from, from + textBudget);
          textBudget -= text.length;
          blocks.push({kind: 'text', key, from, text, done, tail: block.content.trim().slice(-200)});
          return;
        }
        const from = seen.get(key) || 0;
        const text = block.content.slice(from, from + budget);
        budget -= text.length;
        blocks.push({kind: 'reasoning', key, from, text, done});
      }
    });
  });
}
process.stdout.write(JSON.stringify(blocks));
`;

export type FreebuffChatBlock =
  | { kind: 'reasoning'; key: string; from: number; text: string; done: boolean }
  | { kind: 'text'; key: string; from: number; text: string; tail: string; done: boolean }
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
    if (block.kind === 'text')
      return (
        typeof block.key === 'string' &&
        typeof block.text === 'string' &&
        typeof block.tail === 'string' &&
        Number.isSafeInteger(block.from)
      );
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
  /** Answer text the log reported that the live poll had not streamed yet. */
  text: ProviderEvent[];
  /** Some of the row's answer had already streamed live before it was logged. */
  covered: boolean;
  /** The row was a step this tracker owns, so `text` is its whole answer. */
  settled: boolean;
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

/** Length of the longest common prefix of two strings. */
function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let index = 0;
  while (index < limit && a.charCodeAt(index) === b.charCodeAt(index)) index++;
  return index;
}

export class FreebuffReasoningTracker {
  /** Characters already emitted per block, shared with the reader so each poll
   *  returns only growth: reasoning keys, and `#text` keys for answer text. */
  private readonly seen = new Map<string, number>();
  /** Blocks already attributed to an earlier step. */
  private cursor = 0;
  /** Answer text emitted so far per text block, until its step settles it. */
  private readonly emittedText = new Map<string, string>();
  /** Blocks saved before this turn started: history, never live text. */
  private readonly history = new Set<string>();
  /** Every answer character emitted live since the last settled step, in
   *  order: the exact prefix a log row is reconciled against. */
  private liveText = '';
  /** Text blocks whose step has settled: their later growth is not re-emitted. */
  private readonly settled = new Set<string>();

  constructor(
    private readonly read: (seen: ReadonlyMap<string, number>) => Promise<FreebuffChatBlock[]>,
    private readonly wait: (ms: number) => Promise<void>,
    private readonly attempts = 10,
  ) {}

  /**
   * Mark everything already in the chat as history. A resumed session's file
   * starts with earlier turns, which must never be replayed as live text.
   */
  async baseline(): Promise<void> {
    try {
      for (const block of await this.read(this.seen))
        if (block.kind !== 'tool' && block.done) this.history.add(block.key);
    } catch {
      // No chat file yet: a fresh session starts empty, so nothing is history.
    }
  }

  /** Consume a block's unseen growth. Overlap means the file was rewritten, so
   *  only the part past what was already emitted is taken. */
  private take(key: string, from: number, text: string): string {
    const consumed = this.seen.get(key) ?? 0;
    if (from > consumed || !text) return '';
    const fresh = text.slice(consumed - from);
    if (fresh) this.seen.set(key, consumed + fresh.length);
    return fresh;
  }

  /**
   * Stream a running step's reasoning and answer text. The chat file is saved on
   * its own cadence, so this is best-effort display: a failed read is silence,
   * and the finished step's log row stays authoritative.
   */
  async live(): Promise<ProviderEvent[]> {
    let blocks: FreebuffChatBlock[];
    try {
      blocks = await this.read(this.seen);
    } catch {
      return [];
    }
    const events: ProviderEvent[] = [];
    let index = -1;
    for (const block of blocks) {
      index++;
      if (block.kind === 'reasoning') {
        const text = this.take(block.key, block.from, block.text);
        if (!this.history.has(block.key) && text.trim()) events.push(...reasoningEvents(text));
      } else if (block.kind === 'text') {
        const key = `${block.key}#text`;
        // A block of an already-settled step, of an earlier turn, or one saved
        // after its step was logged is consumed silently: it was published.
        if (this.history.has(block.key) || this.settled.has(block.key) || index < this.cursor) {
          this.take(key, block.from, block.text);
          continue;
        }
        const text = this.take(key, block.from, block.text);
        if (!text) continue;
        this.emittedText.set(block.key, (this.emittedText.get(block.key) ?? '') + text);
        this.liveText += text;
        events.push({ type: 'content_delta', content: text });
      }
    }
    return events;
  }

  /**
   * The CLI saves the chat shortly after it logs a step, so wait (bounded) until
   * the file shows this step. Reasoning is display evidence: a read failure
   * never fails the turn.
   */
  async step(
    row: Record<string, unknown>,
    published?: string | null,
  ): Promise<FreebuffStepReasoning> {
    const result: FreebuffStepReasoning = {
      lead: [],
      beforeTool: new Map(),
      text: [],
      covered: false,
      settled: false,
    };
    const step = freebuffStepFromLogRow(row);
    if (!step) return result;
    result.settled = true;
    // The answer this row publishes: the caller's exact string when given
    // (it may come from `lastMessage` or `structuredOutput`), else the row's.
    const answer = published === undefined ? step.response : (published ?? '');
    const ids = new Set(step.toolCallIds);
    let blocks: FreebuffChatBlock[] = [];
    for (let attempt = 1; ; attempt++) {
      try {
        blocks = await this.read(this.seen);
      } catch {
        // Reasoning is display-only, but the answer still settles below: with
        // nothing streamed live, the log row is the whole response.
        break;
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
    // Text blocks this step owns, in file order.
    const ownedKeys: string[] = [];
    for (let index = 0; index < end; index++) {
      const block = blocks[index]!;
      if (block.kind === 'reasoning') {
        const text = this.take(block.key, block.from, block.text);
        if (text.trim()) pending.push(...reasoningEvents(text));
        continue;
      }
      if (block.kind === 'text') ownedKeys.push(block.key);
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
    // The log row is authoritative for this step's text: emit only what the
    // live poll had not streamed, so nothing is duplicated or silently lost.
    const shown = commonPrefixLength(this.liveText, answer);
    result.covered = shown > 0;
    const tail = answer.slice(shown);
    this.liveText = '';
    if (tail.trim()) result.text = [{ type: 'content_delta', content: tail }];
    for (const key of ownedKeys) {
      this.settled.add(key);
      this.emittedText.delete(key);
    }
    // The CLI times the step, not the thought. Report it once per step, so a
    // step with several thoughts does not read as several times as long.
    const first = [result.lead, ...result.beforeTool.values()]
      .flat()
      .find((event) => event.type === 'thinking_stop');
    if (first && step.durationMs !== undefined) first.stepMs = step.durationMs;
    return result;
  }
}
