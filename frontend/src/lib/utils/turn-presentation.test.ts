import { describe, expect, it } from 'vitest';
import type { FeedEntryLocal } from '$lib/types';
import {
  buildTurnDisplayModel,
  extractCheckpointPreview,
  formatWorkedDuration,
} from './turn-presentation';

function makeEntry(overrides: Partial<FeedEntryLocal> & { id: string; type: FeedEntryLocal['type'] }): FeedEntryLocal {
  return {
    timestamp: 1_000,
    agentId: 'kory-manager',
    agentName: 'Kory',
    glowClass: 'glow-kory',
    text: '',
    ...overrides,
  };
}

describe('formatWorkedDuration', () => {
  it('formats sub-second, seconds, minutes, and hours cleanly', () => {
    expect(formatWorkedDuration(undefined)).toBeUndefined();
    expect(formatWorkedDuration(0)).toBeUndefined();
    expect(formatWorkedDuration(-50)).toBeUndefined();
    expect(formatWorkedDuration(450)).toBe('<1s');
    expect(formatWorkedDuration(14_200)).toBe('14s');
    expect(formatWorkedDuration(60_000)).toBe('1m');
    expect(formatWorkedDuration(83_000)).toBe('1m 23s');
    expect(formatWorkedDuration(3_600_000)).toBe('1h');
    expect(formatWorkedDuration(3_900_000)).toBe('1h 5m');
  });
});

describe('extractCheckpointPreview', () => {
  it('strips markdown formatting and truncates cleanly', () => {
    expect(extractCheckpointPreview('## Done\nUpdated **ManagerFeed** with [links](https://x.com).')).toBe(
      'Done Updated ManagerFeed with links.',
    );
    expect(extractCheckpointPreview('```ts\nconst x = 1;\n```\nFinished.')).toBe(
      '[code] Finished.',
    );
  });
});

describe('buildTurnDisplayModel', () => {
  it('collapses completed turn work behind a Worked for row and emits one checkpoint for the final response', () => {
    const entries: FeedEntryLocal[] = [
      makeEntry({ id: 'u1', type: 'user_message', agentId: 'user', agentName: 'You', text: 'Fix the layout', timestamp: 1_000 }),
      makeEntry({
        id: 't1-0',
        type: 'thinking',
        text: 'Inspecting files',
        timestamp: 2_000,
        thinkingStartedAt: 2_000,
        durationMs: 3_000,
        metadata: { turnMessageId: 'm1', turnCompleted: true, turnCompletedAt: 16_000 },
      }),
      makeEntry({
        id: 't1-1',
        type: 'content',
        text: 'Let me check the store first.',
        timestamp: 5_000,
        metadata: { turnMessageId: 'm1', turnCompleted: true, turnCompletedAt: 16_000 },
      }),
      makeEntry({
        id: 't1-2',
        type: 'tool_result',
        text: 'Tool result',
        timestamp: 9_000,
        metadata: {
          turnMessageId: 'm1',
          turnCompleted: true,
          turnCompletedAt: 16_000,
          toolResult: { durationMs: 4_000 },
        },
      }),
      makeEntry({
        id: 't1-3',
        type: 'content',
        text: 'All set! The layout is fixed and verified.',
        timestamp: 14_000,
        metadata: { turnMessageId: 'm1', turnCompleted: true, turnCompletedAt: 16_000 },
      }),
    ];

    const model = buildTurnDisplayModel(entries, new Set());
    expect(model.items.map((item) => item.id)).toEqual(['u1', 'worked-m1', 't1-3']);

    const summary = model.items[1];
    expect(summary.kind).toBe('worked_summary');
    if (summary.kind === 'worked_summary') {
      expect(summary.summaryText).toBe('Worked for 14s');
      expect(summary.detailText).toBe('1 thought · 1 tool · 1 update');
      expect(summary.expanded).toBe(false);
      expect(summary.hiddenRowIds).toEqual(['t1-0', 't1-1', 't1-2']);
    }

    // Only the true final response is a checkpoint — never the mid-turn "Let me check" text.
    expect(model.checkpoints).toHaveLength(1);
    expect(model.checkpoints[0]).toMatchObject({
      turnKey: 'm1',
      rowId: 't1-3',
      index: 1,
      preview: 'All set! The layout is fixed and verified.',
      promptPreview: 'Fix the layout',
      workedLabel: 'Worked for 14s',
    });
  });

  it('does not show a worked bar for a trivial turn with only an auto-loaded skill row', () => {
    const entries: FeedEntryLocal[] = [
      makeEntry({
        id: 'u-yo',
        type: 'user_message',
        agentId: 'user',
        agentName: 'You',
        text: 'yo',
        timestamp: 1_000,
      }),
      makeEntry({
        id: 'skill-1',
        type: 'skill',
        text: 'conversational-tone',
        timestamp: 2_000,
        metadata: { skillName: 'conversational-tone', turnMessageId: 'm-yo', turnCompleted: true, turnCompletedAt: 14_000 },
      }),
      makeEntry({
        id: 'yo-answer',
        type: 'content',
        text: 'Yo! What can I do for you?',
        timestamp: 13_500,
        metadata: { turnMessageId: 'm-yo', turnCompleted: true, turnCompletedAt: 14_000 },
      }),
    ];

    const model = buildTurnDisplayModel(entries, new Set());
    expect(model.items.map((item) => item.id)).toEqual(['u-yo', 'skill-1', 'yo-answer']);
    expect(model.items.some((item) => item.kind === 'worked_summary')).toBe(false);
    expect(model.checkpoints).toHaveLength(1);
    expect(model.checkpoints[0].workedLabel).toBeUndefined();
    expect(model.checkpoints[0].workedDurationMs).toBeUndefined();
  });

  it('does not show a worked bar when the only tool call loaded a skill on demand', () => {
    const entries: FeedEntryLocal[] = [
      makeEntry({
        id: 'u-yo2',
        type: 'user_message',
        agentId: 'user',
        agentName: 'You',
        text: 'yo',
        timestamp: 1_000,
      }),
      makeEntry({
        id: 'think-yo2',
        type: 'thinking',
        text: 'User just said hi.',
        timestamp: 2_000,
        thinkingStartedAt: 2_000,
        metadata: { turnMessageId: 'm-yo2', turnCompleted: true, turnCompletedAt: 12_000 },
      }),
      makeEntry({
        id: 'skill-tool-yo2',
        type: 'tool_result',
        text: 'Used skill “frontend-engineering”',
        timestamp: 5_000,
        metadata: {
          turnMessageId: 'm-yo2',
          turnCompleted: true,
          turnCompletedAt: 12_000,
          toolResult: { name: 'kory__load_skill_detail', durationMs: 3_000 },
        },
      }),
      makeEntry({
        id: 'yo2-answer',
        type: 'content',
        text: 'Hey there!',
        timestamp: 11_000,
        metadata: { turnMessageId: 'm-yo2', turnCompleted: true, turnCompletedAt: 12_000 },
      }),
    ];

    const model = buildTurnDisplayModel(entries, new Set());
    expect(model.items.map((item) => item.id)).toEqual([
      'u-yo2',
      'think-yo2',
      'skill-tool-yo2',
      'yo2-answer',
    ]);
    expect(model.checkpoints[0].workedLabel).toBeUndefined();
  });

  it('does not show a worked bar for a thinking-only short reply', () => {
    const entries: FeedEntryLocal[] = [
      makeEntry({
        id: 'u-think',
        type: 'user_message',
        agentId: 'user',
        agentName: 'You',
        text: 'what is 2+2?',
        timestamp: 1_000,
      }),
      makeEntry({
        id: 'think-only',
        type: 'thinking',
        text: 'Simple arithmetic.',
        timestamp: 2_000,
        thinkingStartedAt: 2_000,
        durationMs: 4_000,
        metadata: { turnMessageId: 'm-think', turnCompleted: true, turnCompletedAt: 7_000 },
      }),
      makeEntry({
        id: 'think-answer',
        type: 'content',
        text: '4',
        timestamp: 6_000,
        metadata: { turnMessageId: 'm-think', turnCompleted: true, turnCompletedAt: 7_000 },
      }),
    ];

    const model = buildTurnDisplayModel(entries, new Set());
    expect(model.items.map((item) => item.id)).toEqual(['u-think', 'think-only', 'think-answer']);
    expect(model.checkpoints[0].workedLabel).toBeUndefined();
  });

  it('still shows a worked bar when a real tool ran alongside a skill load', () => {
    const entries: FeedEntryLocal[] = [
      makeEntry({
        id: 'u-real',
        type: 'user_message',
        agentId: 'user',
        agentName: 'You',
        text: 'Fix the failing test',
        timestamp: 1_000,
      }),
      makeEntry({
        id: 'skill-real',
        type: 'skill',
        text: 'backend-engineering',
        timestamp: 2_000,
        metadata: { skillName: 'backend-engineering', turnMessageId: 'm-real', turnCompleted: true, turnCompletedAt: 13_000 },
      }),
      makeEntry({
        id: 'grep-real',
        type: 'tool_result',
        text: 'grep results',
        timestamp: 4_000,
        metadata: {
          turnMessageId: 'm-real',
          turnCompleted: true,
          turnCompletedAt: 13_000,
          toolResult: { name: 'grep', durationMs: 2_000 },
        },
      }),
      makeEntry({
        id: 'real-answer',
        type: 'content',
        text: 'Fixed it.',
        timestamp: 12_000,
        metadata: { turnMessageId: 'm-real', turnCompleted: true, turnCompletedAt: 13_000 },
      }),
    ];

    const model = buildTurnDisplayModel(entries, new Set());
    expect(model.items.map((item) => item.id)).toEqual(['u-real', 'worked-m-real', 'real-answer']);
    const summary = model.items[1];
    if (summary.kind === 'worked_summary') {
      expect(summary.summaryText).toBe('Worked for 11s');
      // The passive skill row is part of the collapsed slice but does not
      // count as a tool step.
      expect(summary.detailText).toBe('1 tool');
    } else {
      throw new Error('expected a worked_summary row');
    }
    expect(model.checkpoints[0].workedLabel).toBe('Worked for 11s');
  });

  it('reveals work rows in order when the worked summary is expanded', () => {
    const entries: FeedEntryLocal[] = [
      makeEntry({
        id: 't1-0',
        type: 'thinking',
        text: 'Thinking',
        timestamp: 1_000,
        metadata: { turnMessageId: 'm1', turnCompleted: true, turnCompletedAt: 5_000 },
      }),
      makeEntry({
        id: 't1-0b',
        type: 'tool_result',
        text: 'Tool result',
        timestamp: 2_000,
        metadata: {
          turnMessageId: 'm1',
          turnCompleted: true,
          turnCompletedAt: 5_000,
          toolResult: { name: 'read_file' },
        },
      }),
      makeEntry({
        id: 't1-1',
        type: 'content',
        text: 'Done.',
        timestamp: 4_000,
        metadata: { turnMessageId: 'm1', turnCompleted: true, turnCompletedAt: 5_000 },
      }),
    ];

    const expanded = buildTurnDisplayModel(entries, new Set(['m1']));
    expect(expanded.items.map((item) => item.id)).toEqual(['worked-m1', 't1-0', 't1-0b', 't1-1']);
    expect(expanded.hiddenRowToSummaryId.size).toBe(0);
  });

  it('never collapses or checkpoints an in-progress streaming turn', () => {
    const entries: FeedEntryLocal[] = [
      makeEntry({
        id: 'live-0',
        type: 'thinking',
        text: 'Thinking...',
        timestamp: 1_000,
        metadata: { turnMessageId: 'm-live' },
      }),
      makeEntry({
        id: 'live-1',
        type: 'content',
        text: 'Streaming out loud right now...',
        timestamp: 2_000,
        metadata: { turnMessageId: 'm-live' },
      }),
    ];

    const model = buildTurnDisplayModel(entries, new Set());
    expect(model.items.map((item) => item.id)).toEqual(['live-0', 'live-1']);
    expect(model.checkpoints).toHaveLength(0);
  });

  it('does not checkpoint mid-turn commentary when a turn ends on a tool call without a final response', () => {
    const entries: FeedEntryLocal[] = [
      makeEntry({
        id: 's-0',
        type: 'content',
        text: 'Let me run a quick check...',
        timestamp: 1_000,
        metadata: { turnMessageId: 'm-stopped', turnCompleted: true, turnCompletedAt: 4_000 },
      }),
      makeEntry({
        id: 's-1',
        type: 'tool_result',
        text: 'Tool result',
        timestamp: 3_000,
        metadata: { turnMessageId: 'm-stopped', turnCompleted: true, turnCompletedAt: 4_000 },
      }),
    ];

    const model = buildTurnDisplayModel(entries, new Set());
    expect(model.items.map((item) => item.id)).toEqual(['s-0', 's-1']);
    expect(model.checkpoints).toHaveLength(0);
  });

  it('creates a checkpoint without a worked bar for direct text-only completed turns', () => {
    const entries: FeedEntryLocal[] = [
      makeEntry({
        id: 'u1',
        type: 'user_message',
        agentId: 'user',
        agentName: 'You',
        text: 'Hello',
        timestamp: 1_000,
      }),
      makeEntry({
        id: 'a1',
        type: 'content',
        text: 'Hi there!',
        timestamp: 2_000,
        metadata: { messageId: 'm-direct', turnCompleted: true, turnCompletedAt: 2_500 },
      }),
    ];

    const model = buildTurnDisplayModel(entries, new Set());
    expect(model.items.map((item) => item.id)).toEqual(['u1', 'a1']);
    expect(model.checkpoints).toHaveLength(1);
    expect(model.checkpoints[0].rowId).toBe('a1');
    expect(model.checkpoints[0].workedLabel).toBeUndefined();
  });

  it('folds sub-agent groups and tool groups inside a completed turn into the worked summary', () => {
    const entries: FeedEntryLocal[] = [
      makeEntry({
        id: 'group-1',
        type: 'tool_group',
        text: 'Explored codebase',
        timestamp: 2_000,
        entries: [
          makeEntry({
            id: 'tc-1',
            type: 'tool_result',
            timestamp: 2_000,
            metadata: { turnMessageId: 'm2', turnCompleted: true, turnCompletedAt: 12_000 },
          }),
          makeEntry({
            id: 'tc-2',
            type: 'tool_result',
            timestamp: 4_000,
            metadata: { turnMessageId: 'm2', turnCompleted: true, turnCompletedAt: 12_000 },
          }),
        ],
      }),
      makeEntry({
        id: 'agent-group-1',
        type: 'agent_group',
        agentId: 'worker-1',
        agentName: 'Worker',
        text: 'Worker — 2 steps',
        timestamp: 5_000,
        metadata: { domain: 'ui' },
      }),
      makeEntry({
        id: 'm2-final',
        type: 'content',
        text: 'Completed after delegating.',
        timestamp: 11_000,
        metadata: { turnMessageId: 'm2', turnCompleted: true, turnCompletedAt: 12_000 },
      }),
    ];

    const model = buildTurnDisplayModel(entries, new Set());
    expect(model.items.map((item) => item.id)).toEqual(['worked-m2', 'm2-final']);
    const summary = model.items[0];
    expect(summary.kind).toBe('worked_summary');
    if (summary.kind === 'worked_summary') {
      expect(summary.summaryText).toBe('Worked for 10s');
      expect(summary.detailText).toBe('2 tools · 1 agent');
    }
    expect(model.hiddenRowToSummaryId.get('group-1')).toBe('worked-m2');
    expect(model.hiddenRowToSummaryId.get('agent-group-1')).toBe('worked-m2');
  });

  it('omits fabricated duration when timestamps are timeUnknown', () => {
    const entries: FeedEntryLocal[] = [
      makeEntry({
        id: 'imp-0',
        type: 'tool_result',
        text: 'Imported tool result',
        timestamp: 1_000,
        timeUnknown: true,
        metadata: {
          turnMessageId: 'imp-1',
          turnCompleted: true,
          turnCompletedAt: 1_000,
          toolResult: { name: 'read_file' },
        },
      }),
      makeEntry({
        id: 'imp-1',
        type: 'content',
        text: 'Imported answer',
        timestamp: 1_000,
        timeUnknown: true,
        metadata: { turnMessageId: 'imp-1', turnCompleted: true, turnCompletedAt: 1_000 },
      }),
    ];

    const model = buildTurnDisplayModel(entries, new Set());
    const summary = model.items[0];
    expect(summary.kind).toBe('worked_summary');
    if (summary.kind === 'worked_summary') {
      expect(summary.summaryText).toBe('Worked');
      expect(summary.durationMs).toBeUndefined();
      expect(summary.timeUnknown).toBe(true);
    }
  });
});
