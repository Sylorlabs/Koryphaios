import { describe, expect, it } from 'vitest';
import type { FeedEntryLocal } from '$lib/types';
import { collectCompareGroups, compareCardsByAnchor, parseWorkerResults } from './compare-groups';

let seq = 0;
function tool(
  name: string,
  input: Record<string, unknown>,
  result?: { output: string; isError?: boolean; durationMs?: number; criticOutcome?: string },
): FeedEntryLocal {
  const id = `call-${++seq}`;
  return {
    id: `row-${id}`,
    timestamp: seq,
    type: result ? 'tool_result' : 'tool_call',
    agentId: 'kory-manager',
    agentName: 'Kory',
    glowClass: '',
    text: '',
    metadata: {
      sessionId: 'chat',
      toolCall: { id, name, input },
      ...(result
        ? { toolResult: { callId: id, name, isError: false, durationMs: 0, ...result } }
        : {}),
    },
  };
}

function message(text: string): FeedEntryLocal {
  return {
    id: `msg-${++seq}`,
    timestamp: seq,
    type: 'user_message',
    agentId: 'user',
    agentName: 'You',
    glowClass: '',
    text,
  };
}

const task = 'Implement auth';
const compare = { groupId: 'auth-models' };

describe('compare groups', () => {
  it('groups waited attempts by compare.groupId with model, status, duration and summary', () => {
    const a = tool(
      'delegate_to_worker',
      { task, model: 'openai:gpt-5', compare, worktree: true },
      {
        output: '[compare auth-models · attempt 1 · openai:gpt-5]\nAdded login route and tests.',
        durationMs: 64_000,
      },
    );
    const b = tool(
      'delegate_to_worker',
      { task, model: 'anthropic:claude-x', compare, worktree: true },
      {
        output:
          '[compare auth-models · attempt 2 · anthropic:claude-x]\nWORKER_FAILED: provider rate limited',
        isError: true,
        durationMs: 3_000,
      },
    );
    const other = tool('delegate_to_worker', { task: 'unrelated' }, { output: 'done' });
    const [group] = collectCompareGroups([a, other, b]);
    expect(group.groupId).toBe('auth-models');
    expect(group.task).toBe(task);
    expect(group.finished).toBe(true);
    expect(group.anchorId).toBe(b.id);
    expect(group.attempts).toEqual([
      expect.objectContaining({
        attempt: 1,
        routedModel: 'openai:gpt-5',
        status: 'completed',
        durationMs: 64_000,
        summary: 'Added login route and tests.',
      }),
      expect.objectContaining({
        attempt: 2,
        routedModel: 'anthropic:claude-x',
        status: 'failed',
        summary: 'provider rate limited',
      }),
    ]);
  });

  it('is not finished while an attempt is still running, and renders no card', () => {
    const a = tool(
      'delegate_to_worker',
      { task, compare },
      { output: '[compare auth-models · attempt 1 · m]\nok' },
    );
    const b = tool('delegate_to_worker', { task, compare });
    expect(collectCompareGroups([a, b])[0].finished).toBe(false);
    expect(compareCardsByAnchor([a, b]).size).toBe(0);
  });

  it('joins background attempts to the host continuation by agent id', () => {
    const a = tool(
      'delegate_to_worker',
      { task, model: 'openai:gpt-5', compare, wait: false },
      {
        output:
          'Started background worker child-aaa in compare group auth-models. It runs while you keep working.',
      },
    );
    const b = tool(
      'delegate_to_worker',
      { task, model: 'xai:grok', compare, wait: false },
      {
        output:
          'Started background worker child-bbb in compare group auth-models. It runs while you keep working.',
      },
    );
    expect(collectCompareGroups([a, b])[0].attempts.map((x) => x.status)).toEqual([
      'background',
      'background',
    ]);
    const envelope = message(
      [
        '[Host: background worker results]',
        'Workers you started with wait:false have finished.',
        'Compare group auth-models (2 attempt(s) at the same task):\nWorker child-aaa (completed, openai:gpt-5).\nTask: Implement auth\nShipped it.\n\nWorker child-bbb (failed, xai:grok).\nTask: Implement auth\nWORKER_FAILED: timeout\nCall request_critic_review with compareGroupId "auth-models" if needed.',
      ].join('\n\n'),
    );
    const cards = compareCardsByAnchor([a, b, envelope]);
    const [group] = cards.get(envelope.id)!;
    expect(group.attempts.map((x) => [x.agentId, x.status, x.routedModel, x.summary])).toEqual([
      ['child-aaa', 'completed', 'openai:gpt-5', 'Shipped it.'],
      ['child-bbb', 'failed', 'xai:grok', 'timeout'],
    ]);
  });

  it('attributes the critic review that follows request_critic_review with the group id', () => {
    const a = tool(
      'delegate_to_worker',
      { task, compare },
      { output: '[compare auth-models · attempt 1 · m1]\nA' },
    );
    const b = tool(
      'delegate_to_worker',
      { task, compare },
      { output: '[compare auth-models · attempt 2 · m2]\nB' },
    );
    const request = tool(
      'request_critic_review',
      { reason: 'rank', compareGroupId: 'auth-models' },
      { output: 'recorded' },
    );
    const critic = tool(
      'critic_review',
      { agentId: 'critic-1', task },
      {
        output: 'Ranking: 1. Attempt 2 (m2) 2. Attempt 1 (m1)',
        criticOutcome: 'passed',
      },
    );
    const unrelatedCritic = tool('critic_review', { agentId: 'critic-2' }, { output: 'other' });
    const [group] = collectCompareGroups([a, b, request, critic, unrelatedCritic]);
    expect(group.critic).toEqual({
      status: 'completed',
      outcome: 'passed',
      ranking: 'Ranking: 1. Attempt 2 (m2) 2. Attempt 1 (m1)',
    });
    expect(group.anchorId).toBe(critic.id);
  });

  it('ignores invalid group ids and synthetic agent-spawn rows', () => {
    const bad = tool(
      'delegate_to_worker',
      { task, compare: { groupId: 'has space' } },
      { output: 'x' },
    );
    const spawn = tool(
      'delegate_to_worker',
      { agentId: 'w1', agentName: 'frontend', task },
      { output: 'frontend done' },
    );
    expect(collectCompareGroups([bad, spawn])).toEqual([]);
  });

  it('parses wait_for_agents worker blocks', () => {
    const parsed = parseWorkerResults(
      'Finished (1):\nWorker child-x (completed).\nTask: t\nresult body\n\nStill running (1): child-y. Their results will arrive later.',
    );
    expect(parsed).toEqual([{ agentId: 'child-x', status: 'completed', body: 'result body' }]);
  });
});
