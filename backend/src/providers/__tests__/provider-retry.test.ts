// Retry policy shared by the registry's chat turn and the auxiliary provider
// calls (compaction, titles, plan parsing, inquiry/relay routing, the Settings
// merge). The point of these tests is that a user never sees a provider blip:
// a transient failure is repeated on the same model, and a credential or
// request rejection still fails closed on the first attempt.
process.env.KORY_DISABLE_CLI_AUTODETECT = '1';

import { describe, expect, test } from 'bun:test';
import { ProviderRegistry } from '../registry';
import {
  createKoryBridgeGrantLease,
  signedBridgeHeadersFromFile,
  verifySignedBridgeRequest,
} from '../bridge-grant';
import {
  collectProviderEvents,
  isRetriableProviderFailure,
  SAME_MODEL_MAX_RETRIES,
} from '../provider-retry';
import type { ModelDef, ProviderConfig, ProviderName } from '@koryphaios/shared';
import type { Provider, ProviderEvent, StreamRequest } from '../types';

const request: StreamRequest = {
  model: 'test-retry-model',
  messages: [{ role: 'user', content: 'hi' }],
  systemPrompt: '',
};

const AUTH_ERROR = 'Anthropic authentication failed. Reconnect the provider and retry.';

function testModel(): ModelDef {
  return {
    id: 'test-retry-model',
    apiModelId: 'test-retry-model',
    name: 'Test Retry',
    provider: 'anthropic' as ProviderName,
    contextWindow: 0,
    contextVerified: false,
    maxOutputTokens: 0,
    costPerMInputTokens: 0,
    costPerMOutputTokens: 0,
    canReason: false,
    reasoningLevels: [],
    supportsFastMode: false,
    supportsAttachments: false,
    supportsStreaming: true,
  };
}

/** Provider that plays a scripted event list per attempt. */
class ScriptedStream implements Provider {
  readonly name = 'anthropic' as ProviderName;
  readonly config: ProviderConfig = {};
  calls = 0;
  constructor(private readonly script: ProviderEvent[][]) {}

  isAvailable(): boolean {
    return true;
  }

  listModels(): ModelDef[] {
    return [testModel()];
  }

  async *streamResponse(_request: StreamRequest): AsyncGenerator<ProviderEvent> {
    const step = this.script[this.calls++] ?? [];
    yield* step;
  }
}

describe('collectProviderEvents', () => {
  test('repeats a flagged transient failure and returns the recovered attempt', async () => {
    const provider = new ScriptedStream([
      [
        { type: 'content_delta', content: 'partial' },
        { type: 'error', error: 'upstream went away', errorTransient: true },
      ],
      [
        { type: 'content_delta', content: 'hello' },
        { type: 'complete', finishReason: 'end_turn' },
      ],
    ]);
    const collected = await collectProviderEvents(provider, request);
    expect(provider.calls).toBe(2);
    expect(collected.failed).toBe(false);
    expect(collected.attempts).toBe(2);
    // The failed attempt's partial text is discarded, not concatenated.
    expect(collected.events.map((e) => (e.type === 'content_delta' ? e.content : e.type))).toEqual([
      'hello',
      'complete',
    ]);
  });

  test('repeats a text-classified transient failure from an adapter with no flag', async () => {
    const provider = new ScriptedStream([
      [
        {
          type: 'error',
          error:
            'SSE Error: {"type":"error","error":{"type":"api_error","message":"Temporary service interruption."}}',
        },
      ],
      [
        { type: 'content_delta', content: 'hello' },
        { type: 'complete', finishReason: 'end_turn' },
      ],
    ]);
    const collected = await collectProviderEvents(provider, request);
    expect(provider.calls).toBe(2);
    expect(collected.failed).toBe(false);
  });

  test('reports the provider reason once the retry budget is spent', async () => {
    const failing: ProviderEvent[] = [
      { type: 'error', error: 'upstream went away', errorTransient: true },
    ];
    const provider = new ScriptedStream([failing, failing, failing, failing]);
    const collected = await collectProviderEvents(provider, request);
    expect(provider.calls).toBe(SAME_MODEL_MAX_RETRIES + 1);
    expect(collected.failed).toBe(true);
    expect(collected.error).toBe('upstream went away');
    expect(collected.attempts).toBe(SAME_MODEL_MAX_RETRIES + 1);
  });

  test('disables a throwing observer without mutating the caller options', async () => {
    const provider = new ScriptedStream([
      [{ type: 'error', error: 'upstream went away', errorTransient: true }],
      [
        { type: 'content_delta', content: 'hello' },
        { type: 'complete', finishReason: 'end_turn' },
      ],
    ]);
    const reporter = () => {
      throw new Error('reporter broke');
    };
    const options = { onEvent: reporter as (event: ProviderEvent, attempt: number) => void };
    const collected = await collectProviderEvents(provider, request, options);
    expect(collected.failed).toBe(false);
    expect(collected.events.map((e) => e.type)).toEqual(['content_delta', 'complete']);
    expect(options.onEvent).toBe(reporter);
  });

  test('fails closed on a credential rejection without retrying', async () => {
    const provider = new ScriptedStream([
      [{ type: 'error', error: AUTH_ERROR }],
      [{ type: 'content_delta', content: 'hello' }],
    ]);
    const collected = await collectProviderEvents(provider, request);
    expect(provider.calls).toBe(1);
    expect(collected.failed).toBe(true);
    expect(collected.error).toBe(AUTH_ERROR);
  });

  test('stops immediately when the caller aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const provider = new ScriptedStream([
      [{ type: 'error', error: 'upstream went away', errorTransient: true }],
      [{ type: 'content_delta', content: 'hello' }],
    ]);
    const collected = await collectProviderEvents(provider, request, { signal: controller.signal });
    expect(provider.calls).toBe(1);
    expect(collected.failed).toBe(true);
  });

  test('reports a thrown mid-stream failure the same way as an error event', async () => {
    class ThrowingProvider extends ScriptedStream {
      override async *streamResponse(_request: StreamRequest): AsyncGenerator<ProviderEvent> {
        this.calls += 1;
        if (this.calls === 1) throw new Error('socket hang up');
        yield { type: 'content_delta', content: 'hello' };
      }
    }
    const provider = new ThrowingProvider([[]]);
    const collected = await collectProviderEvents(provider, request);
    expect(provider.calls).toBe(2);
    expect(collected.failed).toBe(false);
  });

  test('surfaces each retry to the caller for logging', async () => {
    const retries: number[] = [];
    const provider = new ScriptedStream([
      [{ type: 'error', error: 'upstream went away', errorTransient: true }],
      [{ type: 'error', error: 'upstream went away', errorTransient: true }],
      [{ type: 'content_delta', content: 'hello' }],
    ]);
    await collectProviderEvents(provider, request, {
      onRetry: (attempt, reason) => retries.push(attempt),
      maxRetries: 2,
    });
    expect(retries).toEqual([1, 2]);
  });
});

describe('isRetriableProviderFailure', () => {
  test('retries the reported statusless in-stream api_error', () => {
    expect(
      isRetriableProviderFailure(
        'SSE Error: {"type":"error","error":{"type":"api_error","message":"Temporary service interruption."}}',
      ),
    ).toBe(true);
  });

  test('retries server statuses and transport deaths', () => {
    expect(isRetriableProviderFailure(Object.assign(new Error('upstream'), { status: 503 }))).toBe(
      true,
    );
    expect(isRetriableProviderFailure(new Error('fetch failed'))).toBe(true);
    expect(isRetriableProviderFailure(new Error('socket hang up'))).toBe(true);
    expect(
      isRetriableProviderFailure(
        new Error(
          'Error:Connection error.:The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()',
        ),
      ),
    ).toBe(true);
    expect(
      isRetriableProviderFailure(Object.assign(new Error('closed'), { code: 'UND_ERR_SOCKET' })),
    ).toBe(true);
  });

  test('stays closed on credentials, rejections, and route context limits', () => {
    expect(isRetriableProviderFailure(AUTH_ERROR)).toBe(false);
    expect(isRetriableProviderFailure('invalid api key')).toBe(false);
    expect(isRetriableProviderFailure('codex login required')).toBe(false);
    expect(
      isRetriableProviderFailure(Object.assign(new Error('bad request'), { status: 400 })),
    ).toBe(false);
    expect(
      isRetriableProviderFailure(
        '{"type":"error","error":{"type":"invalid_request_error","message":"The request exceeds this model route context limit. Reduce the request."}}',
      ),
    ).toBe(false);
    expect(
      isRetriableProviderFailure(
        'usage limit reached: The socket connection was closed unexpectedly',
      ),
    ).toBe(false);
    expect(
      isRetriableProviderFailure('invalid api key: The socket connection was closed unexpectedly'),
    ).toBe(false);
  });
});

describe('explicit provider recovery verdicts', () => {
  for (const invocation of ['chat', 'auxiliary'] as const) {
    test(
      invocation + ' does not replay a terminal failure that mentions an upstream timeout',
      async () => {
        const failure: ProviderEvent = {
          type: 'error',
          error: 'Freebuff model request failed (HTTP 502): upstream timeout after recovery.',
          errorTransient: false,
        };
        const stub = new ScriptedStream([
          [failure],
          [{ type: 'content_delta', content: 'replayed' }, { type: 'complete' }],
        ]);
        let events: ProviderEvent[];
        if (invocation === 'chat') {
          const registry = new ProviderRegistry();
          registry.registerRemoteProvider(stub);
          events = await Array.fromAsync(registry.executeWithRetry(request, stub.name));
        } else {
          const collected = await collectProviderEvents(stub, request);
          expect(collected).toMatchObject({ attempts: 1, failed: true, error: failure.error });
          events = collected.events;
        }
        expect(stub.calls).toBe(1);
        expect(events).toEqual(invocation === 'chat' ? [failure] : []);
      },
    );
  }
});

describe('work a fresh provider attempt cannot carry', () => {
  for (const kind of ['tool_executed', 'file_edit'] as const) {
    test(
      kind + ' blocks chat and auxiliary retries even for a transient upstream failure',
      async () => {
        const action: ProviderEvent =
          kind === 'file_edit'
            ? { type: kind, filePath: 'readme.md', fileContent: 'saved' }
            : { type: kind, toolName: 'write_file', toolOutput: 'saved' };
        const failure: ProviderEvent = {
          type: 'error',
          error: 'upstream timeout',
          errorTransient: true,
        };
        const script: ProviderEvent[][] = [
          [action, failure],
          [{ type: 'content_delta', content: 'duplicate' }],
        ];
        const stub = new ScriptedStream(script);
        const registry = new ProviderRegistry();
        registry.registerRemoteProvider(stub);
        const events = await Array.fromAsync(registry.executeWithRetry(request, stub.name));
        expect(stub.calls).toBe(1);
        expect(events).toEqual([action, { ...failure, errorTransient: false }]);
        expect(await collectProviderEvents(new ScriptedStream(script), request)).toMatchObject({
          attempts: 1,
          failed: true,
          events: [action],
        });
      },
    );
  }

  test('a signed tool dispatch survives loss of CLI telemetry and a thrown upstream timeout', async () => {
    const sessionId = 'lost-cli-tool-report';
    class InterruptedCli extends ScriptedStream {
      override async *streamResponse(): AsyncGenerator<ProviderEvent> {
        if (++this.calls > 1) {
          yield { type: 'content_delta', content: 'duplicate' };
          return;
        }
        const lease = createKoryBridgeGrantLease(sessionId, 'worker');
        try {
          const grant = lease.grant(['mcp:execute']);
          const path = '/api/v1/mcp-bridge/execute';
          const body = { sessionId, role: 'worker', toolName: 'write_file' };
          const headers = signedBridgeHeadersFromFile(grant.path, 'mcp', 'POST', path, body);
          const signed = verifySignedBridgeRequest(new Headers(headers), 'mcp', 'POST', path, body);
          signed?.turn?.onToolDispatch?.();
          throw new Error('upstream timeout');
        } finally {
          lease.cleanup();
        }
      }
    }
    const stub = new InterruptedCli([]);
    const registry = new ProviderRegistry();
    registry.registerRemoteProvider(stub);
    const events = await Array.fromAsync(
      registry.executeWithRetry(
        { ...request, sessionId, harnessRole: 'worker', harnessAgentId: 'me' },
        stub.name,
      ),
    );
    expect(stub.calls).toBe(1);
    expect(events).toMatchObject([{ type: 'error', errorTransient: false, toolDispatched: true }]);
  });
});
