import { expect, test } from 'bun:test';
import { RelayClient } from '../relay-client';

const relayUrl = 'https://relay.invalid';
const session = {
  ok: true,
  sessionId: 'fixture-session',
  sessionToken: 'fixture-token',
  joinCode: 'ABCDEFGH',
};
const started = {
  sessionId: session.sessionId,
  inviteBase: relayUrl,
  joinCode: session.joinCode,
};

type Settlement<T> =
  | { kind: 'pending' }
  | { kind: 'resolved'; value: T }
  | { kind: 'rejected'; error: unknown };

function observe<T>(promise: Promise<T>): () => Settlement<T> {
  let result: Settlement<T> = { kind: 'pending' };
  void promise.then(
    (value) => {
      result = { kind: 'resolved', value };
    },
    (error: unknown) => {
      result = { kind: 'rejected', error };
    },
  );
  return () => result;
}

// The fake fetch, JSON response, and socket callbacks introduce only promise
// microtasks. A bounded drain never waits for a pending connection or real time.
async function flushMicrotasks() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function expectRejected(result: Settlement<unknown>, message: string) {
  expect(result.kind).toBe('rejected');
  if (result.kind !== 'rejected') return;
  expect(result.error).toBeInstanceOf(Error);
  expect((result.error as Error).message).toBe(message);
}

class FixtureSocket {
  static readonly OPEN = 1;
  readyState = 0;
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  addEventListener(type: string, listener: (event: unknown) => void) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  private emit(type: string, event: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  open() {
    if (this.readyState !== 0) throw new Error('Unexpected fixture open');
    this.readyState = FixtureSocket.OPEN;
    this.emit('open', {});
  }

  error() {
    this.emit('error', new Error('Fixture transport error'));
  }

  // close() intentionally emits synchronously to test timeout settlement order.
  close(code = 1000) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', { code });
  }
}

class FixtureTimers {
  private nextId = 1;
  private tasks = new Map<number, { delay: number; run: () => unknown }>();

  set = (callback: (...args: unknown[]) => unknown, delay = 0, ...args: unknown[]) => {
    const id = this.nextId++;
    this.tasks.set(id, { delay, run: () => callback(...args) });
    return id;
  };

  clear = (id: unknown) => {
    if (typeof id === 'number') this.tasks.delete(id);
  };

  get delays() {
    return [...this.tasks.values()].map((task) => task.delay).sort((a, b) => a - b);
  }

  fire(delay: number) {
    const matches = [...this.tasks.entries()].filter(([, task]) => task.delay === delay);
    expect(matches).toHaveLength(1);
    const [id, task] = matches[0]!;
    this.tasks.delete(id);
    return task.run();
  }

  clearAll() {
    this.tasks.clear();
  }
}

function fixture() {
  const timers = new FixtureTimers();
  const sockets: FixtureSocket[] = [];
  const urls: string[] = [];
  const fetchCalls: string[] = [];

  class FakeWebSocket extends FixtureSocket {
    constructor(url: string) {
      super();
      urls.push(url);
      sockets.push(this);
    }
  }

  const fakeFetch = async (input: unknown, init?: RequestInit) => {
    expect(input).toBe(`${relayUrl}/session`);
    expect(init?.method).toBe('POST');
    fetchCalls.push(String(input));
    return { ok: true, status: 200, json: async () => session };
  };

  const client = new RelayClient({ relayUrl, hostSecret: 'fixture-secret' });
  const globals = {
    WebSocket: FakeWebSocket,
    fetch: fakeFetch,
    setTimeout: timers.set,
    clearTimeout: timers.clear,
  };
  const descriptors = Object.keys(globals).map((key) => ({
    key,
    descriptor: Object.getOwnPropertyDescriptor(globalThis, key),
  }));

  async function run(body: () => Promise<void>) {
    let completed = false;
    try {
      for (const [key, value] of Object.entries(globals)) {
        if (!Reflect.set(globalThis, key, value)) throw new Error(`Cannot replace fixture ${key}`);
      }
      await body();
      completed = true;
    } finally {
      try {
        await client.disconnect();
        if (completed) expect(timers.delays).toEqual([]);
      } finally {
        timers.clearAll();
        for (const { key, descriptor } of descriptors.reverse()) {
          if (descriptor) Object.defineProperty(globalThis, key, descriptor);
          else Reflect.deleteProperty(globalThis, key);
        }
      }
    }
  }

  async function start() {
    const read = observe(client.startSession(session.sessionId));
    await flushMicrotasks();
    expect(sockets).toHaveLength(1);
    expect(urls).toEqual(['wss://relay.invalid/ws?token=fixture-token']);
    expect(fetchCalls).toEqual([`${relayUrl}/session`]);
    expect(timers.delays).toEqual([10_000]);
    expect(read()).toEqual({ kind: 'pending' });
    return read;
  }

  return { client, timers, sockets, urls, fetchCalls, run, start };
}

test('pre-open close without an error rejects the host connection', async () => {
  const f = fixture();
  await f.run(async () => {
    const read = await f.start();
    f.sockets[0]!.close(1006);
    await flushMicrotasks();

    expectRejected(read(), 'Relay WS closed before opening');
    expect(f.client.isConnected).toBe(false);
    expect(f.timers.delays).toEqual([5_000]);
    expect(f.sockets).toHaveLength(1);
  });
});

test('timeout retains its original error when close emits synchronously', async () => {
  const f = fixture();
  await f.run(async () => {
    const read = await f.start();
    f.timers.fire(10_000);
    await flushMicrotasks();

    expectRejected(read(), 'Relay WS connection timed out');
    expect(f.client.isConnected).toBe(false);
    expect(f.timers.delays).toEqual([5_000]);
  });
});

test('error-first settlement survives a subsequent socket close', async () => {
  const f = fixture();
  await f.run(async () => {
    const read = await f.start();
    f.sockets[0]!.error();
    expect(f.timers.delays).toEqual([]);
    f.sockets[0]!.close(1006);
    await flushMicrotasks();

    expectRejected(read(), 'Relay WS error');
    expect(f.timers.delays).toEqual([5_000]);
  });
});

test('open then close resolves and reconnects using the same session', async () => {
  const f = fixture();
  await f.run(async () => {
    const read = await f.start();
    f.sockets[0]!.open();
    expect(f.client.isConnected).toBe(true);
    expect(f.timers.delays).toEqual([]);
    f.sockets[0]!.close(1006);
    await flushMicrotasks();

    expect(read()).toEqual({ kind: 'resolved', value: started });
    expect(f.client.isConnected).toBe(false);
    expect(f.timers.delays).toEqual([5_000]);
    const reconnect = observe(Promise.resolve(f.timers.fire(5_000)));
    expect(f.sockets).toHaveLength(2);
    expect(f.urls).toEqual([
      'wss://relay.invalid/ws?token=fixture-token',
      'wss://relay.invalid/ws?token=fixture-token',
    ]);
    expect(f.fetchCalls).toEqual([`${relayUrl}/session`]);
    expect(f.timers.delays).toEqual([10_000]);
    f.sockets[1]!.open();
    await flushMicrotasks();

    expect(reconnect()).toEqual({ kind: 'resolved', value: undefined });
    expect(f.client.isConnected).toBe(true);
    expect(f.client.currentSessionId).toBe(session.sessionId);
    expect(f.timers.delays).toEqual([]);
    expect(read()).toEqual({ kind: 'resolved', value: started });
  });
});

test('intentional host disconnect before open settles without scheduling reconnect', async () => {
  const f = fixture();
  await f.run(async () => {
    const read = await f.start();
    await f.client.disconnect();
    await flushMicrotasks();

    expectRejected(read(), 'Relay WS closed before opening');
    expect(f.client.isConnected).toBe(false);
    expect(f.client.currentSessionId).toBeNull();
    expect(f.timers.delays).toEqual([]);
    expect(f.sockets).toHaveLength(1);
  });
});

test('intentional post-open disconnect preserves result and suppresses reconnect', async () => {
  const f = fixture();
  await f.run(async () => {
    const read = await f.start();
    f.sockets[0]!.open();
    await f.client.disconnect();
    await flushMicrotasks();

    expect(read()).toEqual({ kind: 'resolved', value: started });
    expect(f.client.isConnected).toBe(false);
    expect(f.client.currentSessionId).toBeNull();
    expect(f.timers.delays).toEqual([]);
    expect(f.sockets).toHaveLength(1);
  });
});

test('intentional host disconnect cancels an already scheduled reconnect', async () => {
  const f = fixture();
  await f.run(async () => {
    const read = await f.start();
    f.sockets[0]!.open();
    f.sockets[0]!.close(1006);
    await flushMicrotasks();
    expect(read()).toEqual({ kind: 'resolved', value: started });
    expect(f.timers.delays).toEqual([5_000]);

    await f.client.disconnect();
    expect(f.timers.delays).toEqual([]);
    expect(f.client.isConnected).toBe(false);
    expect(f.client.currentSessionId).toBeNull();
    expect(f.sockets).toHaveLength(1);
  });
});
