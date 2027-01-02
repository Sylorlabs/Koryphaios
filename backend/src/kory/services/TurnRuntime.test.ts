import { describe, expect, mock, spyOn, test } from 'bun:test';
import * as providerUtils from '../../providers/utils';
import type { ProviderEvent, StreamRequest } from '../../providers/types';
import { SessionStore } from '../../stores/session-store';
import { SessionRunCoordinator } from '../../runs/session-run-coordinator';
import { SessionRunStore } from '../../runs/session-run-store';
import { ManagerRunLifecycle } from './ManagerRunLifecycle';
import { TurnRuntime } from './TurnRuntime';
import { durableRunOwnsTurn, TurnOwnershipLostError } from './TurnRuntime.types';
import type { TurnRuntimeDependencies, TurnStreamInput } from './TurnRuntime.types';

async function fixture(events: ProviderEvent[] | (() => AsyncIterable<ProviderEvent>)) {
  const lifecycle = new ManagerRunLifecycle();
  const handle = await lifecycle.begin('turn-runtime-test', 'user_turn');
  const phase = mock(lifecycle.phase.bind(lifecycle));
  const executeWithRetry = mock((_request: StreamRequest) =>
    typeof events === 'function'
      ? events()
      : (async function* () {
          yield* events;
        })(),
  );
  const dependencies: TurnRuntimeDependencies = {
    providers: { executeWithRetry },
    lifecycle: {
      phase,
      runRef: () => ({ sessionId: handle.sessionId, runId: handle.runId, revision: 1 }),
    },
    assertActive: () => {},
    archive: { record: mock(async () => 'archive-1') },
    processes: { registerExternal: mock(async () => 'process-1') },
  };
  const emit = mock((_type: string, _payload: unknown) => {});
  const input: TurnStreamInput = {
    handle,
    provider: 'copilot',
    agentId: 'kory-manager',
    messageId: 'assistant-turn',
    request: {
      model: 'test-model',
      messages: [],
      sessionId: handle.sessionId,
      workingDirectory: '/isolated/project',
      systemPrompt: 'test system',
      harnessRole: 'manager',
      reasoningLevel: 'high',
      fastMode: true,
      forceFreshConversation: true,
      providerConversationRevision: 7,
      promptManifestHash: 'manifest',
      taskContractHash: 'contract',
    },
    effects: {
      emit,
      heartbeat: mock(() => {}),
      fileEdit: mock(() => {}),
      usage: mock(() => {}),
    },
  };
  return {
    runtime: new TurnRuntime(dependencies),
    dependencies,
    input,
    executeWithRetry,
    lifecycle,
    phase,
    emit,
  };
}

describe('TurnRuntime provider stream', () => {
  test('releases the allocated idle clock on predispatch abort or synchronous stream construction failure', async () => {
    const idle = {
      signal: new AbortController().signal,
      reset: mock(() => {}),
      clear: mock(() => {}),
    };
    const allocate = spyOn(providerUtils, 'createIdleAbortSignal').mockReturnValue(idle);
    try {
      const early = await fixture([]);
      const controller = new AbortController();
      const timeout = new DOMException('Synthetic elapsed preparation', 'TimeoutError');
      early.input.request.signal = controller.signal;
      // Mirrors the actual manager admission callback: mark the signal, do
      // not throw inside the ownership assertion.
      early.dependencies.assertActive = () => controller.abort(timeout);
      await expect(early.runtime.stream(early.input)).rejects.toBe(timeout);
      expect(allocate).toHaveBeenCalledTimes(1);
      expect(early.executeWithRetry).not.toHaveBeenCalled();
      expect(idle.clear).toHaveBeenCalledTimes(1);

      allocate.mockClear();
      idle.clear.mockClear();
      const failed = await fixture([]);
      const constructionError = new Error('Synthetic synchronous stream construction failure');
      failed.executeWithRetry.mockImplementation(() => {
        throw constructionError;
      });
      await expect(failed.runtime.stream(failed.input)).rejects.toBe(constructionError);
      expect(allocate).toHaveBeenCalledTimes(1);
      expect(failed.executeWithRetry).toHaveBeenCalledTimes(1);
      expect(idle.clear).toHaveBeenCalledTimes(1);
    } finally {
      allocate.mockRestore();
    }
  });

  test('assembles interleaved tool arguments and forwards provider options with the exact lease', async () => {
    const f = await fixture([
      { type: 'thinking_delta', thinkingTokens: 4 },
      { type: 'content_delta', content: 'Checking.' },
      { type: 'tool_use_start', toolCallId: 'a', toolName: 'read_file' },
      { type: 'tool_use_start', toolCallId: 'b', toolName: 'list_files' },
      { type: 'tool_use_delta', toolCallId: 'a', toolInput: '{"path":' },
      { type: 'tool_use_delta', toolCallId: 'b', toolInput: '{}' },
      { type: 'tool_use_delta', toolCallId: 'a', toolInput: '"a.ts"}' },
      { type: 'tool_use_stop', toolCallId: 'b' },
      { type: 'tool_use_stop', toolCallId: 'a' },
    ]);
    const result = await f.runtime.stream(f.input);
    expect(result.content).toBe('Checking.');
    expect(result.reasoningContent).toBeUndefined(); // Token counts are not reasoning text.
    expect(result.completedToolCalls).toEqual([
      { id: 'b', name: 'list_files', input: {} },
      { id: 'a', name: 'read_file', input: { path: 'a.ts' } },
    ]);
    expect(f.executeWithRetry.mock.calls[0][0]).toMatchObject(f.input.request);
    expect(f.executeWithRetry.mock.calls[0][0].signal).toBeInstanceOf(AbortSignal);
    expect(f.phase.mock.calls.every(([handle]) => handle === f.input.handle)).toBe(true);
    expect(f.input.effects.emit).toHaveBeenCalledWith('stream.thinking', {
      agentId: 'kory-manager',
      thinking: '',
      thinkingTokens: 4,
      observedAt: expect.any(Number),
    });
  });

  test('forwards a provider reasoning stop before the tool call is reported', async () => {
    const f = await fixture([
      { type: 'thinking_delta', thinking: 'plan' },
      { type: 'thinking_stop' },
      {
        type: 'tool_executed',
        toolName: 'read_file',
        toolInput: '{"path":"a.ts"}',
        toolOutput: 'x',
      },
    ]);
    await f.runtime.stream(f.input);
    const types = f.emit.mock.calls.map(([type]) => type);
    expect(types).toContain('stream.thinking_stop');
    expect(types.indexOf('stream.thinking_stop')).toBeLessThan(types.indexOf('stream.tool_call'));
    expect(f.input.effects.emit).toHaveBeenCalledWith('stream.thinking_stop', {
      agentId: 'kory-manager',
      observedAt: expect.any(Number),
    });
  });

  test('streams an explicit reasoning start and summary and sends late usage separately', async () => {
    const f = await fixture([
      { type: 'thinking_delta', started: true },
      { type: 'thinking_delta', thinking: 'The provider summary.', reasoningKind: 'summary' },
      { type: 'thinking_stop', durationMs: 830 },
      { type: 'content_delta', content: 'The answer.' },
      { type: 'usage_update', tokensIn: 20, tokensOut: 9, thinkingTokens: 6 },
    ]);
    expect((await f.runtime.stream(f.input)).reasoningContent).toBeUndefined();
    expect(f.emit.mock.calls.filter(([type]) => type.startsWith('stream.'))).toEqual([
      [
        'stream.thinking',
        expect.objectContaining({ started: true, observedAt: expect.any(Number) }),
      ],
      [
        'stream.thinking',
        expect.objectContaining({ thinking: 'The provider summary.', reasoningKind: 'summary' }),
      ],
      ['stream.thinking_stop', expect.objectContaining({ durationMs: 830 })],
      ['stream.delta', expect.objectContaining({ content: 'The answer.' })],
      ['stream.thinking_usage', { agentId: 'kory-manager', thinkingTokens: 6 }],
    ]);
  });

  test('usage can report thinking tokens when the provider exposes no reasoning stream', async () => {
    const f = await fixture([
      { type: 'content_delta', content: 'Answer only.' },
      { type: 'usage_update', tokensIn: 20, tokensOut: 9, thinkingTokens: 6 },
    ]);
    await f.runtime.stream(f.input);
    expect(f.emit).toHaveBeenCalledWith('stream.thinking_usage', {
      agentId: 'kory-manager',
      thinkingTokens: 6,
      standalone: true,
    });
    expect(f.emit.mock.calls.some(([type]) => type === 'stream.thinking')).toBe(false);
  });

  test("drops a CLI provider's echo of a next step the bridge host recorded", async () => {
    const f = await fixture([
      {
        type: 'tool_executed',
        toolName: 'mcp__kory__kory__suggest_next_step',
        toolInput: '{"question":"Apply it?","options":["Yes"]}',
        toolOutput: 'ok',
      },
      {
        type: 'tool_executed',
        toolName: 'read_file',
        toolInput: '{"path":"a.ts"}',
        toolOutput: 'contents',
      },
    ]);
    await f.runtime.stream(f.input);
    const named = f.emit.mock.calls
      .filter(([type]) => type === 'stream.tool_call')
      .map(([, payload]) => (payload as { toolCall: { name: string } }).toolCall.name);
    expect(named).toEqual(['read_file']);
  });

  test('announces a scheduled provider retry without changing the lifecycle phase', async () => {
    const f = await fixture([
      {
        type: 'retry_scheduled',
        retryAttempt: 1,
        retryMax: 2,
        retryDelayMs: 750,
        retryReason: 'gateway dropped the stream',
      },
      { type: 'content_delta', content: 'Recovered.' },
    ]);
    const result = await f.runtime.stream(f.input);
    expect(result.content).toBe('Recovered.');
    expect(f.input.effects.emit).toHaveBeenCalledWith('system.info', {
      message:
        'Request failed — retrying in 750ms (attempt 2/3). Reason: gateway dropped the stream',
    });
    expect(f.phase.mock.calls.every(([, phase]) => phase === 'streaming')).toBe(true);
  });

  test('retains verbatim reasoning on a tool-only turn and resets it for the next stream', async () => {
    const events: ProviderEvent[] = [
      { type: 'thinking_delta', thinking: '  Inspect\n' },
      { type: 'thinking_delta', thinking: 'the file.\t' },
      { type: 'tool_use_start', toolCallId: 'read', toolName: 'read_file' },
      { type: 'tool_use_stop', toolCallId: 'read' },
    ];
    const f = await fixture(events);
    const result = await f.runtime.stream(f.input);
    expect(result.content).toBe('');
    expect(result.reasoningContent).toBe('  Inspect\nthe file.\t');
    expect(result.completedToolCalls).toEqual([{ id: 'read', name: 'read_file', input: {} }]);
    events.splice(0, events.length, { type: 'content_delta', content: 'No reasoning supplied.' });
    expect((await f.runtime.stream(f.input)).reasoningContent).toBeUndefined();
  });

  test('a per-request snapshot replaces an earlier cumulative receipt, with its own cache figures', async () => {
    const f = await fixture([
      {
        type: 'usage_update',
        tokensIn: 100,
        tokensCache: 30,
        tokensOut: 8,
        tokensCacheRead: 20,
        tokensCacheWrite: 10,
        estimated: true,
      },
      {
        type: 'usage_update',
        tokensIn: 90,
        tokensOut: 12,
        tokensCacheRead: 5,
        tokensCacheWrite: 2,
        estimated: false,
      },
    ]);
    const result = await f.runtime.stream(f.input);
    // The cumulative receipt (130, estimated) used to stick as a maximum. The
    // per-request snapshot is the live context, so it wins outright.
    expect(result.usage).toEqual({
      tokensIn: 90,
      tokensOut: 12,
      cachedInputTokens: 5,
      cacheWriteInputTokens: 2,
      usageKnown: true,
      estimated: false,
    });
    expect(f.input.effects.usage).toHaveBeenLastCalledWith(result.usage);
    expect(f.phase).not.toHaveBeenCalled();
  });

  test('keeps a provider seat wait non-terminal until content resumes', async () => {
    const f = await fixture([
      { type: 'waiting', waitingReason: 'Waiting for an Omnirush seat' },
      { type: 'content_delta', content: 'Ready.' },
    ]);

    const result = await f.runtime.stream(f.input);

    expect(result.content).toBe('Ready.');
    expect(f.input.effects.heartbeat).toHaveBeenCalledWith('waiting');
    expect(f.emit).toHaveBeenCalledWith('agent.status', {
      agentId: 'kory-manager',
      status: 'waiting',
      detail: 'Waiting for an Omnirush seat',
    });
    expect(f.emit).not.toHaveBeenCalledWith('system.error', expect.anything());
  });

  test('publishes the same provider wait again after visible work, never per heartbeat', async () => {
    const wait = { type: 'waiting' as const, waitingReason: 'Waiting for a seat' };
    const f = await fixture([
      wait,
      wait,
      { type: 'usage_update', tokensIn: 1 },
      wait,
      { type: 'content_delta', content: 'Ready.' },
      wait,
      { type: 'thinking_delta', thinking: 'Looking.' },
      wait,
      { type: 'tool_executed', toolName: 'read_file', toolOutput: 'x' },
      wait,
      wait,
      { type: 'content_delta', content: 'Finished.' },
    ]);
    await f.runtime.stream(f.input);
    const waits = f.emit.mock.calls.filter(
      ([type, payload]) =>
        type === 'agent.status' && (payload as { status?: string }).status === 'waiting',
    );
    expect(waits).toHaveLength(4);
    for (const [, payload] of waits)
      expect(payload).toEqual({
        agentId: 'kory-manager',
        status: 'waiting',
        detail: 'Waiting for a seat',
      });
  });

  test('discards a failed attempt draft on attempt_reset before the retried text', async () => {
    const f = await fixture([
      { type: 'thinking_delta', thinking: 'first try' },
      { type: 'content_delta', content: 'partial ' },
      { type: 'attempt_reset' },
      { type: 'content_delta', content: 'complete answer' },
      { type: 'complete', finishReason: 'stop' },
    ]);

    const result = await f.runtime.stream(f.input);

    expect(result.content).toBe('complete answer');
    expect(result.reasoningContent).toBeUndefined();
    const types = f.emit.mock.calls.map(([type]) => type);
    expect(types).toContain('stream.clear_content');
    expect(f.emit).toHaveBeenCalledWith('stream.clear_content', {
      agentId: 'kory-manager',
      scope: 'attempt',
    });
    const deltas = f.emit.mock.calls
      .filter(([type]) => type === 'stream.delta')
      .map(([, payload]) => (payload as { content?: string }).content);
    expect(deltas).toEqual(['partial ', 'complete answer']);
  });

  test('publishes durable streaming phase once, not once per provider chunk', async () => {
    const f = await fixture([
      { type: 'content_delta', content: 'One' },
      { type: 'content_delta', content: ' two' },
      { type: 'content_delta', content: ' three' },
    ]);

    const result = await f.runtime.stream(f.input);

    expect(result.content).toBe('One two three');
    expect(f.phase).toHaveBeenCalledTimes(1);
    expect(f.phase).toHaveBeenCalledWith(f.input.handle, 'streaming', 'provider_content');
  });

  test('publishes the thinking status once, not once per reasoning chunk', async () => {
    const f = await fixture([
      { type: 'thinking_delta', thinking: 'Let ' },
      { type: 'thinking_delta', thinking: 'me ' },
      { type: 'thinking_delta', thinking: 'think.' },
    ]);

    const result = await f.runtime.stream(f.input);

    expect(result.reasoningContent).toBe('Let me think.');
    expect(f.phase).toHaveBeenCalledTimes(1);
    expect(f.phase).toHaveBeenCalledWith(f.input.handle, 'thinking', 'provider_reasoning');
    const thinkingStatuses = f.emit.mock.calls.filter(
      ([type, payload]) =>
        type === 'agent.status' && (payload as { status?: string }).status === 'thinking',
    );
    expect(thinkingStatuses).toHaveLength(1);
    expect(thinkingStatuses[0]![1]).toEqual({
      agentId: 'kory-manager',
      status: 'thinking',
      detail: 'Provider reported reasoning activity',
    });
    // Per-chunk reasoning still streams to the UI; only the status is deduped.
    expect(f.emit.mock.calls.filter(([type]) => type === 'stream.thinking')).toHaveLength(3);
  });

  test('retains output-limit completion separately from provider errors', async () => {
    const limited = await fixture([
      { type: 'content_delta', content: 'Partial answer' },
      { type: 'complete', finishReason: 'max_tokens' },
    ]);
    await expect(limited.runtime.stream(limited.input)).resolves.toMatchObject({
      content: 'Partial answer',
      finishReason: 'max_tokens',
    });

    const failed = await fixture([{ type: 'error', error: 'quota exhausted' }]);
    await expect(failed.runtime.stream(failed.input)).rejects.toThrow('quota exhausted');
  });

  test('cancels a repeated streamed output and reports the loop', async () => {
    const f = await fixture([
      { type: 'content_delta', content: 'the the the the the ' },
      { type: 'content_delta', content: 'the the the the the ' },
      { type: 'content_delta', content: 'late output that must not be consumed' },
    ]);
    const controller = new AbortController();
    f.input.request.signal = controller.signal;
    const cancel = mock((reason: DOMException) => controller.abort(reason));
    f.input.cancel = cancel;
    const loopDetected = mock(() => {});
    f.input.effects.loopDetected = loopDetected;

    const result = await f.runtime.stream(f.input);

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel.mock.calls[0]?.[0].name).toBe('OutputLoopStop');
    expect(loopDetected).toHaveBeenCalledWith({ unitLength: 4, repetitions: 10 });
    expect(result.content).toContain('the the the the the');
    expect(result.content).not.toContain('late output');
  });

  test('surfaces an expected-warm provider cache rewrite once per turn', async () => {
    const f = await fixture([
      {
        type: 'usage_update',
        tokensIn: 20_000,
        tokensOut: 10,
        tokensCacheRead: 0,
        tokensCacheWrite: 12_000,
        cacheExpectedWarm: true,
        cacheUnexpectedMiss: true,
        cacheLaneKind: 'manager',
      },
      {
        type: 'usage_update',
        tokensIn: 20_100,
        tokensOut: 12,
        tokensCacheRead: 0,
        tokensCacheWrite: 12_100,
        cacheExpectedWarm: true,
        cacheUnexpectedMiss: true,
        cacheLaneKind: 'manager',
      },
    ]);
    await f.runtime.stream(f.input);
    const notices = f.emit.mock.calls.filter(([type]) => type === 'system.notification');
    expect(notices).toHaveLength(1);
    expect(notices[0]?.[1]).toMatchObject({ type: 'warning' });
    expect(String((notices[0]?.[1] as { message?: string })?.message)).toContain(
      'provider-side cache miss',
    );
  });

  test('retains inspectable CLI tool traffic for context category attribution', async () => {
    const tool = {
      type: 'tool_executed' as const,
      toolName: 'read_file',
      toolInput: '{"path":"a.ts"}',
      toolOutput: 'contents'.repeat(100),
    };
    const f = await fixture([tool, { type: 'usage_update', tokensIn: 2_000, tokensOut: 10 }]);
    const result = await f.runtime.stream(f.input);
    expect(result.usage.nativeToolContextTokens).toBe(
      Math.ceil((tool.toolName.length + tool.toolInput.length + tool.toolOutput.length) / 4),
    );
    expect(f.input.effects.usage).toHaveBeenLastCalledWith(result.usage);
  });

  test('Stop salvages partial output, closes the iterator and ignores late tool events', async () => {
    const abort = new AbortController();
    let closed = false;
    const f = await fixture(async function* () {
      try {
        yield { type: 'content_delta', content: 'Saved partial' };
        abort.abort();
        yield { type: 'tool_use_start', toolCallId: 'late', toolName: 'write_file' };
      } finally {
        closed = true;
      }
    });
    f.input.request.signal = abort.signal;
    const result = await f.runtime.stream(f.input);
    expect(result.content).toBe('Saved partial');
    expect(result.completedToolCalls).toEqual([]);
    expect(f.phase).toHaveBeenCalledTimes(1);
    expect(closed).toBe(true);
    expect(f.executeWithRetry.mock.calls[0][0].signal?.aborted).toBe(true);
  });

  test('does not mistake provider AbortError or timeout for an authorized Stop', async () => {
    for (const error of [
      new DOMException('stopped', 'AbortError'),
      new Error('provider failed'),
      new DOMException('deadline', 'TimeoutError'),
    ]) {
      const f = await fixture(async function* () {
        yield { type: 'content_delta', content: 'Partial' };
        throw error;
      });
      await expect(f.runtime.stream(f.input)).rejects.toThrow(error.message);
    }
    const f = await fixture([{ type: 'error', error: 'quota exhausted' }]);
    await expect(f.runtime.stream(f.input)).rejects.toThrow('quota exhausted');
  });

  test('rejects cancelled and mismatched sessions before dispatch', async () => {
    const f = await fixture([]);
    f.input.request.sessionId = 'another-session';
    await expect(f.runtime.stream(f.input)).rejects.toThrow('does not match');
    f.input.request.sessionId = f.input.handle.sessionId;
    f.input.request.signal = AbortSignal.abort();
    await expect(f.runtime.stream(f.input)).rejects.toThrow('aborted');
    expect(f.executeWithRetry).not.toHaveBeenCalled();
  });

  test('reports native work without scheduling duplicate tool calls and registers background evidence', async () => {
    const f = await fixture([
      { type: 'file_edit', filePath: 'a.ts', fileContent: 'new', fileOldContent: 'old' },
      {
        type: 'tool_executed',
        toolName: 'bash',
        toolInput: '{"command":"build"}',
        toolOutput: 'Running in background with ID: bg1. Output written to: /tmp/bg1.output',
      },
    ]);
    const result = await f.runtime.stream(f.input);
    expect(result.observedNativeTool).toBe(true);
    expect(result.completedToolCalls).toEqual([]);
    expect(f.input.effects.fileEdit).toHaveBeenCalledWith('a.ts', 'new', 'edit', 'old');
    expect(f.dependencies.processes.registerExternal).toHaveBeenCalledWith({
      name: 'cli:bg1',
      command: 'build',
      sessionId: f.input.handle.sessionId,
      outputFile: '/tmp/bg1.output',
    });
    expect(f.dependencies.archive!.record).toHaveBeenCalledTimes(2);
    expect(f.dependencies.archive!.record).toHaveBeenCalledWith(
      f.input.handle.sessionId,
      'tool_result',
      'bash {"command":"build"}',
      'Running in background with ID: bg1. Output written to: /tmp/bg1.output',
      false,
      '{"command":"build"}',
      { sessionId: f.input.handle.sessionId, runId: f.input.handle.runId, revision: 1 },
      f.input.messageId,
    );
    expect(f.input.effects.emit).toHaveBeenCalledWith(
      'stream.tool_result',
      expect.objectContaining({
        sourceProvider: 'copilot',
        toolResult: expect.objectContaining({ archiveId: 'archive-1' }),
      }),
    );
  });

  test('an archive failure preserves the native result and does not interrupt the provider', async () => {
    const f = await fixture([
      { type: 'file_edit', filePath: 'a.ts', fileContent: 'new' },
      { type: 'tool_executed', toolName: 'read_file', toolOutput: 'file contents' },
      { type: 'content_delta', content: 'The file is ready.' },
    ]);
    f.dependencies.archive = {
      record: async () => {
        throw new Error('disk unavailable');
      },
    };
    const result = await f.runtime.stream(f.input);
    expect(result.content).toBe('The file is ready.');
    expect(f.emit).toHaveBeenCalledWith(
      'stream.tool_result',
      expect.objectContaining({
        toolResult: expect.objectContaining({ output: 'file contents', isError: false }),
      }),
    );
  });

  test('preserves missing tool identity without inventing a name or executing it', async () => {
    const f = await fixture([
      { type: 'tool_executed', toolInput: '{"path":"a.ts"}', toolOutput: 'contents' },
    ]);
    const result = await f.runtime.stream(f.input);
    expect(result.completedToolCalls).toEqual([]);
    expect(f.input.effects.emit).toHaveBeenCalledWith(
      'stream.tool_call',
      expect.objectContaining({
        toolCall: expect.objectContaining({ name: '', input: { path: 'a.ts' } }),
      }),
    );
    expect(f.input.effects.emit).toHaveBeenCalledWith(
      'stream.tool_result',
      expect.objectContaining({
        toolResult: expect.objectContaining({ name: '', output: 'contents' }),
      }),
    );
  });

  test('forwards provider-measured durationMs on tool_executed and suppresses already-emitted bridge echoes', async () => {
    const f = await fixture([
      {
        type: 'tool_executed',
        toolName: 'edit_file',
        toolInput: '{"path":"a.ts"}',
        toolOutput: 'Edited a.ts',
        durationMs: 4120,
      },
      {
        type: 'tool_executed',
        toolName: 'mcp__kory__kory__bash',
        toolInput: '{"command":"bun test"}',
        toolOutput: 'ok',
        durationMs: 900,
      },
    ]);
    f.dependencies.consumeBridgeToolEcho = (_sessionId, name) =>
      name.includes('bash') ? { emitted: true, durationMs: 900 } : { emitted: false };

    await f.runtime.stream(f.input);

    const emittedResults = (f.input.effects.emit as ReturnType<typeof mock>).mock.calls.filter(
      (call) => call[0] === 'stream.tool_result',
    );
    expect(emittedResults).toHaveLength(1);
    expect(emittedResults[0]?.[1]).toMatchObject({
      toolResult: expect.objectContaining({
        name: 'edit_file',
        durationMs: 4120,
      }),
    });
  });

  test('late events retain their old handle and cannot transition a replacement durable run', async () => {
    const session = await new SessionStore().create('local-user', 'runtime lease regression');
    const coordinator = new SessionRunCoordinator(new SessionRunStore(), () => undefined);
    const lifecycle = new ManagerRunLifecycle(coordinator);
    const handle = await lifecycle.begin(session.id, 'user_turn');
    let replacement: Awaited<ReturnType<typeof lifecycle.begin>> | undefined;
    const f = await fixture(async function* () {
      yield { type: 'content_delta', content: 'first run' };
      await lifecycle.finish(handle, 'complete', 'test_owner_finished');
      replacement = await lifecycle.begin(session.id, 'user_turn');
      yield { type: 'thinking_delta', thinking: 'late reasoning from first run' };
      yield { type: 'tool_use_start', toolCallId: 'old-tool', toolName: 'read_file' };
      yield { type: 'tool_use_stop', toolCallId: 'old-tool' };
    });
    f.dependencies.lifecycle = lifecycle;
    f.input.handle = handle;
    f.input.request.sessionId = session.id;
    await f.runtime.stream(f.input);
    expect(replacement).toBeDefined();
    expect(coordinator.get(session.id)).toMatchObject({
      runId: replacement!.runId,
      phase: 'analyzing',
      status: 'active',
    });
    await lifecycle.finish(replacement!, 'cancel', 'test_cleanup');
  });

  test('does not publish a phase projection when the durable transition fails', async () => {
    const f = await fixture([{ type: 'content_delta', content: 'uncommitted' }]);
    f.dependencies.lifecycle = {
      phase: async () => {
        throw new Error('durable write failed');
      },
      runRef: () => ({
        sessionId: f.input.handle.sessionId,
        runId: f.input.handle.runId,
        revision: 1,
      }),
    };
    await expect(f.runtime.stream(f.input)).rejects.toThrow('durable write failed');
    expect(f.input.effects.emit).not.toHaveBeenCalled();
    expect(f.input.effects.heartbeat).not.toHaveBeenCalled();
  });

  test('a tool request can deliver its entire input on stop', async () => {
    const f = await fixture([
      { type: 'tool_use_start', toolCallId: 'call', toolName: 'rename_session' },
      { type: 'tool_use_stop', toolCallId: 'call', toolInput: '{"title":"Browser handoff"}' },
    ]);
    const { completedToolCalls } = await f.runtime.stream(f.input);
    expect(completedToolCalls).toEqual([
      { id: 'call', name: 'rename_session', input: { title: 'Browser handoff' } },
    ]);
  });

  test('mismatched IDs and partial frames never execute a different call or a guessed empty object', async () => {
    const f = await fixture([
      { type: 'tool_use_start', toolCallId: 'real', toolName: 'read_file' },
      { type: 'tool_use_delta', toolCallId: 'old', toolInput: '{"path":"stale"}' },
      { type: 'tool_use_stop', toolCallId: 'old' },
      { type: 'tool_use_delta', toolCallId: 'real', toolInput: '{"path":"right"}' },
      { type: 'tool_use_stop', toolCallId: 'real' },
      { type: 'tool_use_start', toolCallId: 'too-big', toolName: 'edit_file' },
      {
        type: 'tool_use_delta',
        toolCallId: 'too-big',
        toolInput: JSON.stringify({ text: 'x'.repeat(1_048_577) }),
      },
      { type: 'tool_use_stop', toolCallId: 'too-big', toolInput: '{}' },
      { type: 'tool_use_start', toolCallId: 'empty', toolName: 'list_files' },
    ]);
    const { completedToolCalls } = await f.runtime.stream(f.input);
    expect(completedToolCalls).toEqual([
      { id: 'real', name: 'read_file', input: { path: 'right' } },
    ]);
    for (const callId of ['too-big', 'empty']) {
      expect(f.emit).toHaveBeenCalledWith(
        'stream.tool_result',
        expect.objectContaining({
          toolResult: expect.objectContaining({ callId, isError: true }),
        }),
      );
    }
  });

  test('survives gateway tool framing quirks instead of failing the turn', async () => {
    const start: ProviderEvent = {
      type: 'tool_use_start',
      toolCallId: 'a',
      toolName: 'write_file',
    };
    const stop: ProviderEvent = { type: 'tool_use_stop', toolCallId: 'a' };
    // Every one of these used to abort the turn. A gateway glitch must cost at
    // most the affected tool call, never the whole answer.
    const cases: ProviderEvent[][] = [
      [{ type: 'tool_use_delta', toolCallId: 'unknown', toolInput: '{}' }],
      [{ type: 'tool_use_stop', toolCallId: 'unknown' }],
      [start, start, stop],
      [start, stop, start, stop],
      [start],
      [start, { type: 'tool_use_delta', toolCallId: 'a', toolInput: '{bad' }, stop],
      [start, { type: 'tool_use_delta', toolCallId: 'a', toolInput: 'null' }, stop],
      [start, { type: 'tool_use_delta', toolCallId: 'a', toolInput: '[]' }, stop],
      [start, { type: 'tool_use_delta', toolCallId: 'a', toolInput: 'x'.repeat(1_048_577) }, stop],
      [{ type: 'tool_use_start', toolCallId: '', toolName: 'write_file' }],
    ];
    for (const events of cases) {
      const f = await fixture(events);
      await expect(f.runtime.stream(f.input)).resolves.toBeDefined();
    }
  });

  test('streams arguments to the only in-flight call when the gateway drops the id', async () => {
    const f = await fixture([
      { type: 'tool_use_start', toolCallId: 'call-1', toolName: 'read_file' },
      { type: 'tool_use_delta', toolInput: '{"path":' },
      { type: 'tool_use_delta', toolInput: '"a.ts"}' },
      { type: 'tool_use_stop' },
    ]);

    const result = await f.runtime.stream(f.input);

    expect(result.completedToolCalls).toEqual([
      { id: 'call-1', name: 'read_file', input: { path: 'a.ts' } },
    ]);
  });

  test('runs two calls that reuse one provider id instead of rejecting both', async () => {
    const f = await fixture([
      { type: 'tool_use_start', toolCallId: 'call_0', toolName: 'read_file' },
      { type: 'tool_use_delta', toolCallId: 'call_0', toolInput: '{"path":"a.ts"}' },
      { type: 'tool_use_stop', toolCallId: 'call_0' },
      { type: 'tool_use_start', toolCallId: 'call_0', toolName: 'list_files' },
      { type: 'tool_use_delta', toolCallId: 'call_0', toolInput: '{}' },
      { type: 'tool_use_stop', toolCallId: 'call_0' },
    ]);

    const result = await f.runtime.stream(f.input);

    expect(result.completedToolCalls.map((call) => call.name)).toEqual(['read_file', 'list_files']);
    expect(new Set(result.completedToolCalls.map((call) => call.id)).size).toBe(2);
  });

  test('a failed stream attempt cannot execute completed or pending proposals after retry', async () => {
    const f = await fixture([
      { type: 'tool_use_start', toolCallId: 'reuse', toolName: 'write_file' },
      { type: 'tool_use_delta', toolInput: '{"path":"stale.ts","content":"no"}' },
      { type: 'tool_use_stop', toolCallId: 'reuse' },
      { type: 'tool_use_start', toolCallId: 'unfinished', toolName: 'bash' },
      { type: 'tool_use_start', toolCallId: 'broken', toolName: 'read_file' },
      { type: 'tool_use_stop', toolCallId: 'broken', toolInput: '{invalid' },
      { type: 'attempt_reset' },
      { type: 'tool_use_start', toolCallId: 'reuse', toolName: 'read_file' },
      { type: 'tool_use_stop', toolCallId: 'reuse', toolInput: '{"path":"correct.ts"}' },
    ]);
    const result = await f.runtime.stream(f.input);
    expect(result.completedToolCalls).toEqual([
      { id: 'reuse#1', name: 'read_file', input: { path: 'correct.ts' } },
    ]);
    expect(result.rejectedToolCalls).toBeUndefined();
    for (const callId of ['reuse', 'unfinished']) {
      expect(f.emit).toHaveBeenCalledWith(
        'stream.tool_result',
        expect.objectContaining({
          toolResult: expect.objectContaining({
            callId,
            isError: true,
            output: expect.stringContaining('before execution'),
          }),
        }),
      );
    }
  });

  test('drops a call with unusable arguments and tells the user instead of aborting', async () => {
    const f = await fixture([
      { type: 'tool_use_start', toolCallId: 'a', toolName: 'write_file' },
      { type: 'tool_use_delta', toolCallId: 'a', toolInput: '{not json' },
      { type: 'tool_use_stop', toolCallId: 'a' },
      { type: 'content_delta', content: 'Continuing without that call.' },
    ]);

    const result = await f.runtime.stream(f.input);

    expect(result.content).toBe('Continuing without that call.');
    expect(result.rejectedToolCalls).toEqual([
      expect.objectContaining({
        id: 'a',
        name: 'write_file',
        error: expect.stringContaining('complete JSON object'),
      }),
    ]);
    expect(result.completedToolCalls).toEqual([]);
    expect(f.emit).toHaveBeenCalledWith(
      'system.notification',
      expect.objectContaining({ type: 'warning' }),
    );
  });

  test('repairs a truncated argument object rather than discarding the call', async () => {
    const f = await fixture([
      { type: 'tool_use_start', toolCallId: 'a', toolName: 'read_file' },
      { type: 'tool_use_delta', toolCallId: 'a', toolInput: '{"path":"a.ts"' },
      { type: 'tool_use_stop', toolCallId: 'a' },
    ]);

    const result = await f.runtime.stream(f.input);

    expect(result.completedToolCalls).toEqual([
      { id: 'a', name: 'read_file', input: { path: 'a.ts' } },
    ]);
  });
});

describe('durableRunOwnsTurn', () => {
  test('owns the turn while its run is active or parked waiting', () => {
    expect(durableRunOwnsTurn({ runId: 'r1', status: 'active' }, 'r1')).toBe(true);
    expect(durableRunOwnsTurn({ runId: 'r1', status: 'waiting' }, 'r1')).toBe(true);
  });

  test('does not own the turn for another run, settled states, or a missing row', () => {
    expect(durableRunOwnsTurn({ runId: 'other', status: 'active' }, 'r1')).toBe(false);
    expect(durableRunOwnsTurn({ runId: 'other', status: 'waiting' }, 'r1')).toBe(false);
    expect(durableRunOwnsTurn({ runId: 'r1', status: 'terminal' }, 'r1')).toBe(false);
    expect(durableRunOwnsTurn({ runId: 'r1', status: 'idle' }, 'r1')).toBe(false);
    expect(durableRunOwnsTurn({ runId: null, status: 'active' }, 'r1')).toBe(false);
    expect(durableRunOwnsTurn(null, 'r1')).toBe(false);
    expect(durableRunOwnsTurn(undefined, 'r1')).toBe(false);
  });
});

describe('parked run keeps turn ownership', () => {
  test('a provider event while the durable run waits on a question is not ownership loss', async () => {
    // Mirrors the manager.ts assertActive closure: the durable row parks
    // (status 'waiting') mid-stream while CLI bridge tools keep executing —
    // the next provider event must not trip the ownership check.
    const durable: { runId: string | null; status: string } = { runId: null, status: 'active' };
    const f = await fixture(() => {
      let parked = false;
      return (async function* (): AsyncIterable<ProviderEvent> {
        yield { type: 'content_delta', content: 'before' };
        durable.status = 'waiting';
        parked = true;
        yield { type: 'content_delta', content: 'after' };
        yield { type: 'complete' };
      })();
    });
    durable.runId = f.input.handle.runId;
    f.dependencies.assertActive = (handle) => {
      if (!durableRunOwnsTurn(durable, handle.runId)) throw new TurnOwnershipLostError();
    };
    const result = await f.runtime.stream(f.input);
    expect(result.content).toContain('before');
    expect(result.content).toContain('after');
  });
});
