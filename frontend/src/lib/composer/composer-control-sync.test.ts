import { describe, expect, it, vi } from 'vitest';
import {
  createComposerControlSync,
  type ComposerControlSelection,
  type RevisionedComposerSelection,
} from './composer-control-sync';
const item = (m: string, accountId = 'account-a'): ComposerControlSelection => ({
  provider: 'openai',
  model: m,
  accountId,
  reasoningLevel: 'high',
  modelParameters: { temperature: 0.2 },
});
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((r, j) => {
    resolve = r;
    reject = j;
  });
  return { promise, resolve, reject };
};
const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('recipient composer CAS client', () => {
  it('serializes edits per target and never overwrites another chat', async () => {
    const first = deferred<RevisionedComposerSelection>();
    const write = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockImplementation(async (_id, rev, choice) => ({ ...choice, revision: rev + 1 }));
    const sync = createComposerControlSync({ write, reload: async () => undefined });
    sync.observe('parent', { ...item('A'), revision: 4 });
    sync.observe('child', { ...item('B'), revision: 1 });
    sync.edit('child', item('C', 'account-child'));
    await flush();
    sync.edit('child', item('D', 'account-child'));
    expect(write).toHaveBeenCalledTimes(1);
    first.resolve({ ...item('C', 'account-child'), revision: 2 });
    expect(await sync.ensure('child', item('D', 'account-child'))).toBe(true);
    expect(write.mock.calls.map((c) => [c[0], c[1], c[2].model])).toEqual([
      ['child', 1, 'C'],
      ['child', 2, 'D'],
    ]);
    expect(sync.read('parent').confirmed?.model).toBe('A');
  });

  it('accepts websocket echo before HTTP but preserves a second deliberate edit', async () => {
    const first = deferred<RevisionedComposerSelection>();
    const write = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockImplementation(async (_id, rev, choice) => ({ ...choice, revision: rev + 1 }));
    const sync = createComposerControlSync({ write, reload: async () => undefined });
    sync.edit('a', item('A'));
    await flush();
    sync.edit('a', item('B'));
    sync.observe('a', { ...item('A'), revision: 1 });
    first.resolve({ ...item('A'), revision: 1 });
    expect(await sync.ensure('a', item('B'))).toBe(true);
    expect(write.mock.calls.map((c) => c[1])).toEqual([0, 1]);
  });

  it('remote selection wins a conflict, drops stale queued edits, and blocks stale send', async () => {
    const first = deferred<RevisionedComposerSelection>();
    const write = vi.fn().mockReturnValue(first.promise);
    const sync = createComposerControlSync({ write, reload: async () => undefined });
    sync.observe('a', { ...item('A'), revision: 1 });
    sync.edit('a', item('B'));
    await flush();
    sync.edit('a', item('C'));
    sync.observe('a', { ...item('Remote', 'account-r'), revision: 2 });
    first.reject(new Error('409'));
    expect(await sync.ensure('a', item('C'))).toBe(false);
    expect(sync.read('a')).toMatchObject({
      status: 'conflict',
      confirmed: { model: 'Remote', accountId: 'account-r' },
    });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('reloads the server on a CAS conflict, preserves stale send failure, never auto retries', async () => {
    const remote = { ...item('Remote'), revision: 3 };
    const write = vi.fn().mockRejectedValue(new Error('409'));
    const sync = createComposerControlSync({ write, reload: async () => remote });
    sync.observe('a', { ...item('A'), revision: 1 });
    sync.edit('a', item('B'));
    expect(await sync.ensure('a', item('B'))).toBe(false);
    expect(sync.read('a')).toMatchObject({ status: 'conflict', confirmed: remote });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('discards a picker edit captured before a remote revision arrived', async () => {
    const write = vi.fn();
    const sync = createComposerControlSync({ write, reload: async () => undefined });
    sync.observe('a', { ...item('A'), revision: 1 });
    sync.observe('a', { ...item('Remote'), revision: 2 });
    sync.edit('a', item('Stale edit'), 1);
    expect(await sync.ensure('a', item('Stale edit'))).toBe(false);
    expect(sync.read('a').status).toBe('conflict');
    expect(sync.read('a').confirmed?.model).toBe('Remote');
    expect(write).not.toHaveBeenCalled();
  });

  it('seeds only once, ignores stale observations and fails closed when persistence is unavailable', async () => {
    const write = vi
      .fn()
      .mockImplementation(async (_id, rev, choice) => ({ ...choice, revision: rev + 1 }));
    const sync = createComposerControlSync({ write, reload: async () => undefined });
    expect(sync.seed('a', item('A'))).toBe(true);
    expect(sync.seed('a', item('B'))).toBe(false);
    expect(await sync.ensure('a', item('A'))).toBe(true);
    sync.observe('a', { ...item('stale'), revision: 0 });
    expect(sync.seed('a', item('B'))).toBe(false);
    write.mockRejectedValueOnce(new Error('offline'));
    sync.edit('a', item('C'));
    expect(await sync.ensure('a', item('C'))).toBe(false);
    expect(sync.read('a')).toMatchObject({ status: 'failed', error: 'offline' });
  });
});
