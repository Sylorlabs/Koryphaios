import { describe, expect, it, vi } from 'vitest';
import type { TerminalScrollback } from '@koryphaios/shared';
import { TerminalStream, decodeBase64 } from './terminal-stream';

const b64 = (text: string) => btoa(text);
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function screen() {
  const writes: string[] = [];
  let resets = 0;
  return {
    sink: {
      reset: () => {
        resets++;
        writes.length = 0;
      },
      write: (bytes: Uint8Array) => writes.push(text(bytes)),
    },
    get output() {
      return writes.join('');
    },
    get resets() {
      return resets;
    },
  };
}

function scrollback(throughSeq: number, data: string, truncated = false): TerminalScrollback {
  return { terminalId: 't1', fromSeq: 1, throughSeq, data: b64(data), truncated };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('TerminalStream', () => {
  it('restores from scrollback and applies only live chunks newer than throughSeq', async () => {
    const view = screen();
    const fetch = vi.fn(async () => scrollback(3, 'abc'));
    const stream = new TerminalStream(fetch);
    await stream.attach(view.sink);
    expect(view.output).toBe('abc');

    stream.onOutput(2, b64('b')); // already in the snapshot
    stream.onOutput(3, b64('c'));
    stream.onOutput(4, b64('d'));
    stream.onOutput(5, b64('e'));
    expect(view.output).toBe('abcde');
    expect(stream.appliedThroughSeq).toBe(5);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('holds chunks that arrive during the snapshot fetch and replays the ones it lacks', async () => {
    const view = screen();
    const first = deferred<TerminalScrollback>();
    const stream = new TerminalStream(() => first.promise);
    const ready = stream.attach(view.sink);
    stream.onOutput(2, b64('2'));
    stream.onOutput(3, b64('3'));
    expect(stream.pendingCount).toBe(2);
    first.resolve(scrollback(2, '12'));
    await ready;
    expect(view.output).toBe('123');
    expect(stream.appliedThroughSeq).toBe(3);
    expect(stream.pendingCount).toBe(0);
  });

  it('refetches the scrollback on a sequence gap instead of rendering a torn screen', async () => {
    const view = screen();
    const fetch = vi
      .fn<() => Promise<TerminalScrollback>>()
      .mockResolvedValueOnce(scrollback(1, 'a'))
      .mockResolvedValueOnce(scrollback(4, 'abcd'));
    const stream = new TerminalStream(fetch);
    await stream.attach(view.sink);

    stream.onOutput(4, b64('d')); // 2 and 3 were lost
    expect(view.output).toBe('a');
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(view.output).toBe('abcd'));
    expect(view.resets).toBe(2);

    stream.onOutput(5, b64('e'));
    expect(view.output).toBe('abcde');
  });

  it('bounds follow-up refetches when the server keeps returning an older snapshot', async () => {
    const view = screen();
    const fetch = vi.fn(async () => scrollback(1, 'a'));
    const stream = new TerminalStream(fetch, { maxConsecutiveResyncs: 3 });
    await stream.attach(view.sink);
    stream.onOutput(9, b64('z'));
    await vi.waitFor(() => expect(stream.isSyncing).toBe(false));
    await new Promise((r) => setTimeout(r, 0));
    // attach + up to three chained refetches for the one gap, then it stops.
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(4);
    expect(view.output).toBe('a');
  });

  it('reports a failed restore and drops everything after detach', async () => {
    const onError = vi.fn();
    const view = screen();
    const stream = new TerminalStream(
      async () => {
        throw new Error('gone');
      },
      { onError },
    );
    await stream.attach(view.sink);
    expect(onError).toHaveBeenCalled();
    stream.detach();
    stream.onOutput(1, b64('x'));
    expect(view.output).toBe('');
  });

  it('decodes raw bytes, including partial UTF-8', () => {
    expect(Array.from(decodeBase64(btoa('\xe2\x82')))).toEqual([0xe2, 0x82]);
    expect(decodeBase64('').length).toBe(0);
  });
});
