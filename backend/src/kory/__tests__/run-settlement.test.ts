import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KoryphaiosConfig, WSMessage } from '@koryphaios/shared';
import { wsBroker } from '../../pubsub';
import { initDb } from '../../db';
import type { ProviderRegistry } from '../../providers';
import type { Provider, ProviderEvent, StreamRequest } from '../../providers/types';
import { MessageStore } from '../../stores/message-store';
import { SessionStore } from '../../stores/session-store';
import { SessionRunCoordinator } from '../../runs/session-run-coordinator';
import { SessionRunStore } from '../../runs/session-run-store';
import { ToolRegistry, ReadFileTool } from '../../tools';
import { KoryManager } from '../manager';
import { registerLiveModelResolver } from '../../providers/models';
import type { ModelDef } from '../../providers/types';

// Turn lifecycle contract: turn.provider_completed marks the end of provider work,
// run.settled marks the end of the run after its follow-up work. Both are emitted
// once per run, and run.settled follows the run's terminal run.state.

beforeAll(async () => {
  await initDb();
});

const MANAGER_AGENT = 'kory-manager';
const fixtures: Array<{ manager: KoryManager; root: string }> = [];
afterEach(async () => {
  registerLiveModelResolver(() => undefined);
  for (const { manager, root } of fixtures.splice(0)) {
    await manager.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A real manager with a durable SessionRun coordinator and a scripted provider.
 * `script` produces one provider call's events; it may act on the run mid-stream.
 */
async function fixture(
  script: (ctx: {
    request: StreamRequest;
    sessionId: string;
    manager: KoryManager;
    runs: SessionRunCoordinator;
  }) => AsyncGenerator<ProviderEvent>,
) {
  const root = mkdtempSync(join(tmpdir(), 'run-settlement-'));
  const sessions = new SessionStore();
  const messages = new MessageStore();
  const session = await sessions.create('local-user', 'Run settlement', undefined, root);
  await sessions.update(session.id, {
    agentOverrides: { criticMode: 'off', agentExecutionMode: 'single' },
  });
  const provider = { name: 'openai', config: {} } as Provider;
  const runs = new SessionRunCoordinator(new SessionRunStore(), (_sessionId, message) => {
    wsBroker.publish('custom', message as WSMessage);
  });
  let manager!: KoryManager;
  const providers = {
    resolveProvider: async () => provider,
    getAvailable: () => [provider],
    getStatus: () => [],
    getConfigs: () => ({}),
    get: () => undefined,
    isQuotaError: () => false,
    executeWithRetry: async function* (_request: StreamRequest): AsyncGenerator<ProviderEvent> {
      yield* script({ request: _request, sessionId: session.id, manager, runs });
    },
  } as unknown as ProviderRegistry;
  const tools = new ToolRegistry();
  manager = new KoryManager(
    providers,
    tools,
    root,
    {} as KoryphaiosConfig,
    sessions,
    messages,
    undefined,
    undefined,
    runs,
  );
  const internal = manager as any;
  manager.resolveActiveRouting = () => ({ model: 'gpt-4o', provider: 'openai' });
  internal.resolveSessionWorkingDirectory = async () => root;
  tools.execute = mock(async () => ({
    callId: 'x',
    name: 'noop',
    output: '',
    isError: false,
    durationMs: 0,
  }));
  fixtures.push({ manager, root });
  return { manager, session, runs, root, provider, tools };
}

async function captureBroker<T>(
  run: () => Promise<T>,
): Promise<{ result: T; published: WSMessage[] }> {
  const published: WSMessage[] = [];
  const broker = wsBroker as unknown as { publish: (channel: string, message: unknown) => void };
  const original = broker.publish;
  broker.publish = (_channel, message) => {
    published.push(message as WSMessage);
  };
  try {
    return { result: await run(), published };
  } finally {
    broker.publish = original;
  }
}

async function runTurn(f: Awaited<ReturnType<typeof fixture>>) {
  const admission = await f.manager.reserveSessionTurn(f.session.id, 'user_turn');
  return f.manager.dispatchAdmittedTask(admission!, {
    userMessage: 'Answer me',
    preferredModel: 'openai:gpt-4o',
    interactionMode: 'act',
  });
}

/** The ordered lifecycle events for this session that the settlement contract is about. */
function lifecycle(published: WSMessage[], sessionId: string) {
  return published
    .filter((m) => m.sessionId === sessionId)
    .filter((m) => {
      if (
        m.type === 'turn.provider_completed' ||
        m.type === 'run.settled' ||
        m.type === 'run.state'
      )
        return true;
      return (
        m.type === 'stream.delta' ||
        (m.type === 'agent.status' && (m.payload as { agentId?: string }).agentId === MANAGER_AGENT)
      );
    });
}

function indexOfType(
  events: WSMessage[],
  type: string,
  predicate: (m: WSMessage) => boolean = () => true,
) {
  return events.findIndex((m) => m.type === type && predicate(m));
}

function terminalRunState(events: WSMessage[]) {
  return events.find(
    (m) =>
      m.type === 'run.state' &&
      (m.payload as { snapshot: { status: string } }).snapshot.status === 'terminal',
  );
}

const answer: ProviderEvent[] = [{ type: 'content_delta', content: 'The answer.' }];

describe('turn provider completion and run settlement', () => {
  test('success: provider completion precedes follow-up work, and settlement follows the terminal run', async () => {
    const f = await fixture(async function* () {
      yield* answer;
    });
    const { published } = await captureBroker(() => runTurn(f));
    const events = lifecycle(published, f.session.id);

    const providerDone = events.filter((m) => m.type === 'turn.provider_completed');
    const settled = events.filter((m) => m.type === 'run.settled');
    expect(providerDone).toHaveLength(1);
    expect(settled).toHaveLength(1);

    const terminal = terminalRunState(events);
    const runId = (terminal!.payload as { snapshot: { runId: string } }).snapshot.runId;
    expect((providerDone[0].payload as { runId: string }).runId).toBe(runId);
    expect(settled[0].payload).toMatchObject({ runId, outcome: 'completed' });

    const doneStatus = indexOfType(
      events,
      'agent.status',
      (m) => (m.payload as { status: string }).status === 'done',
    );
    const lastDelta = events.map((m) => m.type).lastIndexOf('stream.delta');
    const providerIdx = events.indexOf(providerDone[0]);
    const terminalIdx = events.indexOf(terminal!);
    const settledIdx = events.indexOf(settled[0]);
    expect(lastDelta).toBeLessThan(providerIdx);
    expect(providerIdx).toBeLessThan(doneStatus);
    expect(doneStatus).toBeLessThan(terminalIdx);
    expect(terminalIdx).toBeLessThan(settledIdx);
  });

  test('provider error: provider completion is emitted once, and the run settles once as failed', async () => {
    const f = await fixture(async function* () {
      yield { type: 'error', error: 'provider exploded' } as ProviderEvent;
    });
    const { published } = await captureBroker(() => runTurn(f).catch(() => undefined));
    const events = lifecycle(published, f.session.id);

    const providerDone = events.filter((m) => m.type === 'turn.provider_completed');
    const settled = events.filter((m) => m.type === 'run.settled');
    expect(providerDone).toHaveLength(1);
    expect(settled).toHaveLength(1);
    expect(settled[0].payload).toMatchObject({ outcome: 'failed' });

    const terminalIdx = events.indexOf(terminalRunState(events)!);
    expect(events.indexOf(providerDone[0])).toBeLessThan(terminalIdx);
    expect(terminalIdx).toBeLessThan(events.indexOf(settled[0]));
  });

  test('user stop: provider completion and settlement are each emitted once, in order, as cancelled', async () => {
    let stopping: Promise<void> | undefined;
    const f = await fixture(async function* ({ manager, sessionId }) {
      // The stop is requested mid-stream. The owner settles it after its own follow-up work.
      stopping = manager.cancelSessionWorkers(sessionId);
      yield { type: 'content_delta', content: 'Partial' } as ProviderEvent;
    });
    const { published } = await captureBroker(async () => {
      await runTurn(f).catch(() => undefined);
      await stopping;
    });
    const events = lifecycle(published, f.session.id);

    const providerDone = events.filter((m) => m.type === 'turn.provider_completed');
    const settled = events.filter((m) => m.type === 'run.settled');
    expect(providerDone).toHaveLength(1);
    expect(settled).toHaveLength(1);
    expect(settled[0].payload).toMatchObject({ outcome: 'cancelled' });

    const terminalIdx = events.indexOf(terminalRunState(events)!);
    expect(events.indexOf(providerDone[0])).toBeLessThan(terminalIdx);
    expect(terminalIdx).toBeLessThan(events.indexOf(settled[0]));
  });

  test('superseded run: an outside owner terminalizes the run mid-turn, and settlement is emitted exactly once without false errors', async () => {
    const f = await fixture(async function* ({ sessionId, runs }) {
      // Another owner terminalizes the run while this turn is still streaming.
      await runs.cancelCurrent(sessionId, 'superseded_by_new_turn');
      yield* answer;
    });
    const { published } = await captureBroker(() => runTurn(f).catch(() => undefined));
    const events = lifecycle(published, f.session.id);

    const settled = events.filter((m) => m.type === 'run.settled');
    expect(events.filter((m) => m.type === 'turn.provider_completed')).toHaveLength(1);
    expect(settled).toHaveLength(1);
    expect(settled[0].payload).toMatchObject({ outcome: 'cancelled' });
    expect(events.indexOf(terminalRunState(events)!)).toBeLessThan(events.indexOf(settled[0]));
    expect(
      published.filter((m) => m.sessionId === f.session.id && m.type === 'system.error'),
    ).toHaveLength(0);
  });

  test('zombie checkpoint exit after replacement run starts does not clobber the replacement run', async () => {
    let releaseZombieCheckpoint!: () => void;
    const zombieCheckpointEntered = new Promise<void>((resolve) => {
      releaseZombieCheckpoint = resolve;
    });
    let unblockZombieCheckpoint!: () => void;
    const zombieCheckpointGate = new Promise<void>((resolve) => {
      unblockZombieCheckpoint = resolve;
    });
    let callCount = 0;
    let releaseSecondProvider!: () => void;
    const secondProviderStarted = new Promise<void>((resolve) => {
      releaseSecondProvider = resolve;
    });
    let unblockSecondProvider!: () => void;
    const secondProviderGate = new Promise<void>((resolve) => {
      unblockSecondProvider = resolve;
    });

    const f = await fixture(async function* () {
      callCount++;
      if (callCount === 1) {
        yield* answer;
        return;
      }
      releaseSecondProvider();
      await secondProviderGate;
      yield { type: 'content_delta', content: 'Replacement answer' } as ProviderEvent;
      yield { type: 'finish' } as ProviderEvent;
    });

    const internal = f.manager as unknown as {
      createRewindCheckpoint: (...args: unknown[]) => Promise<void>;
    };
    const originalCheckpoint = internal.createRewindCheckpoint.bind(f.manager);
    let checkpointCalls = 0;
    internal.createRewindCheckpoint = async (...args: unknown[]) => {
      checkpointCalls++;
      if (checkpointCalls === 1) {
        releaseZombieCheckpoint();
        await zombieCheckpointGate;
        return;
      }
      return originalCheckpoint(...args);
    };

    const { published } = await captureBroker(async () => {
      const firstTurn = runTurn(f).catch(() => undefined);
      await zombieCheckpointEntered;

      // Force-release the stuck first run (simulating user Stop while checkpoint was hung)
      await f.manager.cancelSessionWorkers(f.session.id);

      // Start a replacement run while the zombie checkpoint is still pending
      const secondTurn = runTurn(f);
      await secondProviderStarted;

      // Now the zombie checkpoint finally finishes and exits its finally blocks
      unblockZombieCheckpoint();
      await firstTurn;

      // Let the replacement run finish — it must still own the session and succeed cleanly
      unblockSecondProvider();
      const secondResult = await secondTurn;
      expect(secondResult.status).toBe('completed');
    });

    const errors = published.filter(
      (m) => m.sessionId === f.session.id && m.type === 'system.error',
    );
    expect(errors).toHaveLength(0);
  });

  test('turn-end checkpoint receives an AbortSignal that aborts immediately on user stop', async () => {
    let observedSignal: AbortSignal | undefined;
    let checkpointStarted!: () => void;
    const checkpointReached = new Promise<void>((resolve) => {
      checkpointStarted = resolve;
    });
    const f = await fixture(async function* () {
      yield* answer;
    });
    const internal = f.manager as unknown as {
      createRewindCheckpoint: (...args: unknown[]) => Promise<void>;
    };
    internal.createRewindCheckpoint = async (...args: unknown[]) => {
      observedSignal = args[8] as AbortSignal | undefined;
      checkpointStarted();
      await new Promise<void>((resolve) => {
        if (observedSignal?.aborted) {
          resolve();
          return;
        }
        observedSignal?.addEventListener('abort', () => resolve(), { once: true });
      });
    };

    const turnPromise = runTurn(f).catch(() => undefined);
    await checkpointReached;
    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);

    await f.manager.cancelSessionWorkers(f.session.id);
    await turnPromise;
    expect(observedSignal?.aborted).toBe(true);
  });

  test('a worker finishing inside a tool batch notifies the next request without interrupting either tool', async () => {
    const requests: StreamRequest[] = [];
    const calls: string[] = [];
    let childId = '';
    let joined = '';
    const f = await fixture(async function* ({ request, manager, sessionId }) {
      requests.push(request);
      if (requests.length === 1) {
        for (const id of ['first', 'second']) {
          yield { type: 'tool_use_start', toolCallId: id, toolName: 'read_file' };
          yield {
            type: 'tool_use_delta',
            toolCallId: id,
            toolInput: JSON.stringify({ path: id + '.txt' }),
          };
          yield { type: 'tool_use_stop', toolCallId: id };
        }
        return;
      }
      if (childId && requests.length === 2) {
        joined = await manager.bridgeAgentTools(sessionId).waitForAgents!({ agentIds: [childId] });
      }
      yield* answer;
    });
    const internal = f.manager as unknown as {
      runWorkerPipeline: () => Promise<string>;
      runtimes: { get(sessionId: string): { pendingSteerInputs: Map<string, unknown> } };
    };
    internal.runWorkerPipeline = async () => 'Worker side result';
    const runtime = internal.runtimes.get(f.session.id);
    f.tools.register(new ReadFileTool());
    f.tools.execute = mock(async (_ctx, call) => {
      calls.push(call.id);
      if (call.id === 'first') {
        const handle = await f.manager.bridgeAgentTools(f.session.id).delegateToWorker!(
          'Check dependencies',
        );
        childId = handle.match(/child-[\w-]+/)?.[0] ?? '';
        for (let i = 0; i < 50 && !runtime.pendingSteerInputs.size; i++) await Bun.sleep(2);
        expect(runtime.pendingSteerInputs.size).toBe(1);
      }
      return {
        callId: call.id,
        name: call.name,
        output: 'File read',
        isError: false,
        durationMs: 1,
      };
    });
    const { result, published } = await captureBroker(() => runTurn(f));
    expect(calls).toEqual(['first', 'second']);
    expect(result.status).toBe('completed');
    expect(childId).toMatch(/^child-/);
    expect(requests).toHaveLength(2);
    expect(requests[1].systemPrompt).toContain('Background results are ready from ' + childId);
    expect(requests[1].systemPrompt).not.toContain('Worker side result');
    expect(joined).toContain('Worker side result');
    expect(runtime.pendingSteerInputs.size).toBe(0);
    expect(published.filter((m) => m.type === 'run.settled').map((m) => m.payload)).toEqual([
      expect.objectContaining({ outcome: 'completed' }),
    ]);
  });

  for (const recovered of [true, false]) {
    test(
      'invalid tool input gives the same manager one chance to repair it, recovered=' + recovered,
      async () => {
        const requests: StreamRequest[] = [];
        const f = await fixture(async function* ({ request }) {
          requests.push(request);
          if (requests.length > 2 || (recovered && requests.length === 2)) {
            yield* answer;
            return;
          }
          yield { type: 'tool_use_start', toolCallId: 'broken-id', toolName: 'write_file' };
          yield { type: 'tool_use_delta', toolInput: '{not JSON' };
          yield { type: 'tool_use_stop', toolCallId: 'broken-id' };
        });
        const { published } = await captureBroker(() => runTurn(f).catch(() => undefined));
        expect(requests).toHaveLength(2);
        expect(requests[1].messages).toContainEqual(
          expect.objectContaining({
            role: 'assistant',
            tool_calls: [{ id: 'broken-id', name: 'write_file', input: {} }],
          }),
        );
        expect(requests[1].messages).toContainEqual(
          expect.objectContaining({
            role: 'tool',
            tool_call_id: 'broken-id',
            content: expect.stringContaining('complete JSON object'),
          }),
        );
        expect(f.tools.execute).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ name: 'write_file' }),
        );
        expect(published.filter((m) => m.type === 'run.settled').map((m) => m.payload)).toEqual([
          expect.objectContaining({ outcome: recovered ? 'completed' : 'failed' }),
        ]);
      },
    );
  }

  test('a provider refresh cannot reassign the active account during continuation', async () => {
    const accounts: Array<string | undefined> = [];
    const f = await fixture(async function* ({ request }) {
      accounts.push(request.accountId);
      if (accounts.length === 1) {
        f.provider.config.activeAccountId = 'replacement';
        yield { type: 'content_delta', content: 'Working' };
        yield { type: 'complete', finishReason: 'max_tokens' };
        return;
      }
      yield* answer;
    });
    f.provider.config.activeAccountId = 'original';
    const result = await runTurn(f);
    expect(result.status).toBe('completed');
    expect(accounts).toEqual(['original', 'original']);
  });

  test('a configured hop before output owns the continuation after a length limit', async () => {
    const requests: StreamRequest[] = [];
    const f = await fixture(async function* ({ request }) {
      requests.push(request);
      if (requests.length === 1) {
        yield { type: 'error', error: 'HTTP 429 rate limit' };
        return;
      }
      if (requests.length === 2) {
        yield { type: 'content_delta', content: 'Working' };
        yield { type: 'complete', finishReason: 'max_tokens' };
        return;
      }
      yield* answer;
    });
    const backup = { name: 'anthropic', config: { activeAccountId: 'backup' } } as Provider;
    const host = f.manager as unknown as { tryManagerFallbackHop: () => unknown };
    host.tryManagerFallbackHop = () => ({
      kind: 'hop',
      model: 'claude-test',
      provider: backup,
      reasoningLevel: 'high',
    });
    const admission = await f.manager.reserveSessionTurn(f.session.id, 'user_turn');
    const result = await f.manager.dispatchAdmittedTask(admission!, {
      userMessage: 'Answer me',
      preferredModel: 'auto',
    });
    expect(result.status).toBe('completed');
    expect(
      requests.map(({ requiredProvider, model, accountId }) => [
        requiredProvider,
        model,
        accountId,
      ]),
    ).toEqual([
      ['openai', 'gpt-4o', undefined],
      ['anthropic', 'claude-test', 'backup'],
      ['anthropic', 'claude-test', 'backup'],
    ]);
  });

  for (const partial of [false, true]) {
    test(`an explicit no-retry error cannot hop manager routes (partial output: ${partial})`, async () => {
      let requests = 0;
      const f = await fixture(async function* () {
        if (++requests > 1) {
          yield* answer;
          return;
        }
        if (partial) yield { type: 'content_delta', content: 'Writing the change.' };
        yield { type: 'error', error: 'Upstream timeout after write', errorTransient: false };
      });
      const hop = mock(() => undefined);
      (f.manager as unknown as { tryManagerFallbackHop: () => unknown }).tryManagerFallbackHop =
        hop;
      const { published } = await captureBroker(() => runTurn(f).catch(() => undefined));
      expect(
        lifecycle(published, f.session.id)
          .filter((e) => e.type === 'run.settled')
          .map((e) => e.payload),
      ).toMatchObject([{ outcome: 'failed' }]);
      expect(requests).toBe(1);
      expect(hop).not.toHaveBeenCalled();
    });
  }

  test('a worker retains the provider veto through the thread and pipeline boundary', async () => {
    const error = 'Upstream timeout after write';
    const f = await fixture(async function* () {
      yield { type: 'error', error, errorTransient: false };
    });
    const hop = mock(() => undefined);
    (f.manager as unknown as { resolveAgentFallback: () => unknown }).resolveAgentFallback = hop;
    const outcome = await f.manager.executeWithProvider(
      f.session.id,
      f.provider,
      'gpt-4o',
      'Write one change',
      'backend',
      undefined,
      true,
      [f.root],
      false,
    );
    expect(outcome).toMatchObject({ success: false, error, replayBlocked: true });
    expect(hop).not.toHaveBeenCalled();
  });

  test('a context limit after a native edit cannot restart the request with a smaller prompt', async () => {
    let calls = 0;
    const f = await fixture(async function* () {
      if (++calls > 1) {
        yield* answer;
        return;
      }
      yield { type: 'file_edit', filePath: 'test.txt', fileContent: 'saved' };
      yield { type: 'error', error: 'HTTP 413 context_length_exceeded', errorTransient: false };
    });
    const { published } = await captureBroker(() => runTurn(f).catch(() => undefined));
    expect(calls).toBe(1);
    expect(
      lifecycle(published, f.session.id)
        .filter((e) => e.type === 'run.settled')
        .map((e) => e.payload),
    ).toMatchObject([{ outcome: 'failed' }]);
  });

  test('context rejection keeps the account and Fusion pair on the smaller prompt', async () => {
    const requests: StreamRequest[] = [];
    const f = await fixture(async function* ({ request }) {
      requests.push(request);
      if (requests.length === 1) {
        yield { type: 'error', error: 'HTTP 413 context_length_exceeded' };
        return;
      }
      yield* answer;
    });
    const fusion = {
      lead: 'one',
      leadEffort: 'high',
      leadFast: false,
      sidekick: 'two',
      sidekickEffort: null,
    };
    const admission = await f.manager.reserveSessionTurn(f.session.id, 'user_turn');
    const result = await f.manager.dispatchAdmittedTask(admission!, {
      userMessage: 'Answer me',
      preferredModel: 'openai:gpt-4o',
      accountId: 'chosen',
      fusion,
      reasoningLevel: 'high',
    });
    expect(result.status).toBe('completed');
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request).toMatchObject({
        model: 'gpt-4o',
        requiredProvider: 'openai',
        accountId: 'chosen',
        fusion,
        reasoningLevel: 'high',
      });
    }
  });

  test('small verified context window auto-shrinks compiled prompt instead of failing before work starts', async () => {
    const f = await fixture(async function* () {
      yield* answer;
    });
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const koryDir = join(f.root, '.koryphaios');
    mkdirSync(koryDir, { recursive: true });
    writeFileSync(join(koryDir, 'preferences.md'), 'Standing preference rule. '.repeat(4_000));
    const internal = f.manager as unknown as {
      runtimes: {
        get(sessionId: string): {
          contextWindowOverride?: number;
          contextShrinkHints: Map<string, number>;
        };
      };
      createRewindCheckpoint: (...args: unknown[]) => Promise<void>;
    };
    internal.createRewindCheckpoint = async () => {};
    // Pin a 20k verified window (matching unorouter:claude-haiku-5-5:free) with large
    // standing preferences so shrink=0 throws PromptContextWindowExceededError and auto-shrinks.
    // The trusted window comes only from the live resolver: report gpt-4o as a
    // verified 20k-window model so the session override (also 20k) is honored.
    registerLiveModelResolver((modelId) =>
      modelId === 'gpt-4o'
        ? ({ id: 'gpt-4o', contextWindow: 20_000, contextVerified: true } as ModelDef)
        : undefined,
    );
    const { result, published } = await captureBroker(async () => {
      const admission = await f.manager.reserveSessionTurn(f.session.id, 'user_turn');
      return f.manager.dispatchAdmittedTask(admission!, {
        userMessage: 'Answer me',
        preferredModel: 'openai:gpt-4o',
        interactionMode: 'act',
        contextWindow: 20_000,
      });
    });
    expect(result.status).toBe('completed');
    const learnedShrink = internal.runtimes
      .get(f.session.id)
      .contextShrinkHints.get(JSON.stringify(['openai', 'gpt-4o']));
    expect(learnedShrink).toBeGreaterThanOrEqual(2);
    const errors = published.filter(
      (m) => m.sessionId === f.session.id && m.type === 'system.error',
    );
    expect(errors).toHaveLength(0);
  });
});
