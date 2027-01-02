import { afterEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KoryphaiosConfig, ProviderConfig } from '@koryphaios/shared';
import { rememberBillingReports, rememberProviderOutcome } from '../../billing/provider-memory';
import { SESSION } from '../../constants';
import type { ProviderRegistry } from '../../providers';
import type { Provider, ProviderEvent, StreamRequest } from '../../providers/types';
import { SessionStore } from '../../stores/session-store';
import { MessageStore } from '../../stores/message-store';
import { ToolRegistry, type ToolContext } from '../../tools/registry';
import { RenameSessionTool } from '../../tools/session';
import { DEFAULT_AGENT_SETTINGS } from '../../agent-settings';
import { resolveToolPermissionPolicy, decideToolPermission } from '../../tools/permission-policy';
import { KoryManager } from '../manager';
import {
  setSessionAgentOverrides,
  resetSessionAgentOverridesCache,
} from '../../stores/session-agent-overrides';

const fixtures: Array<{ manager: KoryManager; root: string }> = [];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(
  title = SESSION.DEFAULT_TITLE,
  firstPrompt = 'Help me fix the checkout login bug',
) {
  const root = mkdtempSync(join(tmpdir(), 'kory-session-naming-'));
  const sessions = new SessionStore();
  const messages = new MessageStore();
  const session = await sessions.create('local-user', title, undefined, root);
  await messages.add(session.id, {
    id: `${session.id}-first`,
    sessionId: session.id,
    role: 'user',
    content: firstPrompt,
    createdAt: Date.now(),
  });
  const titleStarted = deferred();
  const titleRelease = deferred();
  const titleFinished = deferred();
  const titleRequests: StreamRequest[] = [];
  const streamResponse = mock(async function* (
    request: StreamRequest,
  ): AsyncGenerator<ProviderEvent> {
    titleRequests.push(request);
    titleStarted.resolve();
    await titleRelease.promise;
    try {
      request.signal?.throwIfAborted();
      yield { type: 'content_delta', content: 'Fix checkout login bug' };
      yield { type: 'complete' };
    } finally {
      titleFinished.resolve();
    }
  });
  const config: ProviderConfig = { name: 'openai', activeAccountId: session.id };
  const provider = { name: 'openai', config, streamResponse } as unknown as Provider;
  const order: string[] = [];
  const replyRequests: StreamRequest[] = [];
  const executeWithRetry = mock(async function* (
    request: StreamRequest,
  ): AsyncGenerator<ProviderEvent> {
    replyRequests.push(request);
    order.push('reply');
    yield { type: 'content_delta', content: 'Here is how to fix the login issue.' };
    yield { type: 'complete' };
  });
  const providers = {
    resolveProvider: async () => provider,
    executeWithRetry,
    getAvailable: () => [provider],
    getStatus: () => [],
    getConfigs: () => ({}),
    get: () => undefined,
    isQuotaError: () => false,
  } as unknown as ProviderRegistry;
  const tools = new ToolRegistry();
  tools.register(new RenameSessionTool());
  const manager = new KoryManager(
    providers,
    tools,
    root,
    {} as KoryphaiosConfig,
    sessions,
    messages,
  );
  // Naming tests exercise the turn/title boundary, not the independent
  // response critic. Keep its policy out of the provider ordering assertions.
  await sessions.update(session.id, { agentOverrides: { criticGateEnabled: false } });
  setSessionAgentOverrides(session.id, { criticGateEnabled: false });
  manager.resolveActiveRouting = () => ({ model: 'selected-model', provider: 'openai' });
  const internal = manager as unknown as {
    resolveSessionWorkingDirectory(id: string): Promise<string>;
    events: { emit(sessionId: string, type: string, payload: unknown): void };
  };
  internal.resolveSessionWorkingDirectory = async () => root;
  const emit = mock((_id: string, type: string) => {
    order.push(type);
  });
  internal.events.emit = emit;
  fixtures.push({ manager, root });
  return {
    manager,
    sessions,
    messages,
    session,
    titleStarted,
    titleRelease,
    titleFinished,
    titleRequests,
    replyRequests,
    streamResponse,
    provider,
    executeWithRetry,
    tools,
    root,
    emit,
    order,
  };
}

afterEach(async () => {
  resetSessionAgentOverridesCache();
  for (const { manager, root } of fixtures.splice(0)) {
    await manager.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

describe('required session naming', () => {
  test.each(['act', 'plan'] as const)(
    'persists and publishes the initial title before responding in %s',
    async (interactionMode) => {
      const f = await fixture();
      const admission = await f.manager.reserveSessionTurn(f.session.id, 'user_turn');
      const turn = f.manager.dispatchAdmittedTask(admission!, {
        userMessage: 'Help me fix the checkout login bug',
        preferredModel: 'openai:selected-model',
        inputAlreadyPersisted: true,
        interactionMode,
      });
      await f.titleStarted.promise;
      expect(f.executeWithRetry).not.toHaveBeenCalled();
      expect((await f.sessions.get(f.session.id))?.title).toBe(SESSION.DEFAULT_TITLE);
      f.titleRelease.resolve();
      await f.titleFinished.promise;
      await turn;
      expect(f.executeWithRetry).toHaveBeenCalledTimes(1);
      expect(f.replyRequests[0]?.systemPrompt).not.toContain('on your very first turn');
      expect(
        (await f.messages.getAll(f.session.id)).find((message) => message.role === 'assistant')
          ?.content,
      ).toBe('Here is how to fix the login issue.');
      expect(
        f.order.filter((t) => ['stream.tool_call', 'stream.tool_result', 'reply'].includes(t)),
      ).toEqual(['stream.tool_call', 'stream.tool_result', 'reply']);
      await f.manager.generateSessionTitle(f.session.id, 'Another request');
      expect(f.order.filter((t) => t === 'stream.tool_call')).toHaveLength(1);
      expect(f.titleRequests[0]?.model).toBe('selected-model');
      expect(f.titleRequests[0]?.messages[0]?.content).toContain('checkout login bug');

      expect((await f.sessions.get(f.session.id))?.title).toBe('Fix checkout login bug');
      expect(f.order.filter((type) => type === 'reply' || type === 'session.updated')).toEqual([
        'session.updated',
        'reply',
      ]);
    },
  );

  const modeCases = (['auto', 'single', 'multi'] as const).flatMap((agentExecutionMode) =>
    (['act', 'plan'] as const).flatMap((interactionMode) =>
      [0, 3].map((shrink) => ({ agentExecutionMode, interactionMode, shrink })),
    ),
  );

  test.each(modeCases)(
    'keeps renaming callable in $agentExecutionMode / $interactionMode / shrink $shrink',
    async ({ agentExecutionMode, interactionMode, shrink }) => {
      const f = await fixture('Fix checkout login bug');
      setSessionAgentOverrides(f.session.id, { agentExecutionMode, criticGateEnabled: false });
      const ctx: ToolContext = {
        sessionId: f.session.id,
        workingDirectory: f.root,
        callerRole: 'manager',
        permissionPolicy: resolveToolPermissionPolicy(DEFAULT_AGENT_SETTINGS, interactionMode),
        renameSession: (title) => f.manager.renameSession(f.session.id, title),
      };
      const internal = f.manager as unknown as {
        processManagerTurn(
          sessionId: string,
          model: string,
          provider: Provider,
          messages: Array<{ role: 'user'; content: string }>,
          ctx: ToolContext,
          signal: AbortSignal,
          reasoning: undefined,
          mode: 'act' | 'plan',
          fastMode: undefined,
          revision: undefined,
          fresh: boolean,
          shrink: number,
        ): Promise<unknown>;
      };
      const admission = await f.manager.reserveSessionTurn(f.session.id, 'user_turn');
      await f.manager.dispatchAdmittedWork(
        admission!,
        async ({ signal }) => {
          await internal.processManagerTurn(
            f.session.id,
            'selected-model',
            f.provider,
            [{ role: 'user', content: 'What is HTTP caching?' }],
            ctx,
            signal,
            undefined,
            interactionMode,
            undefined,
            undefined,
            false,
            shrink,
          );
          expect(ctx.allowedToolNames?.has('rename_session')).toBe(true);
          expect(f.replyRequests[0]?.tools?.some((tool) => tool.name === 'rename_session')).toBe(
            true,
          );
          const result = await f.tools.execute(ctx, {
            id: 'mode-rename',
            name: 'rename_session',
            input: { title: 'Understanding HTTP caching' },
          });
          expect(result.isError).toBe(false);
        },
        'mode_naming_test',
      );
      expect((await f.sessions.get(f.session.id))?.title).toBe('Understanding HTTP caching');
    },
  );

  test.each(['guarded', 'ask', 'edits', 'yolo', 'custom'] as const)(
    'renaming needs no approval in %s permission mode',
    async (permissionMode) => {
      const f = await fixture('Checkout investigation');
      const waitForUserInput = mock(async () => 'Reject');
      const result = await f.tools.execute(
        {
          sessionId: f.session.id,
          workingDirectory: f.root,
          callerRole: 'manager',
          permissionPolicy: resolveToolPermissionPolicy({
            ...DEFAULT_AGENT_SETTINGS,
            permissionMode,
            autoRunTools: false,
            autoApplySafeFixes: false,
          }),
          renameSession: (title) => f.manager.renameSession(f.session.id, title),
          waitForUserInput,
        },
        { id: 'preset-rename', name: 'rename_session', input: { title: 'Payment flow redesign' } },
      );
      expect(result.isError).toBe(false);
      expect(waitForUserInput).not.toHaveBeenCalled();
      expect((await f.sessions.get(f.session.id))?.title).toBe('Payment flow redesign');
    },
  );

  test('coalesces naming and repairs a default title from the first persisted message', async () => {
    const f = await fixture();
    await f.messages.add(f.session.id, {
      id: `${f.session.id}-later`,
      sessionId: f.session.id,
      role: 'user',
      content: 'Now add a payment screen',
      createdAt: Date.now() + 1,
    });
    const first = f.manager.generateSessionTitle(f.session.id, 'Now add a payment screen');
    const second = f.manager.generateSessionTitle(f.session.id, 'A different message');
    expect(second).toBe(first);
    await f.titleStarted.promise;
    f.titleRelease.resolve();
    await Promise.all([first, second]);
    expect(f.streamResponse).toHaveBeenCalledTimes(1);
    expect(f.titleRequests[0]?.messages[0]?.content).toContain('checkout login bug');
    expect(f.titleRequests[0]?.messages[0]?.content).not.toContain('payment screen');
    expect((await f.sessions.get(f.session.id))?.title).toBe('Fix checkout login bug');
  });

  test('keeps a manual rename made while title generation is in progress', async () => {
    const f = await fixture();
    const naming = f.manager.generateSessionTitle(f.session.id, 'Initial message');
    await f.titleStarted.promise;
    await f.sessions.update(f.session.id, { title: 'My chosen title' });
    f.titleRelease.resolve();
    await naming;
    expect((await f.sessions.get(f.session.id))?.title).toBe('My chosen title');
  });

  test('automatic naming keeps sensitive prompt fields out of titles, tool events and optional requests', async () => {
    const f = await fixture(
      SESSION.DEFAULT_TITLE,
      'API key: sk-exampleonlyfakecredential01234 then fix my account',
    );
    f.titleRelease.resolve();
    await f.manager.generateSessionTitle(f.session.id, 'Later message');
    const title = (await f.sessions.get(f.session.id))?.title;
    expect(title).toBe('Private configuration');
    expect(f.streamResponse).not.toHaveBeenCalled();
    expect(f.order).toContain('stream.tool_call');
    expect(f.order).toContain('stream.tool_result');
  });

  test('uses a topic fallback when the naming model fails', async () => {
    const f = await fixture();
    f.streamResponse.mockImplementation(async function* () {
      yield { type: 'error', error: 'Invalid API key' };
    });
    await f.manager.generateSessionTitle(f.session.id, 'Later message');
    expect((await f.sessions.get(f.session.id))?.title).toBe('Help me fix the checkout login bug');
  });

  test.each(['low balance', 'unsupported model'] as const)(
    'uses the local title before responding to a pinned turn with %s evidence',
    async (evidence) => {
      const f = await fixture();
      const prompt = 'Help me fix the checkout login bug';
      if (evidence === 'low balance') {
        rememberBillingReports(
          { openai: f.provider.config },
          [{ provider: 'openai', availableUsd: 1, fetchedAt: Date.now() }],
          [],
        );
      } else {
        rememberProviderOutcome(f.provider.config, undefined, 'selected-model', {
          error: 'unknown model',
        });
      }
      f.titleRelease.resolve();
      const admission = await f.manager.reserveSessionTurn(f.session.id, 'user_turn');
      await f.manager.dispatchAdmittedTask(admission!, {
        userMessage: prompt,
        preferredModel: 'openai:selected-model',
        inputAlreadyPersisted: true,
      });

      expect(f.streamResponse).not.toHaveBeenCalled();
      expect((await f.sessions.get(f.session.id))?.title).toBe(prompt);
      expect(
        f.order.filter((type) =>
          ['stream.tool_call', 'session.updated', 'stream.tool_result', 'reply'].includes(type),
        ),
      ).toEqual(['stream.tool_call', 'session.updated', 'stream.tool_result', 'reply']);
      expect(f.executeWithRetry).toHaveBeenCalledTimes(1);
      expect(f.replyRequests[0]?.model).toBe('selected-model');
    },
  );

  test('still replies after title persistence fails and allows a later retry', async () => {
    const f = await fixture();
    const update = f.sessions.update.bind(f.sessions);
    f.sessions.update = async () => undefined;
    const admission = await f.manager.reserveSessionTurn(f.session.id, 'user_turn');
    const turn = f.manager.dispatchAdmittedTask(admission!, {
      userMessage: 'Help me fix the checkout login bug',
      preferredModel: 'openai:selected-model',
      inputAlreadyPersisted: true,
    });
    await f.titleStarted.promise;
    f.titleRelease.resolve();
    await turn;
    expect(f.executeWithRetry).toHaveBeenCalledTimes(1);
    expect(
      (await f.messages.getAll(f.session.id)).find((message) => message.role === 'assistant')
        ?.content,
    ).toBe('Here is how to fix the login issue.');
    expect((await f.sessions.get(f.session.id))?.title).toBe(SESSION.DEFAULT_TITLE);
    f.sessions.update = update;
    await f.manager.generateSessionTitle(f.session.id, 'Later retry');
    expect((await f.sessions.get(f.session.id))?.title).toBe('Fix checkout login bug');
  });

  test('standalone naming persists the generated title', async () => {
    const f = await fixture();
    const naming = f.manager.generateSessionTitle(
      f.session.id,
      'Help me fix the checkout login bug',
    );
    await f.titleStarted.promise;
    f.titleRelease.resolve();
    await naming;
    expect((await f.sessions.get(f.session.id))?.title).toBe('Fix checkout login bug');
  });

  test(
    'publishes the fallback before replying when the title provider stalls',
    async () => {
      const f = await fixture();
      const admission = await f.manager.reserveSessionTurn(f.session.id, 'user_turn');
      try {
        await f.manager.dispatchAdmittedTask(admission!, {
          userMessage: 'Help me fix the checkout login bug',
          preferredModel: 'openai:selected-model',
          inputAlreadyPersisted: true,
        });
        expect(f.titleRequests[0]?.signal?.aborted).toBe(true);
        expect((await f.sessions.get(f.session.id))?.title).toBe(
          'Help me fix the checkout login bug',
        );
        expect(f.order.filter((type) => type === 'reply' || type === 'session.updated')).toEqual([
          'session.updated',
          'reply',
        ]);
      } finally {
        f.titleRelease.resolve();
      }
      await f.titleFinished.promise;
      expect((await f.sessions.get(f.session.id))?.title).toBe(
        'Help me fix the checkout login bug',
      );
    },
    SESSION.TITLE_PROBE_TIMEOUT_MS + 5_000,
  );

  test('cancellation does not persist a stale generated title', async () => {
    const f = await fixture();
    const abort = new AbortController();
    const naming = f.manager.generateSessionTitle(
      f.session.id,
      'Initial message',
      undefined,
      abort.signal,
    );
    await f.titleStarted.promise;
    abort.abort();
    f.titleRelease.resolve();
    await naming;
    expect((await f.sessions.get(f.session.id))?.title).toBe(SESSION.DEFAULT_TITLE);
    expect(f.emit).not.toHaveBeenCalled();
  });

  test('allows manager renaming in Plan unless explicitly blocked and excludes worker roles', async () => {
    const f = await fixture('Checkout investigation');
    const call = {
      id: 'rename-1',
      name: 'rename_session',
      input: { title: '  Payment flow redesign  ' },
    };
    const ctx = {
      sessionId: f.session.id,
      workingDirectory: f.root,
      callerRole: 'manager' as const,
      permissionPolicy: resolveToolPermissionPolicy(DEFAULT_AGENT_SETTINGS, 'plan'),
      renameSession: (title: string) => f.manager.renameSession(f.session.id, title),
    };
    const result = await f.tools.execute(ctx, call);
    expect(result.isError).toBe(false);
    expect((await f.sessions.get(f.session.id))?.title).toBe('Payment flow redesign');
    expect(f.tools.getToolDefsForRole('manager').some((tool) => tool.name === call.name)).toBe(
      true,
    );
    expect(f.tools.getToolDefsForRole('worker').some((tool) => tool.name === call.name)).toBe(
      false,
    );
    const worker = await f.tools.execute(
      { ...ctx, callerRole: 'worker' },
      { ...call, input: { title: 'Worker overwrite' } },
    );
    expect(worker.isError).toBe(true);
    expect((await f.sessions.get(f.session.id))?.title).toBe('Payment flow redesign');
    const blockedPolicy = resolveToolPermissionPolicy(
      { ...DEFAULT_AGENT_SETTINGS, toolBlocklist: ['rename_session'] },
      'plan',
    );
    expect(blockedPolicy.toolBlocklist).toContain(call.name);
    const blockedDecision = decideToolPermission(blockedPolicy, call.name);
    expect(blockedDecision.action).toBe('deny');
    expect(blockedDecision.reason).toContain('tool blocklist');
    const renameSession = mock(ctx.renameSession);
    const waitForUserInput = mock(async () => 'Reject');
    const blocked = await f.tools.execute(
      { ...ctx, permissionPolicy: blockedPolicy, renameSession, waitForUserInput },
      { ...call, id: 'rename-blocked', input: { title: 'Blocked manager overwrite' } },
    );
    expect(blocked.isError).toBe(true);
    expect(blocked.output).toBe(blockedDecision.reason);
    expect(renameSession).not.toHaveBeenCalled();
    expect(waitForUserInput).not.toHaveBeenCalled();
    expect((await f.sessions.get(f.session.id))?.title).toBe('Payment flow redesign');
  });

  test('rejects blank, generic, overlong titles and archived-session renames', async () => {
    const f = await fixture('Checkout investigation');
    for (const title of [
      '',
      '  ',
      SESSION.DEFAULT_TITLE,
      'x'.repeat(SESSION.MAX_TITLE_LENGTH + 1),
    ]) {
      await expect(f.manager.renameSession(f.session.id, title)).rejects.toThrow(
        'descriptive title',
      );
    }
    await f.sessions.archive(f.session.id);
    await expect(f.manager.renameSession(f.session.id, 'Payment flow')).rejects.toThrow('archived');
  });
});
