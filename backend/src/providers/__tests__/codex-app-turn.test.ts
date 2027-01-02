import { afterEach, describe, expect, test } from 'bun:test';
import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { discardTree } from '../../runtime/discard-tree';
import { CodexAppServer } from '../codex-app-server';
import { codexProfileHomeName } from '../cli-bridges';
import { streamCodexAppTurn, type CodexAppTurnOptions } from '../codex-app-turn';
import type { ProviderEvent, ProviderSteeringHandle } from '../types';

type Request = { id?: number; method: string; params?: Record<string, unknown>; result?: unknown };

class ScriptedCodex extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable;
  readonly requests: Request[] = [];
  readonly waiters = new Map<string, (value: Request) => void>();
  exitCode: number | null = null;
  signalCode: string | null = null;
  done = false;
  replyModel?: string;

  constructor(private readonly version = '0.174.0') {
    super();
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        const message = JSON.parse(chunk.toString()) as Request;
        this.requests.push(message);
        this.waiters.get(message.method)?.(message);
        if (message.method === 'initialize') {
          this.reply(message, { userAgent: `Koryphaios/${this.version} (test fixture)` });
        } else if (message.method === 'thread/start') {
          this.reply(message, {
            thread: { id: 'thread-1', ephemeral: true },
            model: this.replyModel,
            approvalPolicy: 'never',
            sandbox: { type: 'readOnly' },
          });
        } else if (message.method === 'turn/start') {
          this.reply(message, { turn: { id: 'turn-1' } });
        }
        callback();
      },
    });
  }

  request(method: string): Promise<Request> {
    const found = this.requests.find((request) => request.method === method);
    if (found) return Promise.resolve(found);
    return new Promise((resolve) => this.waiters.set(method, resolve));
  }

  reply(request: Request, result: unknown): void {
    this.send({ id: request.id, result });
  }

  notify(method: string, params: Record<string, unknown> = {}, emittedAtMs?: number): void {
    this.send({
      method,
      emittedAtMs,
      params: { threadId: 'thread-1', turnId: 'turn-1', ...params },
    });
  }

  send(frame: unknown): void {
    this.stdout.write(`${JSON.stringify(frame)}\n`);
  }

  finish(status: string): void {
    this.notify('turn/completed', { turn: { id: 'turn-1', status } });
  }

  userItem(id: string, text: string): void {
    this.notify('item/started', {
      item: {
        type: 'userMessage',
        id: 'native-user',
        clientId: id,
        content: [{ type: 'text', text }],
      },
    });
  }

  exit(code: number | null): void {
    if (this.done) return;
    this.done = true;
    this.exitCode = code;
    this.emit('exit', code);
    this.emit('close', code);
  }

  kill(signal: string): boolean {
    this.signalCode = signal;
    this.exit(null);
    return true;
  }
}

const disposables: string[] = [];

afterEach(() => {
  for (const path of disposables.splice(0)) discardTree(path);
});

function start(
  child: ScriptedCodex,
  signal?: AbortSignal,
  onEvent?: (event: ProviderEvent) => void,
) {
  const root = mkdtempSync(join(tmpdir(), 'kory-codex-app-turn-'));
  const home = join(root, 'codex-home');
  disposables.push(root);
  const ready = Promise.withResolvers<ProviderSteeringHandle>();
  const channels: Array<ProviderSteeringHandle | null> = [];
  const options: CodexAppTurnOptions = {
    binary: 'codex',
    codexHome: home,
    cwd: home,
    env: { CODEX_HOME: home },
    spawnChild: (() => child) as unknown as typeof spawn,
    signal,
    idleMs: 1_000,
    ceilingMs: 4_000,
    threadOptions: { model: 'selected' },
    turnOptions: { input: [] },
    onNativeReady: () => undefined,
    onSteeringReady: (handle) => {
      channels.push(handle);
      if (handle) ready.resolve(handle);
    },
    completedItem: (item) =>
      item.type === 'agentMessage' ? [{ type: 'content_delta', content: String(item.text) }] : [],
    usage: (usage) => [{ type: 'usage_update', tokensIn: Number(usage.inputTokens) }],
    failure: () => ({ type: 'error', error: 'synthetic non-success' }),
  };
  const stream = streamCodexAppTurn(options);
  const collect = async () => {
    const events: ProviderEvent[] = [];
    for (;;) {
      const next = await stream.next();
      if (next.done) return { events, native: next.value };
      events.push(next.value);
      onEvent?.(next.value);
    }
  };
  const complete = collect();
  const readyOrTerminal = Promise.race([
    ready.promise,
    complete.then((result) => {
      throw new Error(
        `Codex never published a turn handle (${JSON.stringify(result)}, ${child.requests.map((request) => request.method).join(', ')})`,
      );
    }),
  ]);
  // The legacy portability case intentionally waits only for completion.
  void readyOrTerminal.catch(() => undefined);
  return { ready: readyOrTerminal, complete, channels };
}

describe('Codex account discovery', () => {
  test('does not share homes for identical leaf names under different managed logins', () => {
    const home = (profile: string) => codexProfileHomeName(join(tmpdir(), profile, '.codex'));
    expect(home('account-one')).not.toBe(home('account-two'));
    expect(home('account-one')).toBe(home('account-one'));
  });
  test.each([false, true])(
    'requires a complete paginated catalog and a valid cursor (repeated %s)',
    async (repeat) => {
      const child = new ScriptedCodex();
      const root = mkdtempSync(join(tmpdir(), 'kory-codex-discovery-'));
      disposables.push(root);
      const server = new CodexAppServer(root, 'codex', {
        discovery: {
          spawnChild: (() => child) as unknown as typeof spawn,
          env: { CODEX_HOME: root },
          timeoutMs: 1_500,
        },
      });
      try {
        const result = server.listModels();
        const first = await child.request('model/list');
        expect(child.requests.map((message) => message.method)).toEqual([
          'initialize',
          'initialized',
          'model/list',
        ]);
        const next = Promise.withResolvers<Request>();
        child.waiters.set('model/list', next.resolve);
        child.reply(first, {
          data: [{ model: 'a' }, { model: 'hidden', hidden: true }],
          nextCursor: 'next',
        });
        const second = await next.promise;
        expect(second.params?.cursor).toBe('next');
        const reply = Buffer.from(
          JSON.stringify({
            id: second.id,
            result: {
              data: [{ model: 'b', displayName: 'B 😊' }],
              nextCursor: repeat ? 'next' : null,
            },
          }) + '\n',
        );
        const split = reply.indexOf(Buffer.from('😊')) + 1;
        child.stdout.write(reply.subarray(0, split));
        child.stdout.write(reply.subarray(split));
        if (repeat) await expect(result).rejects.toThrow('cursor');
        else expect(await result).toEqual([{ model: 'a' }, { model: 'b', displayName: 'B 😊' }]);
      } finally {
        await server.close();
      }
    },
  );
});

describe('Codex app-server turn transport', () => {
  test('publishes agent commentary before the agent message or turn completes', async () => {
    const child = new ScriptedCodex();
    const turns = start(child, undefined, (event) => {
      if (event.type !== 'content_delta' || event.content !== 'Checking.') return;
      child.notify('item/completed', {
        item: { type: 'agentMessage', id: 'commentary', text: 'Checking.' },
      });
      child.finish('completed');
    });
    await turns.ready;
    child.notify('item/agentMessage/delta', { itemId: 'commentary', delta: 'Checking.' });
    expect((await turns.complete).events).toEqual([
      { type: 'content_delta', content: 'Checking.' },
      { type: 'complete', finishReason: 'end_turn' },
    ]);
  });

  test('streams public summary parts, recovers their final tails, and stops on item completion', async () => {
    const child = new ScriptedCodex();
    const turns = start(child);
    await turns.ready;
    child.notify('item/started', { item: { id: 'summary', type: 'reasoning' } }, 1_000);
    child.notify('item/reasoning/summaryTextDelta', {
      itemId: 'summary',
      summaryIndex: 0,
      delta: 'Read',
    });
    child.notify('item/reasoning/summaryTextDelta', {
      itemId: 'summary',
      summaryIndex: 0,
      delta: ' the file.',
    });
    child.notify('item/reasoning/summaryTextDelta', {
      itemId: 'summary',
      summaryIndex: 1,
      delta: 'Check',
    });
    child.notify('item/reasoning/summaryTextDelta', {
      itemId: 'summary',
      summaryIndex: 1,
      delta: 'wrong turn',
      turnId: 'other',
    });
    child.notify(
      'item/completed',
      {
        item: {
          id: 'summary',
          type: 'reasoning',
          summary: ['Read the file.', 'Check the result.'],
          content: ['hidden trace'],
        },
      },
      5_620,
    );
    child.notify('item/completed', {
      item: { id: 'summary', type: 'reasoning', summary: ['duplicate'] },
    });
    child.notify('item/agentMessage/delta', { itemId: 'answer', delta: 'Done.' });
    child.finish('completed');
    expect((await turns.complete).events).toEqual([
      { type: 'thinking_delta', started: true },
      { type: 'thinking_delta', thinking: 'Read', reasoningKind: 'summary', active: true },
      { type: 'thinking_delta', thinking: ' the file.', reasoningKind: 'summary', active: true },
      { type: 'thinking_delta', thinking: '\n\nCheck', reasoningKind: 'summary', active: true },
      { type: 'thinking_delta', thinking: ' the result.', reasoningKind: 'summary' },
      { type: 'thinking_stop', timeUnknown: false, durationMs: 4_620 },
      { type: 'content_delta', content: 'Done.' },
      { type: 'complete', finishReason: 'end_turn' },
    ]);
  });

  test('shows explicit public traces and does not infer a start clock from a final summary', async () => {
    const child = new ScriptedCodex();
    const turns = start(child);
    await turns.ready;
    child.notify('item/reasoning/textDelta', { itemId: 'trace', contentIndex: 0, delta: 'Trace' });
    child.notify('item/completed', {
      item: { id: 'trace', type: 'reasoning', content: ['Trace completed.'], summary: [] },
    });
    child.notify('item/completed', {
      item: {
        id: 'final',
        type: 'reasoning',
        content: ['not a display stream'],
        summary: ['Summary only.'],
      },
    });
    child.finish('completed');
    expect((await turns.complete).events).toEqual([
      {
        type: 'thinking_delta',
        thinking: 'Trace',
        reasoningKind: 'trace',
        active: true,
        timeUnknown: true,
      },
      {
        type: 'thinking_delta',
        thinking: ' completed.',
        reasoningKind: 'trace',
        timeUnknown: true,
      },
      { type: 'thinking_stop', timeUnknown: true },
      {
        type: 'thinking_delta',
        thinking: 'Summary only.',
        reasoningKind: 'summary',
        timeUnknown: true,
      },
      { type: 'thinking_stop', timeUnknown: true },
      { type: 'complete', finishReason: 'end_turn' },
    ]);
  });
  test('an error notification reports retry progress and a terminal error wins over later output', async () => {
    const child = new ScriptedCodex();
    const turns = start(child);
    await turns.ready;
    child.notify('error', {
      willRetry: false,
      turnId: 'other',
      error: { message: 'unrelated failure' },
    });
    child.notify('error', { willRetry: true, error: { message: 'private retry detail' } });
    child.notify('error', { willRetry: false, error: { message: 'private error detail' } });
    child.finish('completed');
    expect((await turns.complete).events).toEqual([
      { type: 'waiting', waitingReason: 'Codex is retrying the current request.' },
      { type: 'error', error: 'synthetic non-success' },
    ]);
  });
  test('separates acceptance from matched delivery and emits UTF-8 streamed text once', async () => {
    const child = new ScriptedCodex();
    const turns = start(child);
    const handle = await turns.ready;
    const accepted = Promise.withResolvers<void>();
    const delivery = handle.steer({
      id: 'command-D',
      text: 'Change focus',
      onAccepted: accepted.resolve,
    });
    const request = await child.request('turn/steer');
    expect(request.params).toEqual({
      threadId: 'thread-1',
      expectedTurnId: 'turn-1',
      clientUserMessageId: 'command-D',
      input: [{ type: 'text', text: 'Change focus', text_elements: [] }],
    });
    child.reply(request, { turnId: 'turn-1' });
    await accepted.promise;
    const duplicate = handle.steer({ id: 'command-D', text: 'Change focus' });
    child.userItem('different-id', 'Change focus');
    child.userItem('command-D', 'Change focus');
    expect(await delivery).toBe('delivered');
    expect(await duplicate).toBe('delivered');
    const delta = Buffer.from(
      `${JSON.stringify({
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          itemId: 'assistant-1',
          delta: 'résumé',
        },
      })}\n`,
    );
    const split = delta.indexOf(0xc3) + 1;
    child.stdout.write(delta.subarray(0, split));
    child.stdout.write(delta.subarray(split));
    child.notify('item/completed', {
      turnId: 'other-turn',
      item: { type: 'agentMessage', id: 'foreign', text: 'another turn' },
    });
    child.notify('item/completed', {
      item: { type: 'agentMessage', id: 'assistant-1', text: 'résumé' },
    });
    child.notify('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 12 } } });
    child.finish('completed');
    expect(await turns.complete).toEqual({
      native: true,
      events: [
        { type: 'content_delta', content: 'résumé' },
        { type: 'usage_update', tokensIn: 12 },
        { type: 'complete', finishReason: 'end_turn' },
      ],
    });
    expect(child.requests.filter((item) => item.method === 'turn/steer')).toHaveLength(1);
    expect(turns.channels).toEqual([handle, null]);
    expect(await handle.steer({ id: 'later', text: 'Do not send' })).toBe('late');
  });

  test('an RPC receipt and correlated input in the same stdout chunk retain wire order', async () => {
    const child = new ScriptedCodex();
    const turn = start(child);
    const handle = await turn.ready;
    const events: string[] = [];
    const verdict = handle.steer({
      id: 'same-chunk',
      text: 'Change direction',
      onAccepted: () => events.push('accepted'),
      onDelivered: () => events.push('delivered'),
    });
    const { id } = await child.request('turn/steer');
    const turnId = 'turn-1';
    const threadId = 'thread-1';
    const item = {
      type: 'userMessage',
      id: 'native-user',
      clientId: 'same-chunk',
      content: [{ type: 'text', text: 'Change direction' }],
    };
    const frames = [
      { id, result: { turnId } },
      { method: 'item/started', params: { threadId, turnId, item } },
      { method: 'item/completed', params: { threadId, turnId, item } },
      {
        method: 'turn/completed',
        params: { threadId, turnId, turn: { id: turnId, status: 'completed' } },
      },
    ];
    child.stdout.write(frames.map((frame) => JSON.stringify(frame) + '\n').join(''));
    expect(await verdict).toBe('delivered');
    await turn.complete;
    expect(events).toEqual(['accepted', 'delivered']);
  });

  test('a completion preceding the RPC refusal keeps the exact late verdict', async () => {
    const child = new ScriptedCodex();
    const turns = start(child);
    const handle = await turns.ready;
    const result = handle.steer({ id: 'late', text: 'Send next' });
    const request = await child.request('turn/steer');
    child.finish('completed');
    expect((await turns.complete).events).toEqual([{ type: 'complete', finishReason: 'end_turn' }]);
    child.send({ id: request.id, error: { code: -32600, message: 'no active turn to steer' } });
    expect(await result).toBe('late');
  });

  test('a lost RPC reply can be recovered by the user item and a bare receipt stays uncertain', async () => {
    const first = new ScriptedCodex();
    const firstTurn = start(first);
    const firstHandle = await firstTurn.ready;
    const proved = firstHandle.steer({ id: 'proved', text: 'Confirmed feedback' });
    await first.request('turn/steer');
    first.userItem('proved', 'Confirmed feedback');
    first.finish('completed');
    expect(await proved).toBe('delivered');
    await firstTurn.complete;

    const second = new ScriptedCodex();
    const secondTurn = start(second);
    const secondHandle = await secondTurn.ready;
    const unproved = secondHandle.steer({ id: 'unproved', text: 'Unconfirmed feedback' });
    second.reply(await second.request('turn/steer'), { turnId: 'turn-1' });
    second.finish('completed');
    expect(await unproved).toBe('uncertain');
    await secondTurn.complete;
  });

  test('Stop interrupts the exact turn and a native approval cannot authorize changes', async () => {
    const child = new ScriptedCodex();
    const controller = new AbortController();
    const turns = start(child, controller.signal);
    await turns.ready;
    child.send({
      id: 'approval',
      method: 'item/fileChange/requestApproval',
      params: { path: 'untouched' },
    });
    expect(
      child.requests.find((request) => (request.id as unknown) === 'approval')?.result,
    ).toEqual({ decision: 'decline' });
    controller.abort();
    const interrupt = await child.request('turn/interrupt');
    expect(interrupt.params).toEqual({ threadId: 'thread-1', turnId: 'turn-1' });
    child.reply(interrupt, {});
    child.finish('interrupted');
    expect(await turns.complete).toEqual({ native: true, events: [] });
    expect(child.done).toBeTrue();
  });

  test.each(['clean EOF', 'malformed frame', 'failed terminal'] as const)(
    'partial output with %s never becomes a success',
    async (failure) => {
      const child = new ScriptedCodex();
      const turns = start(child);
      await turns.ready;
      child.notify('item/agentMessage/delta', { itemId: 'partial', delta: 'Partial reply' });
      if (failure === 'clean EOF') child.exit(0);
      else if (failure === 'malformed frame') child.stdout.write('{bad frame}\n');
      else child.finish('failed');
      expect(await turns.complete).toEqual({
        native: true,
        events: [
          { type: 'content_delta', content: 'Partial reply' },
          { type: 'error', error: 'synthetic non-success' },
        ],
      });
    },
  );

  test('a changed model is refused before turn/start without exec fallback', async () => {
    const child = new ScriptedCodex();
    child.replyModel = 'downgraded';
    const result = await start(child).complete;
    expect(result.native).toBe(true);
    expect(result.events).toMatchObject([{ type: 'error', errorTransient: false }]);
    expect(child.requests.some(({ method }) => method === 'turn/start')).toBe(false);
  });

  test('a reroute for the active turn stops delivery without retry or exec fallback', async () => {
    const child = new ScriptedCodex();
    const turns = start(child);
    await turns.ready;
    const route = { fromModel: 'selected', toModel: 'other' };
    child.notify('model/rerouted', { ...route, turnId: 'unrelated' });
    child.notify('item/agentMessage/delta', { itemId: 'start', delta: 'Before.' });
    child.notify('model/rerouted', route);
    child.notify('item/agentMessage/delta', { itemId: 'end', delta: 'After.' });
    child.finish('completed');
    const result = await turns.complete;
    expect(result.native).toBe(true);
    expect(result.events).toMatchObject([
      { type: 'content_delta', content: 'Before.' },
      { type: 'error', errorTransient: false, error: expect.stringContaining('different model') },
    ]);
    expect(turns.channels.at(-1)).toBeNull();
  });

  test('an older app-server never receives the persisted prompt', async () => {
    const child = new ScriptedCodex('0.173.0');
    const turns = start(child);
    expect(await turns.complete).toEqual({ native: false, events: [] });
    expect(child.requests.map((request) => request.method)).toEqual(['initialize', 'initialized']);
  });
});
