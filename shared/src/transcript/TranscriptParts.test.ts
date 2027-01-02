import { describe, expect, test } from 'bun:test';
import {
  legacyTurnParts,
  reduceTurnEvents,
  reduceTurnParts,
  turnEventFromWSMessage,
  type TranscriptPart,
  type TurnEvent,
} from './TranscriptParts';

const reasoning = (text: string, timestamp: number, thinkingTokens?: number): TurnEvent =>
  thinkingTokens === undefined
    ? { type: 'reasoning', text, timestamp }
    : { type: 'reasoning', text, timestamp, thinkingTokens };
const text = (value: string, timestamp: number): TurnEvent => ({
  type: 'text',
  text: value,
  timestamp,
});
const toolCall = (
  callId: string,
  name: string,
  input: Record<string, unknown>,
  timestamp: number,
): TurnEvent => ({
  type: 'tool_call',
  callId,
  name,
  input,
  timestamp,
});
const toolResult = (
  callId: string,
  output: string,
  timestamp: number,
  isError = false,
  name = 'bash',
): Extract<TurnEvent, { type: 'tool_result' }> => ({
  type: 'tool_result',
  callId,
  name,
  output,
  isError,
  durationMs: 5,
  timestamp,
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe('reduceTurnParts reasoning', () => {
  test('appends deltas to an open reasoning part', () => {
    const parts = reduceTurnEvents([reasoning('a', 1), reasoning('b', 2)]);
    expect(parts).toEqual([{ kind: 'reasoning', text: 'ab', startedAt: 1, lastTokenAt: 2 }]);
  });

  test('keeps the maximum thinkingTokens across deltas', () => {
    const parts = reduceTurnEvents([
      reasoning('', 1, 10),
      reasoning('x', 2, 4),
      reasoning('y', 3, 25),
    ]);
    expect(parts).toEqual([
      { kind: 'reasoning', text: 'xy', startedAt: 1, thinkingTokens: 25, lastTokenAt: 3 },
    ]);
  });

  test('keeps provider summaries distinct from streamed traces', () => {
    const parts = reduceTurnEvents([
      reasoning('trace', 1),
      {
        type: 'reasoning',
        text: 'summary',
        timestamp: 2,
        reasoningKind: 'summary',
        timeUnknown: true,
      },
    ]);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatchObject({ text: 'trace', endedAt: 1 });
    expect(parts[1]).toMatchObject({ text: 'summary', reasoningKind: 'summary' });
  });

  test('an empty delta stamps startedAt as a start marker (first real token does not move it)', () => {
    const parts = reduceTurnEvents([reasoning('', 1), reasoning('x', 9)]);
    expect(parts).toEqual([{ kind: 'reasoning', text: 'x', startedAt: 1, lastTokenAt: 9 }]);
  });

  test('an empty delta after text still opens a part the following token merges into', () => {
    const before: TranscriptPart[] = [{ kind: 'text', text: 'hi', startedAt: 0 }];
    expect(reduceTurnParts(before, reasoning('', 5))).toEqual([
      { kind: 'text', text: 'hi', startedAt: 0 },
      { kind: 'reasoning', text: '', startedAt: 5, lastTokenAt: 5 },
    ]);
  });

  test('a start marker that never gains text is dropped on close, not rendered as an empty block', () => {
    const parts = reduceTurnEvents([reasoning('', 1), text('answer', 2)]);
    expect(parts).toEqual([{ kind: 'text', text: 'answer', startedAt: 2 }]);
  });

  test('a closed reasoning part is not extended by new reasoning', () => {
    const parts = reduceTurnEvents([reasoning('a', 1), text('t', 2), reasoning('b', 3)]);
    expect(parts).toEqual([
      { kind: 'reasoning', text: 'a', startedAt: 1, endedAt: 1, timeUnknown: true },
      { kind: 'text', text: 't', startedAt: 2 },
      { kind: 'reasoning', text: 'b', startedAt: 3, lastTokenAt: 3 },
    ]);
  });
});

describe('reduceTurnParts reasoning stop', () => {
  test('keeps an explicit timer-only phase using observation timestamps', () => {
    const events = [
      turnEventFromWSMessage({
        type: 'stream.thinking',
        timestamp: 1_500,
        payload: { thinking: '', started: true, observedAt: 1_000 },
      }),
      turnEventFromWSMessage({
        type: 'stream.thinking_stop',
        timestamp: 9_000,
        payload: { observedAt: 2_250 },
      }),
    ].filter((event): event is TurnEvent => event !== null);
    expect(reduceTurnEvents(events)).toEqual([
      { kind: 'reasoning', text: '', startedAt: 1_000, endedAt: 2_250, started: true },
    ]);
  });

  test('keeps an announced phase without charging time to an unobserved finish', () => {
    const parts = reduceTurnEvents([
      { type: 'reasoning', text: '', timestamp: 5_000, started: true },
      text('Answer', 90_000),
    ]);
    expect(parts[0]).toMatchObject({
      text: '',
      startedAt: 5_000,
      endedAt: 5_000,
      timeUnknown: true,
    });
  });

  test('keeps authoritative timing-only evidence reported without a start', () => {
    const parts = reduceTurnEvents([
      { type: 'reasoning_stop', timestamp: 90_000, durationMs: 450 },
      { type: 'complete', timestamp: 91_000 },
    ]);
    expect(parts).toEqual([
      { kind: 'reasoning', text: '', startedAt: 90_000, endedAt: 90_000, durationMs: 450 },
    ]);
  });

  test('keeps an active snapshot untimed and preserves the provider summary kind on close', () => {
    const update = turnEventFromWSMessage({
      type: 'stream.thinking',
      timestamp: 80_000,
      payload: {
        thinking: 'Checked files.',
        active: true,
        timeUnknown: true,
        reasoningKind: 'summary',
      },
    })!;
    const before = reduceTurnEvents([update]);
    expect(before[0]).toMatchObject({ active: true, timeUnknown: true, reasoningKind: 'summary' });
    expect(
      reduceTurnParts(before, { type: 'reasoning_stop', timestamp: 90_000, timeUnknown: true }),
    ).toEqual([
      {
        kind: 'reasoning',
        text: 'Checked files.',
        startedAt: 80_000,
        endedAt: 90_000,
        timeUnknown: true,
        reasoningKind: 'summary',
      },
    ]);
  });

  test('does not move a measured span backwards when observations arrive out of time order', () => {
    const parts = reduceTurnEvents([
      reasoning('a', 2_000),
      reasoning('b', 3_000),
      reasoning('c', 2_700),
      { type: 'reasoning_stop', timestamp: 2_900 },
    ]);
    expect(parts[0]).toMatchObject({ startedAt: 2_000, endedAt: 3_000 });
  });

  test('closes open reasoning at the stop, before the next action', () => {
    const parts = reduceTurnEvents([
      reasoning('plan', 1),
      { type: 'reasoning_stop', timestamp: 4 },
      toolCall('c1', 'bash', { cmd: 'ls' }, 10),
    ]);
    expect(parts).toEqual([
      { kind: 'reasoning', text: 'plan', startedAt: 1, endedAt: 4 },
      { kind: 'tool', callId: 'c1', name: 'bash', input: { cmd: 'ls' }, startedAt: 10 },
    ]);
  });

  test('a same-millisecond stop marks buffered reasoning time-unknown instead of 0ms', () => {
    const parts = reduceTurnEvents([
      reasoning('buffered', 500),
      { type: 'reasoning_stop', timestamp: 500 },
    ]);
    expect(parts).toEqual([
      { kind: 'reasoning', text: 'buffered', startedAt: 500, endedAt: 500, timeUnknown: true },
    ]);
  });

  test('a late action ends reasoning at its last token, not when the action is reported', () => {
    // A CLI harness runs the tool first and reports the call afterwards; the
    // stopwatch must not bill the tool's runtime to the reasoning.
    const parts = reduceTurnEvents([
      reasoning('plan', 1_000),
      reasoning(' a bit more', 2_500),
      toolCall('c1', 'bash', { cmd: 'ls' }, 42_000),
    ]);
    expect(parts[0]).toEqual({
      kind: 'reasoning',
      text: 'plan a bit more',
      startedAt: 1_000,
      endedAt: 2_500,
    });
  });

  test('a stop that cannot measure the reasoning marks it time-unknown', () => {
    const parts = reduceTurnEvents([
      reasoning('buffered summary', 1),
      { type: 'reasoning_stop', timestamp: 1, timeUnknown: true },
    ]);
    expect(parts).toEqual([
      { kind: 'reasoning', text: 'buffered summary', startedAt: 1, endedAt: 1, timeUnknown: true },
    ]);
  });

  test('is a no-op when no reasoning part is open', () => {
    const before: TranscriptPart[] = [{ kind: 'text', text: 'hi', startedAt: 0 }];
    expect(reduceTurnParts(before, { type: 'reasoning_stop', timestamp: 5 })).toEqual(before);
  });
});

describe('reduceTurnParts reasoning usage', () => {
  test('adds late tokens to the prior part without moving or reopening it', () => {
    const parts = reduceTurnEvents([
      reasoning('first', 1_000, 30),
      reasoning(' continued', 2_000),
      text('answer', 2_500),
      { type: 'reasoning_usage', timestamp: 9_000, thinkingTokens: 20 },
    ]);
    expect(parts).toEqual([
      {
        kind: 'reasoning',
        text: 'first continued',
        startedAt: 1_000,
        endedAt: 2_000,
        thinkingTokens: 20,
      },
      { kind: 'text', text: 'answer', startedAt: 2_500 },
    ]);
  });

  test('standalone usage does not attach a later invocation to an older reasoning block', () => {
    const parts = reduceTurnEvents([
      reasoning('first', 1_000, 10),
      text('answer', 2_500),
      { type: 'reasoning_usage', timestamp: 9_000, thinkingTokens: 20, standalone: true },
      { type: 'complete', timestamp: 10_000 },
    ]);
    expect(parts[0]).toMatchObject({ thinkingTokens: 10 });
    expect(parts[2]).toEqual({
      kind: 'reasoning',
      text: '',
      startedAt: 9_000,
      endedAt: 9_000,
      thinkingTokens: 20,
      timeUnknown: true,
    });
  });
});

describe('reduceTurnParts text', () => {
  test('closes open reasoning and appends to a trailing text part', () => {
    const parts = reduceTurnEvents([reasoning('think', 1), text('He', 2), text('llo', 3)]);
    expect(parts).toEqual([
      { kind: 'reasoning', text: 'think', startedAt: 1, endedAt: 1, timeUnknown: true },
      { kind: 'text', text: 'Hello', startedAt: 2 },
    ]);
  });

  test('empty text is a no-op and does not close reasoning', () => {
    const parts = reduceTurnEvents([reasoning('think', 1), text('', 2)]);
    expect(parts).toEqual([{ kind: 'reasoning', text: 'think', startedAt: 1, lastTokenAt: 1 }]);
  });
});

describe('reduceTurnParts tool calls', () => {
  test('closes open reasoning and pushes a tool part', () => {
    const parts = reduceTurnEvents([
      reasoning('plan', 1),
      toolCall('c1', 'bash', { cmd: 'ls' }, 2),
    ]);
    expect(parts).toEqual([
      { kind: 'reasoning', text: 'plan', startedAt: 1, endedAt: 1, timeUnknown: true },
      { kind: 'tool', callId: 'c1', name: 'bash', input: { cmd: 'ls' }, startedAt: 2 },
    ]);
  });

  test('a repeated callId merges input and name instead of pushing', () => {
    const parts = reduceTurnEvents([
      toolCall('c1', 'bash', { cmd: 'ls' }, 1),
      toolCall('c1', 'shell', { cwd: '/tmp' }, 2),
    ]);
    expect(parts).toEqual([
      {
        kind: 'tool',
        callId: 'c1',
        name: 'shell',
        input: { cmd: 'ls', cwd: '/tmp' },
        startedAt: 1,
      },
    ]);
  });

  test('tool_result fills output, error flag, duration and endedAt', () => {
    const parts = reduceTurnEvents([
      toolCall('c1', 'bash', {}, 1),
      toolResult('c1', 'boom', 4, true),
    ]);
    expect(parts).toEqual([
      {
        kind: 'tool',
        callId: 'c1',
        name: 'bash',
        input: {},
        startedAt: 1,
        output: 'boom',
        isError: true,
        durationMs: 5,
        endedAt: 4,
      },
    ]);
  });

  test('tool_result carries the archive id onto the tool part', () => {
    const parts = reduceTurnEvents([
      toolCall('c1', 'bash', {}, 1),
      { ...toolResult('c1', 'out', 4), archiveId: 'cx_9' },
    ]);
    expect(parts[0]).toMatchObject({ kind: 'tool', callId: 'c1', archiveId: 'cx_9' });
  });

  test('an orphan tool_result pushes a tool part with empty input', () => {
    const parts = reduceTurnEvents([toolResult('ghost', 'out', 7)]);
    expect(parts).toEqual([
      {
        kind: 'tool',
        callId: 'ghost',
        name: 'bash',
        input: {},
        startedAt: 7,
        output: 'out',
        isError: false,
        durationMs: 5,
        endedAt: 7,
      },
    ]);
  });

  test('collapses a permission-gate-blocked native tool call into the following kory bridge retry', () => {
    const parts = reduceTurnEvents([
      toolCall('c1', 'view_file', { path: 'a.ts' }, 10),
      toolResult('c1', 'Refused: denied by the Kory permission gate', 11, true, 'view_file'),
      toolCall(
        'c2',
        'call_mcp_tool',
        { ServerName: 'kory', ToolName: 'kory__read_file', Arguments: { path: 'a.ts' } },
        12,
      ),
      toolResult('c2', 'file contents', 15),
    ]);
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({
      kind: 'tool',
      callId: 'c2',
      name: 'call_mcp_tool',
      output: 'file contents',
      isError: false,
    });
  });
});

describe('ordering guarantee', () => {
  test('reasoning -> tool -> reasoning -> text yields four parts in order', () => {
    const parts = reduceTurnEvents([
      reasoning('first', 1),
      toolCall('c1', 'read', { path: 'a' }, 2),
      toolResult('c1', 'ok', 3),
      reasoning('second', 4),
      text('answer', 5),
      { type: 'complete', timestamp: 6 },
    ]);
    expect(parts.map((p) => p.kind)).toEqual(['reasoning', 'tool', 'reasoning', 'text']);
    expect(parts[0]).toEqual({
      kind: 'reasoning',
      text: 'first',
      startedAt: 1,
      endedAt: 1,
      timeUnknown: true,
    });
    expect(parts[2]).toEqual({
      kind: 'reasoning',
      text: 'second',
      startedAt: 4,
      endedAt: 4,
      timeUnknown: true,
    });
    expect(parts[3]).toEqual({ kind: 'text', text: 'answer', startedAt: 5 });
  });

  test('a tool part between two text deltas keeps the text parts separate', () => {
    const parts = reduceTurnEvents([text('a', 1), toolCall('c', 'x', {}, 2), text('b', 3)]);
    expect(parts.map((p) => p.kind)).toEqual(['text', 'tool', 'text']);
  });
});

describe('clear_text and complete', () => {
  test('clear_text removes text parts only', () => {
    const parts = reduceTurnEvents([
      reasoning('r', 1),
      text('t', 2),
      toolCall('c', 'x', {}, 3),
      { type: 'clear_text', timestamp: 4 },
    ]);
    expect(parts.map((p) => p.kind)).toEqual(['reasoning', 'tool']);
  });

  test('clear_text scope final removes only the final answer draft, preserving narration', () => {
    const parts = reduceTurnEvents([
      reasoning('r', 1),
      text('Reading first.', 2),
      toolCall('c', 'x', {}, 3),
      text('Draft answer.', 4),
      { type: 'clear_text', scope: 'final', timestamp: 5 },
      text('Corrected answer.', 6),
    ]);
    expect(parts.map((p) => p.kind)).toEqual(['reasoning', 'text', 'tool', 'text']);
    expect(parts[1]).toMatchObject({ text: 'Reading first.' });
    expect(parts[3]).toMatchObject({ text: 'Corrected answer.' });
  });

  test('a late reasoning receipt does not anchor an obsolete final draft', () => {
    const parts = reduceTurnEvents([
      text('Reading first.', 1),
      toolCall('c', 'x', {}, 2),
      text('Obsolete draft.', 3),
      { type: 'reasoning_usage', standalone: true, thinkingTokens: 12, timestamp: 4 },
      { type: 'clear_text', scope: 'final', timestamp: 5 },
      text('Revised answer.', 6),
    ]);
    expect(parts.map((part) => part.kind)).toEqual(['text', 'tool', 'reasoning', 'text']);
    expect(parts[0]).toMatchObject({ text: 'Reading first.' });
    expect(parts[2]).toMatchObject({ thinkingTokens: 12 });
    expect(parts[3]).toMatchObject({ text: 'Revised answer.' });
  });

  test('clear_text scope attempt removes trailing reasoning and text but keeps completed tools', () => {
    const parts = reduceTurnEvents([
      reasoning('r', 1),
      text('Reading first.', 2),
      toolCall('c', 'x', {}, 3),
      reasoning('retry why', 4),
      text('partial draft', 5),
      { type: 'clear_text', scope: 'attempt', timestamp: 6 },
      text('retried full answer', 7),
    ]);
    expect(parts.map((p) => p.kind)).toEqual(['reasoning', 'text', 'tool', 'text']);
    expect(parts[1]).toMatchObject({ text: 'Reading first.' });
    expect(parts[3]).toMatchObject({ text: 'retried full answer' });
  });

  test('complete closes open reasoning at its last token and leaves closed parts alone', () => {
    const parts = reduceTurnEvents([reasoning('r', 1), { type: 'complete', timestamp: 9 }]);
    expect(parts).toEqual([
      { kind: 'reasoning', text: 'r', startedAt: 1, endedAt: 1, timeUnknown: true },
    ]);
  });
});

describe('immutability', () => {
  test('reduceTurnParts does not mutate its input and returns a new array', () => {
    const input = deepFreeze<TranscriptPart[]>([
      { kind: 'reasoning', text: 'a', startedAt: 1 },
      { kind: 'tool', callId: 'c', name: 'x', input: { k: 1 }, startedAt: 2 },
      { kind: 'text', text: 'b', startedAt: 3 },
    ]);
    const snapshot = JSON.stringify(input);
    const events: TurnEvent[] = [
      reasoning('more', 4),
      text('c', 5),
      toolCall('c', 'x', { k: 2 }, 6),
      toolResult('c', 'done', 7),
      { type: 'complete', timestamp: 8 },
      { type: 'clear_text', timestamp: 9 },
    ];
    for (const event of events) {
      const next = reduceTurnParts(input, event);
      expect(next).not.toBe(input);
    }
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  test('a no-op event still returns a fresh array', () => {
    const input: TranscriptPart[] = [{ kind: 'text', text: 'x', startedAt: 1 }];
    const next = reduceTurnParts(input, text('', 2));
    expect(next).toEqual(input);
    expect(next).not.toBe(input);
  });
});

describe('legacyTurnParts', () => {
  test('renders reasoning then text', () => {
    expect(legacyTurnParts('answer', 'why', 42)).toEqual([
      { kind: 'reasoning', text: 'why', startedAt: 42, endedAt: 42, timeUnknown: true },
      { kind: 'text', text: 'answer', startedAt: 42 },
    ]);
  });

  test('omits empty reasoning and empty content', () => {
    expect(legacyTurnParts('answer', '', 1)).toEqual([
      { kind: 'text', text: 'answer', startedAt: 1 },
    ]);
    expect(legacyTurnParts('', undefined, 1)).toEqual([]);
    expect(legacyTurnParts('', 'why', 1)).toEqual([
      { kind: 'reasoning', text: 'why', startedAt: 1, endedAt: 1, timeUnknown: true },
    ]);
  });
});

describe('turnEventFromWSMessage', () => {
  const ts = 1000;

  test('stream.thinking maps to reasoning with optional thinkingTokens', () => {
    expect(
      turnEventFromWSMessage({
        type: 'stream.thinking',
        payload: { agentId: 'a', thinking: 'hm', thinkingTokens: 3 },
        timestamp: ts,
      }),
    ).toEqual({ type: 'reasoning', text: 'hm', timestamp: ts, thinkingTokens: 3 });
    expect(
      turnEventFromWSMessage({
        type: 'stream.thinking',
        payload: { agentId: 'a', thinking: '' },
        timestamp: ts,
      }),
    ).toEqual({ type: 'reasoning', text: '', timestamp: ts });
  });

  test('stream.thinking_stop maps to reasoning_stop', () => {
    expect(
      turnEventFromWSMessage({
        type: 'stream.thinking_stop',
        payload: { agentId: 'a' },
        timestamp: ts,
      }),
    ).toEqual({ type: 'reasoning_stop', timestamp: ts });
    expect(
      turnEventFromWSMessage({
        type: 'stream.thinking_stop',
        payload: { agentId: 'a', timeUnknown: true },
        timestamp: ts,
      }),
    ).toEqual({ type: 'reasoning_stop', timestamp: ts, timeUnknown: true });
  });

  test('stream.delta maps to text', () => {
    expect(
      turnEventFromWSMessage({
        type: 'stream.delta',
        payload: { agentId: 'a', content: 'hi', model: 'm' },
        timestamp: ts,
      }),
    ).toEqual({ type: 'text', text: 'hi', timestamp: ts });
  });

  test('stream.tool_call maps to tool_call keyed by toolCall.id', () => {
    expect(
      turnEventFromWSMessage({
        type: 'stream.tool_call',
        payload: { agentId: 'a', toolCall: { id: 'c1', name: 'bash', input: { cmd: 'ls' } } },
        timestamp: ts,
      }),
    ).toEqual({
      type: 'tool_call',
      callId: 'c1',
      name: 'bash',
      input: { cmd: 'ls' },
      timestamp: ts,
    });
  });

  test('stream.tool_result maps to tool_result', () => {
    expect(
      turnEventFromWSMessage({
        type: 'stream.tool_result',
        payload: {
          agentId: 'a',
          toolResult: { callId: 'c1', name: 'bash', output: 'ok', isError: false, durationMs: 12 },
        },
        timestamp: ts,
      }),
    ).toEqual({
      type: 'tool_result',
      callId: 'c1',
      name: 'bash',
      output: 'ok',
      isError: false,
      durationMs: 12,
      timestamp: ts,
    });
  });

  test('stream.tool_result preserves the archive id', () => {
    expect(
      turnEventFromWSMessage({
        type: 'stream.tool_result',
        payload: {
          agentId: 'a',
          toolResult: {
            callId: 'c1',
            name: 'bash',
            output: 'ok',
            isError: false,
            durationMs: 12,
            archiveId: 'cx_9',
          },
        },
        timestamp: ts,
      }),
    ).toEqual({
      type: 'tool_result',
      callId: 'c1',
      name: 'bash',
      output: 'ok',
      isError: false,
      durationMs: 12,
      archiveId: 'cx_9',
      timestamp: ts,
    });
  });

  test('stream.clear_content maps to clear_text with an optional scope', () => {
    expect(
      turnEventFromWSMessage({
        type: 'stream.clear_content',
        payload: { agentId: 'a' },
        timestamp: ts,
      }),
    ).toEqual({
      type: 'clear_text',
      timestamp: ts,
    });
    expect(
      turnEventFromWSMessage({
        type: 'stream.clear_content',
        payload: { agentId: 'a', scope: 'final' },
        timestamp: ts,
      }),
    ).toEqual({
      type: 'clear_text',
      timestamp: ts,
      scope: 'final',
    });
    expect(
      turnEventFromWSMessage({
        type: 'stream.clear_content',
        payload: { agentId: 'a', scope: 'attempt' },
        timestamp: ts,
      }),
    ).toEqual({ type: 'clear_text', timestamp: ts, scope: 'attempt' });
    expect(
      turnEventFromWSMessage({
        type: 'stream.clear_content',
        payload: { agentId: 'a', scope: 'bogus' },
        timestamp: ts,
      }),
    ).toEqual({ type: 'clear_text', timestamp: ts });
  });

  test('stream.complete maps to complete', () => {
    expect(
      turnEventFromWSMessage({ type: 'stream.complete', payload: { agentId: 'a' }, timestamp: ts }),
    ).toEqual({ type: 'complete', timestamp: ts });
  });

  test('unrelated types map to null', () => {
    expect(turnEventFromWSMessage({ type: 'stream.usage', payload: {}, timestamp: ts })).toBeNull();
    expect(
      turnEventFromWSMessage({ type: 'agent.status', payload: { status: 'done' }, timestamp: ts }),
    ).toBeNull();
  });

  test('malformed payloads map to null', () => {
    const bad: Array<{ type: string; payload: unknown; timestamp: number }> = [
      { type: 'stream.thinking', payload: { thinking: 42 }, timestamp: ts },
      { type: 'stream.thinking', payload: null, timestamp: ts },
      { type: 'stream.delta', payload: { content: undefined }, timestamp: ts },
      { type: 'stream.delta', payload: 'text', timestamp: ts },
      {
        type: 'stream.tool_call',
        payload: { toolCall: { name: 'bash', input: {} } },
        timestamp: ts,
      },
      { type: 'stream.tool_call', payload: { toolCall: { id: '', name: 'bash' } }, timestamp: ts },
      {
        type: 'stream.tool_call',
        payload: { toolCall: { id: 'c', name: 'bash', input: [1] } },
        timestamp: ts,
      },
      { type: 'stream.tool_call', payload: { toolCall: null }, timestamp: ts },
      {
        type: 'stream.tool_result',
        payload: { toolResult: { callId: 'c', name: 'bash' } },
        timestamp: ts,
      },
      {
        type: 'stream.tool_result',
        payload: { toolResult: { callId: 'c', name: 'bash', output: 1 } },
        timestamp: ts,
      },
      { type: 'stream.delta', payload: { content: 'x' }, timestamp: Number.NaN },
    ];
    for (const msg of bad) expect(turnEventFromWSMessage(msg)).toBeNull();
  });

  test('tool_result tolerates a missing duration and non-boolean isError', () => {
    expect(
      turnEventFromWSMessage({
        type: 'stream.tool_result',
        payload: { toolResult: { callId: 'c', name: 'bash', output: 'x', isError: 'yes' } },
        timestamp: ts,
      }),
    ).toEqual({
      type: 'tool_result',
      callId: 'c',
      name: 'bash',
      output: 'x',
      isError: false,
      durationMs: 0,
      timestamp: ts,
    });
  });
});
