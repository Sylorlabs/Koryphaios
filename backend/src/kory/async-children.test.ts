import { describe, expect, test } from 'bun:test';
import {
  AsyncChildLedger,
  CompareGroupLedger,
  normalizeCompareGroupId,
  renderAsyncChildEnvelope,
  renderWaitResult,
  type AsyncChildRecord,
} from './async-children';

function start(
  ledger: AsyncChildLedger,
  agentId: string,
  extra: Partial<{
    compareGroupId: string;
    completionNotification: 'per_agent' | 'all_done' | 'count';
    completionCount: number;
    completionGroupId: string;
    now: number;
  }> = {},
) {
  return ledger.start({
    agentId,
    task: `task for ${agentId}`,
    abort: new AbortController(),
    now: extra.now ?? 1,
    completionCount: extra.completionCount,
    completionGroupId: extra.completionGroupId,
    ...(extra.compareGroupId ? { compareGroupId: extra.compareGroupId } : {}),
    ...(extra.completionNotification
      ? { completionNotification: extra.completionNotification }
      : {}),
  });
}

describe('async child ledger', () => {
  test('grouped reminders never mix accounts or linked-device grants', () => {
    const ledger = new AsyncChildLedger();
    for (const [agentId, accountId, linkedGrantId] of [
      ['a', 'one', 'g'],
      ['b', 'two', 'g'],
      ['c', 'one', 'remote'],
      ['d', 'one', 'g'],
    ] as const) {
      ledger.start({
        agentId,
        task: agentId,
        abort: new AbortController(),
        linkedGrantId,
        route: { preferredModel: 'codex:gpt', accountId },
        completionNotification: 'all_done',
        completionGroupId: 'review',
      });
      ledger.settle(agentId, { status: 'completed', result: agentId, now: 1 });
    }
    expect(ledger.claimPending('first').map((child) => child.agentId)).toEqual(['a', 'd']);
    expect(ledger.claimPending('second').map((child) => child.agentId)).toEqual(['b']);
    expect(ledger.claimPending('third').map((child) => child.agentId)).toEqual(['c']);
  });

  test('a finished child is delivered exactly once, in completion order', () => {
    const ledger = new AsyncChildLedger();
    start(ledger, 'a', { now: 1 });
    start(ledger, 'b', { now: 2 });
    ledger.settle('b', { status: 'completed', result: 'B done', now: 10 });
    ledger.settle('a', { status: 'failed', result: 'WORKER_FAILED: x', now: 20 });

    expect(ledger.deliverablePending().map((record) => record.agentId)).toEqual(['b', 'a']);
    expect(ledger.claimPending('batch-1').map((record) => record.agentId)).toEqual(['b']);
    expect(ledger.claimPending('batch-2').map((record) => record.agentId)).toEqual(['a']);
    expect(ledger.claimPending('batch-3')).toEqual([]);
    expect(ledger.markBatchDelivered('batch-1').map((record) => record.agentId)).toEqual(['b']);
    expect(ledger.hasOutstanding()).toBe(true);
    expect(ledger.markBatchDelivered('batch-2').map((record) => record.agentId)).toEqual(['a']);
    expect(ledger.hasOutstanding()).toBe(false);
  });

  test('a paused backlog drains in separate reminders by group, policy and threshold', () => {
    const ledger = new AsyncChildLedger();
    for (const id of ['a', 'b', 'c', 'd', 'e', 'solo']) {
      start(ledger, id, {
        completionGroupId: 'tests',
        completionNotification: 'count',
        completionCount: id === 'solo' ? 1 : 2,
      });
    }
    for (const id of ['x', 'y', 'z']) {
      start(ledger, id, {
        completionGroupId: id === 'z' ? 'other' : 'tests',
        completionNotification: 'all_done',
      });
    }
    // No claims while paused. On resume all results are eligible at once.
    const order = ['a', 'solo', 'x', 'z', 'b', 'c', 'd', 'y', 'e'];
    order.forEach((id, now) => ledger.settle(id, { status: 'completed', result: id, now }));
    const batches = [['a', 'b'], ['solo'], ['x', 'y'], ['z'], ['c', 'd'], ['e']];
    for (const [index, expected] of batches.entries()) {
      const batchId = `batch-${index}`;
      expect(ledger.claimPending(batchId).map((r) => r.agentId)).toEqual(expected);
      expect(ledger.markBatchDelivered(batchId).map((r) => r.agentId)).toEqual(expected);
    }
    expect(ledger.claimPending('duplicate')).toEqual([]);
    expect(ledger.hasOutstanding()).toBe(false);
  });

  test('a released batch returns to pending and can be claimed again', () => {
    const ledger = new AsyncChildLedger();
    start(ledger, 'a');
    ledger.settle('a', { status: 'completed', result: 'ok' });
    ledger.claimPending('batch-1');
    expect(ledger.pending()).toEqual([]);
    expect(ledger.releaseBatch('batch-1')).toBe(1);
    expect(ledger.claimPending('batch-2').map((record) => record.agentId)).toEqual(['a']);
  });

  test('per_agent remains the default automatic delivery policy', () => {
    const ledger = new AsyncChildLedger();
    const record = start(ledger, 'a');
    start(ledger, 'still-running');
    ledger.settle('a', { status: 'completed', result: 'A' });
    expect(record.completionNotification).toBe('per_agent');
    expect(ledger.claimPending('batch-1').map((child) => child.agentId)).toEqual(['a']);
  });

  test('all_done holds finished workers until no background worker is running', () => {
    const ledger = new AsyncChildLedger();
    start(ledger, 'a', { completionNotification: 'all_done', now: 1 });
    start(ledger, 'b', { completionNotification: 'all_done', now: 2 });
    ledger.settle('a', { status: 'completed', result: 'A', now: 10 });

    expect(ledger.deliverablePending()).toEqual([]);
    expect(ledger.claimPending('batch-early')).toEqual([]);

    ledger.settle('b', { status: 'failed', result: 'WORKER_FAILED: B', now: 20 });
    expect(ledger.claimPending('batch-final').map((child) => child.agentId)).toEqual(['a', 'b']);
  });

  test('all_done is not released by a cancelled worker, but completed siblings are', () => {
    const ledger = new AsyncChildLedger();
    start(ledger, 'done', { completionNotification: 'all_done' });
    start(ledger, 'cancelled', { completionNotification: 'all_done' });
    ledger.settle('done', { status: 'completed', result: 'finished' });
    ledger.settle('cancelled', { status: 'cancelled', result: 'stopped' });

    expect(ledger.claimPending('batch-final').map((child) => child.agentId)).toEqual(['done']);
  });

  test('count batches exclude claimed workers and flush a short tail independently of other groups', () => {
    const ledger = new AsyncChildLedger();
    for (const agentId of ['a', 'b', 'c', 'd', 'e', 'other']) {
      start(ledger, agentId, {
        completionNotification: 'count',
        completionCount: 2,
        completionGroupId: agentId === 'other' ? 'other' : 'tests',
      });
    }
    ledger.settle('a', { status: 'completed', result: 'A', now: 1 });
    expect(ledger.claimPending('early')).toHaveLength(0);
    ledger.settle('c', { status: 'failed', result: 'C', now: 2 });
    expect(ledger.claimPending('first').map((r) => r.agentId)).toEqual(['a', 'c']);
    ledger.settle('b', { status: 'completed', result: 'B', now: 3 });
    expect(ledger.claimPending('early')).toHaveLength(0);
    ledger.settle('e', { status: 'completed', result: 'E', now: 4 });
    expect(ledger.claimPending('second').map((r) => r.agentId)).toEqual(['b', 'e']);
    ledger.settle('d', { status: 'completed', result: 'D', now: 5 });
    expect(ledger.claimPending('last').map((r) => r.agentId)).toEqual(['d']);
    expect(ledger.selectForWait(undefined, 'other').records.map((r) => r.agentId)).toEqual([
      'other',
    ]);
  });

  test('a selected set can reclaim parked results and releases once the last member cancels', () => {
    const ledger = new AsyncChildLedger();
    const a = start(ledger, 'a');
    const b = start(ledger, 'b');
    start(ledger, 'unrelated');
    ledger.settle('a', { status: 'completed', result: 'A' });
    ledger.claimPending('previous');
    ledger.setReminder([a, b], 'pair');
    expect(ledger.queuedBatch('previous')).toHaveLength(0);
    expect(ledger.claimPending('early')).toHaveLength(0);
    ledger.settle('b', { status: 'cancelled', result: 'cancel' });
    expect(ledger.claimPending('pair-results')).toEqual([a]);
  });

  test('joining any two workers blocks automatic reminders only for those being joined', async () => {
    const ledger = new AsyncChildLedger();
    const records = ['a', 'b', 'c'].map((id) => start(ledger, id));
    const joined = ledger.join(records, { count: 2 });
    ledger.settle('c', { status: 'completed', result: 'C', now: 1 });
    expect(ledger.claimPending('partial')).toHaveLength(0);
    ledger.settle('a', { status: 'completed', result: 'A', now: 2 });
    expect((await joined).map((r) => r.agentId)).toEqual(['c', 'a']);
    expect(ledger.selectForWait(['a', 'c']).records).toHaveLength(0);
    ledger.settle('b', { status: 'completed', result: 'B' });
    expect(ledger.claimPending('remaining').map((r) => r.agentId)).toEqual(['b']);
  });

  test('an aborted join preserves completed results and a timed out join claims only finished members', async () => {
    const ledger = new AsyncChildLedger();
    const records = ['a', 'b'].map((id) => start(ledger, id));
    const controller = new AbortController();
    const joined = ledger.join(records, { signal: controller.signal });
    ledger.settle('a', { status: 'completed', result: 'A' });
    controller.abort();
    expect(await joined).toEqual([]);
    expect(ledger.deliverablePending()).toEqual([records[0]!]);
    expect(await ledger.join(records, { timeoutSec: 0.001 })).toEqual([records[0]!]);
    expect(ledger.claimPending('duplicate')).toHaveLength(0);
    const disposed = ledger.join(records, {});
    ledger.dispose();
    expect(await disposed).toEqual([]);
  });

  test('settlement is idempotent: the first outcome wins', () => {
    const ledger = new AsyncChildLedger();
    const record = start(ledger, 'a');
    ledger.settle('a', { status: 'completed', result: 'first' });
    ledger.settle('a', { status: 'cancelled', result: 'second' });
    expect(record.status).toBe('completed');
    expect(record.result).toBe('first');
  });

  test('wait_for_agents claims finished results so the continuation never repeats them', () => {
    const ledger = new AsyncChildLedger();
    start(ledger, 'a');
    start(ledger, 'b');
    ledger.settle('a', { status: 'completed', result: 'A' });
    const selected = ledger.selectForWait(undefined);
    expect(selected.records.map((record) => record.agentId)).toEqual(['a', 'b']);
    const claimed = ledger.claimForWait(
      selected.records.filter((record) => record.status !== 'running'),
    );
    expect(claimed.map((record) => record.agentId)).toEqual(['a']);
    expect(ledger.pending()).toEqual([]);
    expect(ledger.hasOutstanding()).toBe(true);
    expect(ledger.selectForWait(['a']).unknown).toEqual([]);
    expect(ledger.selectForWait(['missing']).unknown).toEqual(['missing']);
  });

  test('a claimed-by-wait result leaves a queued batch empty', () => {
    const ledger = new AsyncChildLedger();
    start(ledger, 'a');
    ledger.settle('a', { status: 'completed', result: 'A' });
    ledger.claimPending('batch-1');
    ledger.claimForWait(ledger.selectForWait(['a']).records);
    expect(ledger.queuedBatch('batch-1')).toEqual([]);
  });

  test('abortRunning signals only running children', () => {
    const ledger = new AsyncChildLedger();
    const running = start(ledger, 'a');
    start(ledger, 'b');
    ledger.settle('b', { status: 'completed', result: 'B' });
    expect(ledger.abortRunning()).toBe(1);
    expect(running.abort.signal.aborted).toBe(true);
  });

  test('duplicate handles are rejected', () => {
    const ledger = new AsyncChildLedger();
    start(ledger, 'a');
    expect(() => start(ledger, 'a')).toThrow(/already tracked/);
  });

  test('two chats keep separate ledgers', () => {
    const chatOne = new AsyncChildLedger();
    const chatTwo = new AsyncChildLedger();
    start(chatOne, 'shared-id');
    expect(chatTwo.get('shared-id')).toBeUndefined();
    chatOne.settle('shared-id', { status: 'completed', result: 'only chat one' });
    expect(chatTwo.pending()).toEqual([]);
  });
});

describe('compare groups', () => {
  test('group ids are validated tokens', () => {
    expect(normalizeCompareGroupId(' auth-models ')).toBe('auth-models');
    expect(normalizeCompareGroupId('bad id')).toBeUndefined();
    expect(normalizeCompareGroupId('')).toBeUndefined();
    expect(normalizeCompareGroupId(7)).toBeUndefined();
  });

  test('attempts are recorded per group and re-recording an agent replaces it', () => {
    const groups = new CompareGroupLedger();
    expect(
      groups.record('g1', { agentId: 'x', model: 'a:one', status: 'completed', result: 'r1' }),
    ).toBe(1);
    expect(
      groups.record('g1', { agentId: 'y', model: 'a:two', status: 'failed', result: 'r2' }),
    ).toBe(2);
    expect(
      groups.record('g1', { agentId: 'x', model: 'a:one', status: 'completed', result: 'r1b' }),
    ).toBe(2);
    expect(groups.attempts('g1').map((attempt) => attempt.result)).toEqual(['r1b', 'r2']);
    expect(groups.has('g2')).toBe(false);
  });

  test('a ranking section names every attempt and asks the critic to rank them', () => {
    const groups = new CompareGroupLedger();
    groups.record('g1', {
      agentId: 'x',
      model: 'a:one',
      status: 'completed',
      result: 'first answer',
    });
    groups.record('g1', {
      agentId: 'y',
      model: 'a:two',
      status: 'completed',
      result: 'second answer',
    });
    const section = groups.renderRankingSection('g1') ?? '';
    expect(section).toContain('COMPARE GROUP g1: 2 independent attempt(s)');
    expect(section).toContain('Attempt 1 (x, a:one, completed)');
    expect(section).toContain('Attempt 2 (y, a:two, completed)');
    expect(section).toContain('Rank the attempts');
    expect(groups.renderRankingSection('missing')).toBeUndefined();
  });

  test('a compare group is isolated per session ledger', () => {
    const one = new CompareGroupLedger();
    const two = new CompareGroupLedger();
    one.record('g', { agentId: 'x', status: 'completed', result: 'r' });
    expect(two.has('g')).toBe(false);
  });
});

describe('host-authored continuation text', () => {
  const record = (agentId: string, extra: Partial<AsyncChildRecord>): AsyncChildRecord => {
    const ledger = new AsyncChildLedger();
    const created = start(ledger, agentId);
    ledger.settle(agentId, { status: 'completed', result: 'answer' });
    return Object.assign(created, extra);
  };

  test('the envelope is labelled as host-written, names each worker and groups compare attempts', () => {
    const text = renderAsyncChildEnvelope([
      record('plain', {}),
      record('c1', { compareGroupId: 'g1', routedModel: 'openai:gpt' }),
      record('c2', { compareGroupId: 'g1' }),
    ]);
    expect(text.startsWith('[Host: background worker results]')).toBe(true);
    expect(text).toContain('written by the host, not the user');
    expect(text).toContain('Worker plain (completed).');
    expect(text).toContain('Worker c1 (completed, openai:gpt).');
    expect(text).toContain('Compare group g1 (2 attempt(s)');
    expect(text).toContain('compareGroupId "g1"');
  });

  test('a long worker result is bounded in the continuation', () => {
    const big = 'x'.repeat(20_000);
    const ledger = new AsyncChildLedger();
    start(ledger, 'big');
    ledger.settle('big', { status: 'completed', result: big });
    const text = renderAsyncChildEnvelope(ledger.list());
    expect(text.length).toBeLessThan(7_000);
    expect(text).toContain('[truncated;');
  });

  test('wait results separate finished, running and unknown ids', () => {
    const finished = [record('done', {})];
    const text = renderWaitResult({ finished, running: [record('busy', {})], unknown: ['ghost'] });
    expect(text).toContain('Finished (1):');
    expect(text).toContain('Still running (1): busy');
    expect(text).toContain('Unknown agent ids (not started in this chat): ghost.');
    expect(renderWaitResult({ finished: [], running: [], unknown: [] })).toBe(
      'No background workers are outstanding in this chat.',
    );
  });
});
