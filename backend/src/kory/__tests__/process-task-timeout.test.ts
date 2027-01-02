import { afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KoryphaiosConfig, WSMessage } from '@koryphaios/shared';
import { wsBroker } from '../../pubsub';
import { initDb } from '../../db';
import { AGENT } from '../../constants';
import type { ProviderRegistry } from '../../providers';
import type { Provider, ProviderEvent, StreamRequest } from '../../providers/types';
import { MessageStore } from '../../stores/message-store';
import { SessionStore } from '../../stores/session-store';
import { SessionRunCoordinator } from '../../runs/session-run-coordinator';
import { SessionRunStore } from '../../runs/session-run-store';
import { ToolRegistry } from '../../tools';
import { KoryManager } from '../manager';
import * as prompts from '../prompts';
import { alwaysPinnedSkills } from '../services/manager-turn-outcomes';

// AGENT.PROCESS_TASK_TIMEOUT_MS is a wall-clock cap on a whole turn. Reaching it
// must be reported as a time limit, never as the user pressing Stop.

beforeAll(async () => {
  await initDb();
});

const fixtures: Array<{ manager: KoryManager; root: string; restorePrompt?: () => void }> = [];
let originalTimeout = 0;

beforeEach(() => {
  originalTimeout = AGENT.PROCESS_TASK_TIMEOUT_MS;
  AGENT.PROCESS_TASK_TIMEOUT_MS = 400;
});

afterEach(async () => {
  AGENT.PROCESS_TASK_TIMEOUT_MS = originalTimeout;
  for (const { manager, root, restorePrompt } of fixtures.splice(0)) {
    restorePrompt?.();
    await manager.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

async function fixture(
  script: (request: StreamRequest) => AsyncGenerator<ProviderEvent>,
  blockPromptMs = 0,
) {
  const root = mkdtempSync(join(tmpdir(), 'process-task-timeout-'));
  const sessions = new SessionStore();
  const messages = new MessageStore();
  const session = await sessions.create('local-user', 'Timeout', undefined, root);
  await sessions.update(session.id, {
    agentOverrides: { criticMode: 'off', agentExecutionMode: 'single' },
  });
  const provider = { name: 'openai', config: {} } as Provider;
  const runs = new SessionRunCoordinator(new SessionRunStore(), (_sessionId, message) => {
    wsBroker.publish('custom', message as WSMessage);
  });
  const providers = {
    resolveProvider: async () => provider,
    getAvailable: () => [provider],
    getStatus: () => [],
    getConfigs: () => ({}),
    get: () => undefined,
    isQuotaError: () => false,
    executeWithRetry: async function* (request: StreamRequest): AsyncGenerator<ProviderEvent> {
      yield* script(request);
    },
  } as unknown as ProviderRegistry;
  const tools = new ToolRegistry();
  const manager = new KoryManager(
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
  manager.resolveActiveRouting = () => ({ model: 'gpt-4o', provider: 'openai' });
  (manager as any).resolveSessionWorkingDirectory = async () => root;
  tools.execute = mock(async () => ({
    callId: 'x',
    name: 'noop',
    output: '',
    isError: false,
    durationMs: 0,
  }));
  const cleanup: (typeof fixtures)[number] = { manager, root };
  fixtures.push(cleanup);
  // The real prompt compiler's cold qualification/library setup is independent
  // of this streaming-deadline test. Compile the actual admitted synthetic
  // prompt once outside the cap; only this exact fixture reuses the result.
  // Production prompt/skill behavior and its own tests are unchanged.
  const compile = prompts.compilePrompt;
  const prepared = compile({
    role: 'manager',
    provider: 'openai',
    model: 'gpt-4o',
    workingDirectory: root,
    taskContract: prompts.createTaskContract('Answer me'),
    interactionMode: 'act',
    enforceSkillPreviewAdmission: true,
    skillSelection: { pins: alwaysPinnedSkills('act') },
  });
  const timing = { directStartedAt: undefined as number | undefined, promptBuilds: 0 };
  const promptSpy = spyOn(prompts, 'compilePrompt').mockImplementation((input) => {
    if (
      input.workingDirectory !== root ||
      input.role !== 'manager' ||
      input.provider !== 'openai' ||
      input.model !== 'gpt-4o' ||
      input.taskContract.goal !== 'Answer me'
    )
      return compile(input);
    timing.promptBuilds++;
    if (blockPromptMs > 0) {
      const until = performance.now() + blockPromptMs;
      while (performance.now() < until) {
        // Deliberately emulate bounded synchronous preparation that delays JS timers.
      }
    }
    return prepared;
  });
  cleanup.restorePrompt = () => promptSpy.mockRestore();
  // Observe the actual cap entry without replacing the real provider/lifecycle
  // path. The configured timer is armed immediately before this host call.
  const host = manager as unknown as {
    handleDirectly(...args: unknown[]): Promise<void>;
  };
  const direct = host.handleDirectly.bind(manager);
  host.handleDirectly = (...args) => {
    timing.directStartedAt = performance.now();
    return direct(...args);
  };
  return { manager, session, runs, messages, timing };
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

function runTurn(f: Awaited<ReturnType<typeof fixture>>) {
  return f.manager.reserveSessionTurn(f.session.id, 'user_turn').then((admission) =>
    f.manager.dispatchAdmittedTask(admission!, {
      userMessage: 'Answer me',
      preferredModel: 'openai:gpt-4o',
      interactionMode: 'act',
    }),
  );
}

function sessionEvents(published: WSMessage[], sessionId: string) {
  return published.filter((m) => m.sessionId === sessionId);
}

function terminalRunState(events: WSMessage[]) {
  return events.find(
    (m) =>
      m.type === 'run.state' &&
      (m.payload as { snapshot: { status: string } }).snapshot.status === 'terminal',
  );
}

describe('PROCESS_TASK_TIMEOUT_MS wall-clock kill', () => {
  // The turn is actively streaming, so only the whole-turn limit can end it, and
  // it must say so instead of claiming the user pressed Stop.
  test('a turn that reaches the wall-clock limit is stopped and reported as a time limit', async () => {
    let providerSawAbortAt: number | undefined;
    let abortReason: unknown;
    let providerStartedAt: number | undefined;
    const f = await fixture(async function* (request) {
      const signal = request.signal;
      if (!signal || signal.aborted) throw new Error('Expected an active provider request signal');
      providerStartedAt = performance.now();
      const observedAbort = () => {
        providerSawAbortAt = performance.now();
        abortReason = signal.reason;
      };
      signal.addEventListener('abort', observedAbort, { once: true });
      // Stream steadily; only stop on the actual signal or fail the timing
      // assertion after the unchanged 5 s independent safety ceiling.
      const deadline = performance.now() + 5_000;
      try {
        while (!signal.aborted && performance.now() < deadline) {
          yield { type: 'content_delta', content: '.' } as ProviderEvent;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
        yield { type: 'complete' } as ProviderEvent;
      } finally {
        signal.removeEventListener('abort', observedAbort);
      }
    });
    const { published } = await captureBroker(() => runTurn(f).catch(() => undefined));
    const events = sessionEvents(published, f.session.id);
    // (a) Observe the real abort event while actively streaming, including all
    // timed direct preparation but excluding fixture construction/preflight
    // before the configured cap is armed.
    expect(f.timing.promptBuilds).toBeGreaterThan(0);
    expect(f.timing.directStartedAt).toBeDefined();
    expect(providerStartedAt).toBeDefined();
    expect(providerSawAbortAt).toBeDefined();
    expect(abortReason).toMatchObject({ name: 'TimeoutError' });
    expect(providerSawAbortAt!).toBeGreaterThan(providerStartedAt!);
    const abortElapsed = providerSawAbortAt! - f.timing.directStartedAt!;
    expect(abortElapsed).toBeGreaterThanOrEqual(300);
    expect(abortElapsed).toBeLessThan(3_000);

    // (b) The run records the time limit as its terminal reason.
    const terminal = terminalRunState(events);
    expect(terminal).toBeDefined();
    expect(
      (terminal!.payload as { snapshot: { terminalReason: string | null } }).snapshot
        .terminalReason,
    ).toBe('turn_time_limit');

    const settled = events.filter((m) => m.type === 'run.settled');
    expect(settled).toHaveLength(1);
    expect(settled[0].payload).toMatchObject({ outcome: 'cancelled' });

    const persisted = await f.messages.getContextMessages(f.session.id);
    const markers = persisted.filter((m) => m.role === 'system').map((m) => m.content);
    expect(markers).toContain('Stopped: this turn reached its time limit.');
    expect(markers).not.toContain('Stopped by user.');
  });

  test('control: a turn that finishes under the limit completes normally', async () => {
    let providerCompleted = false;
    const f = await fixture(async function* () {
      yield { type: 'content_delta', content: 'Done.' } as ProviderEvent;
      providerCompleted = true;
      yield { type: 'complete' } as ProviderEvent;
    });
    const { published } = await captureBroker(() => runTurn(f).catch(() => undefined));
    const events = sessionEvents(published, f.session.id);

    const terminal = terminalRunState(events);
    expect(terminal).toBeDefined();
    expect(
      (terminal!.payload as { snapshot: { terminalReason: string | null } }).snapshot
        .terminalReason,
    ).toBe('provider_turn_completed');

    const settled = events.filter((m) => m.type === 'run.settled');
    expect(settled).toHaveLength(1);
    expect(settled[0].payload).toMatchObject({ outcome: 'completed' });

    expect(f.timing.promptBuilds).toBeGreaterThan(0);
    expect(providerCompleted).toBe(true);
    const stopNotices = events.filter(
      (m) =>
        m.type === 'system.info' &&
        String((m.payload as { message?: string })?.message ?? '').includes('Stopped by user'),
    );
    expect(stopNotices).toHaveLength(0);
  });

  test('synchronous prompt preparation past the cap cannot start a provider request', async () => {
    let providerCalls = 0;
    const f = await fixture(async function* () {
      providerCalls++;
      yield { type: 'complete' } as ProviderEvent;
    }, 450);
    const { published } = await captureBroker(() => runTurn(f).catch(() => undefined));
    const events = sessionEvents(published, f.session.id);
    expect(f.timing.promptBuilds).toBeGreaterThan(0);
    expect(providerCalls).toBe(0);
    const terminal = terminalRunState(events);
    expect(terminal).toBeDefined();
    expect(
      (terminal!.payload as { snapshot: { terminalReason: string | null } }).snapshot
        .terminalReason,
    ).toBe('turn_time_limit');
    const settled = events.filter((m) => m.type === 'run.settled');
    expect(settled).toHaveLength(1);
    expect(settled[0].payload).toMatchObject({ outcome: 'cancelled' });
    const persisted = await f.messages.getContextMessages(f.session.id);
    const markers = persisted.filter((m) => m.role === 'system').map((m) => m.content);
    expect(markers).toContain('Stopped: this turn reached its time limit.');
    expect(markers).not.toContain('Stopped by user.');
  });
});
