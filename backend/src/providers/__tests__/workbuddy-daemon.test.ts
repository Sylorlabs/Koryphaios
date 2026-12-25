import { afterEach, describe, expect, it } from 'bun:test';
import {
  __workBuddyDaemonTesting,
  resetWorkBuddyDaemonsForTesting,
  runWorkBuddyDaemonTurn,
} from '../workbuddy-daemon';
import {
  modelsFromWorkBuddyProductJson,
  type WorkBuddyDesktopRuntimePaths,
} from '../workbuddy-desktop-runtime';
import { isWorkBuddyCatalogAlias } from '../workbuddy-desktop';
import type { ProviderEvent } from '../types';

const TEST_RUNTIME: WorkBuddyDesktopRuntimePaths = {
  electronBin: '/fake/Electron',
  cliBin: '/fake/app.asar.unpacked/cli/bin/codebuddy',
  cliDir: '/fake/app.asar.unpacked/cli',
  configDir: '/fake/config',
  version: '5.11.7',
};

type FakeDaemonListener = (event: { event?: string; payload?: Record<string, unknown> }) => void;

function installFakeDaemon(
  handlers: {
    wb: (method: string, ...args: unknown[]) => Promise<unknown>;
  },
  opts: { isAlive?: () => boolean } = {},
): { emit: FakeDaemonListener } {
  const listeners = new Set<FakeDaemonListener>();
  __workBuddyDaemonTesting.setDaemonClientForTesting(TEST_RUNTIME, {
    wb: handlers.wb as any,
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    isAlive: opts.isAlive ?? (() => true),
    kill: () => {},
  });
  return {
    emit(event) {
      for (const listener of listeners) listener(event);
    },
  };
}

afterEach(() => {
  resetWorkBuddyDaemonsForTesting();
});

describe('workbuddy-daemon fixes', () => {
  it('poll fallback still runs and completes when no realtime events arrive', async () => {
    let entryCalls = 0;
    installFakeDaemon({
      wb: async (method) => {
        if (method === 'wb:conversations:create') return { id: 'conv-poll' };
        if (method === 'wb:conversations:sendPrompt') return {};
        if (method === 'wb:conversations:get') return { info: { state: 'idle' } };
        if (method === 'wb:conversations:requestEntries') {
          entryCalls += 1;
          // Baseline call returns no requests.
          if (entryCalls === 1) return { requests: [] };
          return {
            requests: [
              {
                id: 'req-1',
                requestSeq: 1,
                state: 'completed',
                assistantMessage: { content: [{ type: 'text', text: 'polled answer' }] },
                usage: { inputTokens: 10, outputTokens: 5 },
              },
            ],
          };
        }
        return {};
      },
    });

    const events: ProviderEvent[] = [];
    const gen = runWorkBuddyDaemonTurn(TEST_RUNTIME, {
      cwd: '/tmp',
      prompt: 'hi',
      timeoutMs: 3_000,
    });
    for (;;) {
      const step = await gen.next();
      if (step.done) break;
      events.push(step.value);
    }

    expect(entryCalls).toBeGreaterThanOrEqual(2);
    expect(events.filter((e) => e.type === 'content_delta').map((e) => e.content).join('')).toBe(
      'polled answer',
    );
    expect(events.some((e) => e.type === 'complete')).toBe(true);
  });

  it('poll advancing ahead of realtime does not drop later realtime deltas', async () => {
    let entryCalls = 0;
    let fake!: { emit: FakeDaemonListener };
    fake = installFakeDaemon({
      wb: async (method) => {
        if (method === 'wb:conversations:create') return { id: 'conv-dedup' };
        if (method === 'wb:conversations:sendPrompt') return {};
        if (method === 'wb:conversations:get') return { info: { state: 'running' } };
        if (method === 'wb:conversations:requestEntries') {
          entryCalls += 1;
          if (entryCalls === 1) return { requests: [] };
          if (entryCalls === 2) {
            // Schedule subsequent realtime delta + completion shortly after poll advances emittedText.
            setTimeout(() => {
              fake.emit({
                event: 'wb:conversation:update',
                payload: {
                  conversationId: 'conv-dedup',
                  chunk: {
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: ' world!' },
                    },
                  },
                },
              });
              fake.emit({
                event: 'wb:conversation:stateChange',
                payload: {
                  conversationId: 'conv-dedup',
                  to: 'idle',
                  finalState: 'completed',
                },
              });
            }, 30);
            return {
              requests: [
                {
                  id: 'req-dedup',
                  requestSeq: 1,
                  state: 'running',
                  assistantMessage: { content: [{ type: 'text', text: 'Hello' }] },
                },
              ],
            };
          }
          return {
            requests: [
              {
                id: 'req-dedup',
                requestSeq: 1,
                state: 'completed',
                assistantMessage: { content: [{ type: 'text', text: 'Hello world!' }] },
              },
            ],
          };
        }
        return {};
      },
    });

    const events: ProviderEvent[] = [];
    for await (const event of runWorkBuddyDaemonTurn(TEST_RUNTIME, {
      cwd: '/tmp',
      prompt: 'hi',
      timeoutMs: 3_000,
    })) {
      events.push(event);
    }

    const combined = events
      .filter((e) => e.type === 'content_delta')
      .map((e) => e.content)
      .join('');
    expect(combined).toBe('Hello world!');
  });

  for (const finalState of ['cancelled', 'aborted', 'refusal'] as const) {
    it(`does not treat finalState="${finalState}" as success`, async () => {
      let fake!: { emit: FakeDaemonListener };
      fake = installFakeDaemon({
        wb: async (method) => {
          if (method === 'wb:conversations:create') return { id: `conv-${finalState}` };
          if (method === 'wb:conversations:sendPrompt') {
            setTimeout(() => {
              fake.emit({
                event: 'wb:conversation:stateChange',
                payload: {
                  conversationId: `conv-${finalState}`,
                  to: 'idle',
                  finalState,
                },
              });
            }, 10);
            return {};
          }
          if (method === 'wb:conversations:requestEntries') return { requests: [] };
          if (method === 'wb:conversations:get') return { info: { state: 'running' } };
          return {};
        },
      });

      const run = async () => {
        for await (const _event of runWorkBuddyDaemonTurn(TEST_RUNTIME, {
          cwd: '/tmp',
          prompt: 'hi',
          timeoutMs: 3_000,
        })) {
          // drain
        }
      };

      await expect(run()).rejects.toThrow(new RegExp(finalState, 'i'));
    });
  }

  it('dead daemon mid-turn: fails fast and visibly instead of polling to the deadline', async () => {
    // Alive at turn start (so the pooled fake is reused), dead by the time
    // the event loop polls: the turn must error, not spin to the deadline.
    let alive = true;
    installFakeDaemon(
      {
        wb: async (method) => {
          if (method === 'wb:conversations:create') return { id: 'conv-dead' };
          if (method === 'wb:conversations:sendPrompt') {
            alive = false;
            return {};
          }
          return { requests: [], info: { state: 'running' } };
        },
      },
      { isAlive: () => alive },
    );
    const started = Date.now();
    await expect(
      (async () => {
        for await (const _event of runWorkBuddyDaemonTurn(TEST_RUNTIME, {
          cwd: '/tmp',
          prompt: 'hi',
          timeoutMs: 60_000,
          conversationId: 'conv-dead',
        })) {
          // drain
        }
      })(),
    ).rejects.toThrow(/daemon exited/i);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('scrubs foreign CODEBUDDY_* and ACC_PRODUCT_CONFIG_* vars from daemon env', () => {
    const prevKey = process.env.CODEBUDDY_API_KEY;
    const prevAcc = process.env.ACC_PRODUCT_CONFIG_PATH;
    process.env.CODEBUDDY_API_KEY = 'foreign-secret-key';
    process.env.ACC_PRODUCT_CONFIG_PATH = '/foreign/product.json';
    try {
      const env = __workBuddyDaemonTesting.buildDaemonBaseEnv({ ELECTRON_RUN_AS_NODE: '1' });
      expect(env.ELECTRON_RUN_AS_NODE).toBe('1');
      expect(env.CODEBUDDY_API_KEY).toBeUndefined();
      expect(env.ACC_PRODUCT_CONFIG_PATH).toBeUndefined();
    } finally {
      if (prevKey === undefined) delete process.env.CODEBUDDY_API_KEY;
      else process.env.CODEBUDDY_API_KEY = prevKey;
      if (prevAcc === undefined) delete process.env.ACC_PRODUCT_CONFIG_PATH;
      else process.env.ACC_PRODUCT_CONFIG_PATH = prevAcc;
    }
  });
});

describe('workbuddy catalog filtering & aliases', () => {
  it('modelsFromWorkBuddyProductJson filters out image/video and non-chat entries', () => {
    const models = modelsFromWorkBuddyProductJson({
      models: [
        { id: 'hy-image-v2', name: 'Hy Image', maxInputTokens: 4096, supportsToolCall: false },
        { id: 'kling-video-1.6', name: 'Kling Video', maxInputTokens: 4096, supportsToolCall: false },
        { id: 'gpt-image-1', name: 'GPT Image', maxInputTokens: 8192, supportsToolCall: false },
        { id: 'seedance-1.0', name: 'Seedance', maxInputTokens: 4096, supportsToolCall: false },
        { id: 'no-tools-no-ctx', name: 'Media Only' },
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek', maxInputTokens: 1_000_000, supportsToolCall: true },
      ],
    });
    expect(models.map((m) => m.apiModelId)).toEqual(['deepseek-v4.1-flash']);
  });

  it('isWorkBuddyCatalogAlias recognizes auto, max-model, and quick-answer', () => {
    expect(isWorkBuddyCatalogAlias('auto')).toBe(true);
    expect(isWorkBuddyCatalogAlias('max-model')).toBe(true);
    expect(isWorkBuddyCatalogAlias('quick-answer')).toBe(true);
    expect(isWorkBuddyCatalogAlias('default-model')).toBe(true);
    expect(isWorkBuddyCatalogAlias('fast-model')).toBe(true);
    expect(isWorkBuddyCatalogAlias('balanced-model')).toBe(true);
    expect(isWorkBuddyCatalogAlias('primary-model')).toBe(true);
    expect(isWorkBuddyCatalogAlias('deep-model')).toBe(true);
    expect(isWorkBuddyCatalogAlias('deepseek-v4.1-flash')).toBe(false);
    expect(isWorkBuddyCatalogAlias('hy4flash-free')).toBe(false);
  });
});
