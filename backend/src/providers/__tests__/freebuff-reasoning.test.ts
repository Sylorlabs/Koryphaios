/**
 * Row and file shapes below are the ones Freebuff 0.2.38 writes (the model and
 * text values are synthetic): log.jsonl carries tool calls but no reasoning,
 * and chat-messages.json carries the reasoning blocks.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reduceTurnParts, type TranscriptPart, type TurnEvent } from '@koryphaios/shared';
import { freebuffToolEvents } from '../freebuff-cli';
import {
  FreebuffReasoningTracker,
  readFreebuffChatBlocks,
  type FreebuffChatBlock,
} from '../freebuff-reasoning';
import type { ProviderEvent } from '../types';

const temporary: string[] = [];
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

const reasoning = (
  thinkingId: string,
  content: string,
  thinkingOpen: boolean | undefined = false,
) => ({
  type: 'text',
  textType: 'reasoning',
  content,
  thinkingId,
  thinkingOpen,
  thinkingCollapseState: 'preview',
});
const text = (content: string) => ({ type: 'text', textType: 'text', content });
const tool = (toolCallId: string, toolName: string, input: Record<string, unknown>) => ({
  type: 'tool',
  toolCallId,
  toolName,
  input,
  output: 'ok',
});

const readCall = { toolCallId: 'Vu6a', toolName: 'read_files', input: { paths: ['a.ts'] } };
const bashCall = { toolCallId: 'Vu6b', toolName: 'kory__kory__bash', input: { command: 'ls' } };
const result = (call: typeof readCall | typeof bashCall) => ({
  role: 'tool',
  toolName: call.toolName,
  toolCallId: call.toolCallId,
  content: [{ type: 'json', value: 'Exit code: 0' }],
});
const endStep = (
  fullResponse: string,
  calls: (typeof readCall | typeof bashCall)[],
  duration?: number,
) => ({
  msg: 'End agent base3-free-catalog step 2 (80kd862v4k)',
  data: {
    agentId: 'main-agent',
    fullResponse,
    ...(duration ? { duration } : {}),
    toolCalls: calls,
    toolResults: calls.map(result),
  },
});

function chatRoot(blocks: unknown[], options: { complete?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'freebuff-chat-fixture-'));
  temporary.push(root);
  const chat = join(root, 'workspace', 'chats', '2026-12-08T18-33-14.977Z');
  mkdirSync(chat, { recursive: true });
  const file = join(chat, 'chat-messages.json');
  const save = (next: unknown[]) =>
    writeFileSync(
      file,
      JSON.stringify([
        { id: 'divider', variant: 'ai', content: '', blocks: [{ type: 'mode-divider' }] },
        { id: 'prompt', variant: 'user', content: 'prompt' },
        {
          id: 'answer',
          variant: 'ai',
          content: '',
          blocks: next,
          ...(options.complete ? { isComplete: true } : {}),
        },
      ]),
    );
  save(blocks);
  return { root, file, save };
}

// Unit-test the reader against our own fixture; production routes it through bwrap.
const runtime = {
  bunBinary: process.execPath,
  exec: async (command: string, args: string[]) => {
    const child = Bun.spawn([command, ...args], { env: {}, stdout: 'pipe' });
    const out = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    return out;
  },
};

const trackerFor = (root: string, wait: (ms: number) => Promise<void> = async () => {}) =>
  new FreebuffReasoningTracker((seen) => readFreebuffChatBlocks(runtime, root, seen), wait);

/** The same order freebuff-cli emits a step in. */
async function stepEvents(
  tracker: FreebuffReasoningTracker,
  row: ReturnType<typeof endStep>,
): Promise<ProviderEvent[]> {
  const thought = await tracker.step(row);
  const events = [...thought.lead];
  if (row.data.fullResponse) events.push({ type: 'content_delta', content: row.data.fullResponse });
  for (const event of freebuffToolEvents(row.data, new Map(), new Map(), new Set()))
    events.push(...(thought.beforeTool.get(event.toolCallId!) ?? []), event);
  return events;
}

function fold(events: ProviderEvent[]): TranscriptPart[] {
  let parts: TranscriptPart[] = [];
  let timestamp = 0;
  const apply = (event: TurnEvent) => (parts = reduceTurnParts(parts, event));
  for (const event of events) {
    timestamp++;
    if (event.type === 'thinking_delta')
      apply({
        type: 'reasoning',
        text: event.thinking!,
        timestamp,
        timeUnknown: event.timeUnknown === true,
      });
    else if (event.type === 'thinking_stop')
      apply({ type: 'reasoning_stop', timestamp, timeUnknown: true, stepMs: event.stepMs });
    else if (event.type === 'content_delta')
      apply({ type: 'text', text: event.content!, timestamp });
    else if (event.type === 'tool_executed') {
      apply({
        type: 'tool_call',
        callId: event.toolCallId!,
        name: event.toolName!,
        input: JSON.parse(event.toolInput!),
        timestamp,
      });
    }
  }
  return parts;
}

const summary = (parts: TranscriptPart[]) =>
  parts.map((part) =>
    part.kind === 'tool'
      ? `tool:${part.name}:${JSON.stringify(part.input)}`
      : `${part.kind}:${part.text}`,
  );

describe('Freebuff reasoning from chat-messages.json', () => {
  it('orders each step as reasoning, text and tools carrying their inputs', async () => {
    const first = [
      reasoning('thinking-1', 'Look at the file.'),
      text('Reading it.'),
      tool('Vu6a', 'read_files', readCall.input),
    ];
    const { root, save } = chatRoot(first);
    const tracker = trackerFor(root);
    const events = await stepEvents(tracker, endStep('Reading it.', [readCall]));
    save([
      ...first,
      reasoning('thinking-2', 'Now list.'),
      tool('Vu6b', 'kory__kory__bash', bashCall.input),
      reasoning('thinking-3', 'Done.'),
      text('All good.'),
    ]);
    events.push(...(await stepEvents(tracker, endStep('', [bashCall]))));
    events.push(...(await stepEvents(tracker, endStep('All good.', []))));

    expect(summary(fold(events))).toEqual([
      'reasoning:Look at the file.',
      'text:Reading it.',
      'tool:freebuff_sandbox__read_files:{"paths":["a.ts"]}',
      'reasoning:Now list.',
      'tool:kory__kory__bash:{"command":"ls"}',
      'reasoning:Done.',
      'text:All good.',
    ]);
    // The CLI records no reasoning duration, and the final row repeats nothing.
    expect(events.filter((event) => event.type === 'thinking_stop')).toEqual(
      Array(3).fill({ type: 'thinking_stop', timeUnknown: true }),
    );
    const done = await tracker.step({ msg: 'Main prompt finished', data: {} });
    expect(done.lead).toEqual([]);
  });

  it("reports the step's duration once, on its first thought", async () => {
    const { root } = chatRoot([
      reasoning('thinking-1', 'First.'),
      text('Reading it.'),
      reasoning('thinking-2', 'Second.'),
      tool('Vu6a', 'read_files', readCall.input),
    ]);
    const events = await stepEvents(trackerFor(root), endStep('Reading it.', [readCall], 11_227));
    expect(
      fold(events).flatMap((part) => (part.kind === 'reasoning' ? [part.stepMs] : [])),
    ).toEqual([11_227, undefined]);
  });

  it('waits for the CLI to save the step it just logged', async () => {
    const { root, save } = chatRoot([]);
    let waits = 0;
    const tracker = trackerFor(root, async () => {
      waits++;
      save([reasoning('thinking-1', 'Saved late.'), tool('Vu6a', 'read_files', readCall.input)]);
    });
    const thought = await tracker.step(endStep('', [readCall]));
    expect(waits).toBe(1);
    expect(thought.lead[0]).toEqual({
      type: 'thinking_delta',
      thinking: 'Saved late.',
      timeUnknown: true,
    });
  });

  it("streams a running step's text as the chat file grows, then settles the tail", async () => {
    const { root, save } = chatRoot([reasoning('thinking-1', 'Working.'), text('Reading')]);
    const tracker = trackerFor(root);
    const live = async () =>
      (await tracker.live()).map((event) =>
        event.type === 'content_delta' ? `text:${event.content}` : event.type,
      );

    expect(await live()).toEqual(['thinking_delta', 'thinking_stop', 'text:Reading']);
    // Unchanged file: nothing is emitted twice.
    expect(await live()).toEqual([]);
    save([reasoning('thinking-1', 'Working.'), text('Reading the file now.')]);
    expect(await live()).toEqual(['text: the file now.']);
    // The log row is authoritative and already covered by what streamed.
    const settled = await tracker.step(endStep('Reading the file now.', [readCall]));
    expect(settled.text).toEqual([]);
    // The settled step's later growth is not re-emitted.
    save([reasoning('thinking-1', 'Working.'), text('Reading the file now. And more.')]);
    expect(await live()).toEqual([]);
  });

  it('emits the log tail the live poll never saw', async () => {
    const { root } = chatRoot([text('Half an answer')]);
    const tracker = trackerFor(root);
    expect((await tracker.live()).map((event) => event.content)).toEqual(['Half an answer']);
    const settled = await tracker.step(endStep('Half an answer with an ending.', []));
    expect(settled.text).toEqual([{ type: 'content_delta', content: ' with an ending.' }]);
  });

  it('never duplicates text when the chat file runs ahead of the log', async () => {
    const { root } = chatRoot([text('Full answer already shown')]);
    const tracker = trackerFor(root);
    await tracker.live();
    // The row is shorter than what was streamed: its covered part is settled,
    // and nothing is re-emitted or dropped.
    const settled = await tracker.step(endStep('Full answer', []));
    expect(settled.text).toEqual([]);
  });

  it('skips steps saved after their log text was shown and streams past their tools', async () => {
    const { root, save } = chatRoot([]);
    const tracker = new FreebuffReasoningTracker(
      (seen) => readFreebuffChatBlocks(runtime, root, seen),
      async () => {},
      1,
    );
    const progress = 'Freebuff progress check. I am opening the file.';
    expect((await tracker.step(endStep(progress, [readCall]))).text).toEqual([
      { type: 'content_delta', content: progress },
    ]);
    const next = 'I am checking its location.';
    expect((await tracker.step(endStep(next, [bashCall]))).text).toEqual([
      { type: 'content_delta', content: next },
    ]);

    save([text('Freebuff progress')]);
    expect(await tracker.live()).toEqual([]);
    save([
      text(progress),
      tool('Vu6a', 'read_files', readCall.input),
      text(next),
      tool('Vu6b', 'kory__kory__bash', bashCall.input),
      text('Freebuff read'),
    ]);
    expect(await tracker.live()).toEqual([{ type: 'content_delta', content: 'Freebuff read' }]);
    expect((await tracker.step(endStep('Freebuff read complete', []))).text).toEqual([
      { type: 'content_delta', content: ' complete' },
    ]);
  });

  it('preserves a new response even when its text starts like an unrelated saved block', async () => {
    const { root } = chatRoot([text('Freebuff progress check')]);
    const tracker = new FreebuffReasoningTracker(
      (seen) => readFreebuffChatBlocks(runtime, root, seen),
      async () => {},
      1,
    );
    await tracker.live();
    expect((await tracker.step(endStep('Freebuff read complete', []))).text).toEqual([
      { type: 'content_delta', content: 'Freebuff read complete' },
    ]);
  });

  it("never replays a resumed session's saved history as live text", async () => {
    const { root } = chatRoot([text('Earlier answer')], { complete: true });
    const tracker = trackerFor(root);
    await tracker.baseline();
    expect(await tracker.live()).toEqual([]);
  });

  it('keeps reasoning ahead of text within one live poll', async () => {
    const { root } = chatRoot([reasoning('thinking-1', 'Plan.'), text('Doing it.')]);
    const events = await trackerFor(root).live();
    expect(events.map((event) => event.type)).toEqual([
      'thinking_delta',
      'thinking_stop',
      'content_delta',
    ]);
  });

  it('uses open snapshots as one reasoning block and closes on a state-only change', async () => {
    const { root, save } = chatRoot([reasoning('thinking-1', '', true)]);
    const tracker = trackerFor(root);
    const initial = await tracker.live();
    expect(initial).toEqual([
      { type: 'thinking_delta', thinking: '', timeUnknown: true, active: true, started: true },
    ]);
    expect(await tracker.live()).toEqual([]);
    save([reasoning('thinking-1', 'Checking', true)]);
    const first = await tracker.live();
    save([{ ...reasoning('thinking-1', 'Checking the file.'), thinkingOpen: undefined }]);
    const second = await tracker.live();
    save([reasoning('thinking-1', 'Checking the file.')]);
    const closed = await tracker.live();
    expect(first).toEqual([
      { type: 'thinking_delta', thinking: 'Checking', timeUnknown: true, active: true },
    ]);
    expect(second).toEqual([
      { type: 'thinking_delta', thinking: ' the file.', timeUnknown: true, active: true },
    ]);
    expect(closed).toEqual([{ type: 'thinking_stop', timeUnknown: true }]);
    expect(await tracker.live()).toEqual([]);
    expect(fold([...first, ...second, ...closed])).toMatchObject([
      { kind: 'reasoning', text: 'Checking the file.', timeUnknown: true },
    ]);
  });

  it('stops at a saved tool boundary and preserves the next step for after the tool', async () => {
    const first = reasoning('first', 'Read it.', true);
    const call = tool('Vu6a', 'read_files', readCall.input);
    const next = reasoning('next', 'Check the result.', true);
    const { root, save } = chatRoot([first]);
    const tracker = trackerFor(root);
    expect((await tracker.live()).map((event) => event.thinking)).toEqual(['Read it.']);
    save([first, call, next]);
    expect(await tracker.live()).toEqual([{ type: 'thinking_stop', timeUnknown: true }]);
    expect(await tracker.live()).toEqual([]);
    await tracker.step(endStep('', [readCall]));
    expect(await tracker.live()).toEqual([
      {
        type: 'thinking_delta',
        thinking: 'Check the result.',
        timeUnknown: true,
        active: true,
        started: true,
      },
    ]);
    const step = await tracker.step(endStep('The file is ready.', [], 7100));
    expect(step.lead).toEqual([{ type: 'thinking_stop', timeUnknown: true, stepMs: 7100 }]);
    expect(step.text).toEqual([{ type: 'content_delta', content: 'The file is ready.' }]);
  });

  it('ignores pre-submit incomplete traces even when they fill the reasoning read budget', async () => {
    const previous = reasoning('previous', 'A'.repeat(300_000), true);
    const previousTool = tool('Vu6a', 'read_files', readCall.input);
    const { root, save } = chatRoot([previous, previousTool]);
    const tracker = trackerFor(root);
    await tracker.baseline();
    const current = reasoning('current', 'This prompt only.', true);
    save([previous, previousTool, current]);
    expect(await tracker.live()).toEqual([
      {
        type: 'thinking_delta',
        thinking: 'This prompt only.',
        timeUnknown: true,
        active: true,
        started: true,
      },
    ]);
  });

  it('ignores nested agents, symlinked chats, unreadable files and read failures', async () => {
    const { root, file } = chatRoot([
      { type: 'agent', blocks: [reasoning('thinking-9', 'Sub-agent only.')] },
    ]);
    expect(await readFreebuffChatBlocks(runtime, root, new Map())).toEqual([]);

    const linked = mkdtempSync(join(tmpdir(), 'freebuff-chat-link-'));
    temporary.push(linked);
    writeFileSync(file, JSON.stringify([{ variant: 'ai', blocks: [reasoning('t', 'private')] }]));
    symlinkSync(file, join(linked, 'chat-messages.json'));
    expect(await readFreebuffChatBlocks(runtime, linked, new Map())).toEqual([]);

    writeFileSync(file, '[{"half');
    expect(await readFreebuffChatBlocks(runtime, root, new Map())).toEqual([]);

    const failing = new FreebuffReasoningTracker(
      async (): Promise<FreebuffChatBlock[]> => {
        throw new Error('exec failed');
      },
      async () => {},
    );
    expect((await failing.step(endStep('', [readCall]))).lead).toEqual([]);
    const nested = { msg: 'End agent child step 1', data: { agentId: 'child', fullResponse: 'x' } };
    expect((await failing.step(nested)).lead).toEqual([]);
  });
});
