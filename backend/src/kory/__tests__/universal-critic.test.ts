import { afterEach, expect, mock, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KoryManager } from '../manager';
import { SessionStore } from '../../stores/session-store';
import { MessageStore } from '../../stores/message-store';
import { ToolRegistry } from '../../tools';
import {
  AskManagerTool,
  DelegateToWorkerTool,
  RequestCriticReviewTool,
} from '../../tools/interaction';
import { ManageReviewAgentsTool } from '../../tools/review-agents';
import type { Provider, StreamRequest, ProviderEvent } from '../../providers/types';
import type { ProviderRegistry } from '../../providers';
import type { KoryphaiosConfig } from '@koryphaios/shared';
import { saveRoleGuidanceNote } from '../../agent-settings';
import { resetSessionAgentOverridesCache } from '../../stores/session-agent-overrides';

const fixtures: Array<{ manager: KoryManager; root: string }> = [];
afterEach(async () => {
  resetSessionAgentOverridesCache();
  for (const fixture of fixtures.splice(0)) {
    await fixture.manager.shutdown();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(mode: 'yolo' | 'guarded' | 'ask' = 'yolo') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'universal-critic-')));
  writeFileSync(
    join(root, 'koryphaios.json'),
    JSON.stringify({
      agentSettings: {
        permissionMode: mode,
        criticMode: 'always',
        designDiscovery: false,
        intentInterview: 'off',
        maxCriticIterations: 2,
      },
    }),
  );
  const sessions = new SessionStore();
  const messages = new MessageStore();
  const session = await sessions.create('local-user', 'Explain caching', undefined, root);
  const provider = {
    name: 'openai',
    config: {},
    streamResponse: mock(async function* () {
      yield { type: 'content_delta', content: '{"allow":true,"reason":"Scoped verification"}' };
    }),
  } as unknown as Provider;
  const providers = {
    resolveProvider: async () => provider,
    getAvailable: () => [provider],
    getStatus: () => [],
    getConfigs: () => ({}),
    // A pinned model must name a registered provider; the double registers every name.
    get: (name: string) => ({ name }),
    isQuotaError: () => false,
    executeWithRetry: mock(async function* (): AsyncGenerator<ProviderEvent> {
      yield { type: 'content_delta', content: 'A cache reuses previous results.' };
      yield { type: 'complete' };
    }),
  } as unknown as ProviderRegistry;
  const tools = new ToolRegistry();
  tools.register(new AskManagerTool());
  tools.register(new RequestCriticReviewTool());
  const manager = new KoryManager(
    providers,
    tools,
    root,
    {} as KoryphaiosConfig,
    sessions,
    messages,
  );
  const internal = manager as any;
  manager.resolveActiveRouting = () => ({ model: 'producer', provider: 'openai' });
  internal.resolveSessionWorkingDirectory = async () => root;
  const events: Array<{ type: string; payload: any }> = [];
  // Wrap (don't replace) emit so the transcript recorder still folds live
  // events exactly as in production; these tests assert on what was emitted.
  const originalEmit = internal.events.emit.bind(internal.events);
  internal.events.emit = (_id: string, type: string, payload: unknown) => {
    events.push({ type, payload });
    return originalEmit(_id, type, payload);
  };
  fixtures.push({ manager, root });
  return {
    manager,
    internal,
    tools,
    sessions,
    messages,
    session,
    provider,
    providers,
    root,
    events,
  };
}

async function reply(
  f: Awaited<ReturnType<typeof fixture>>,
  interactionMode: 'act' | 'plan' = 'act',
  userMessage = 'Explain caching',
) {
  const admission = await f.manager.reserveSessionTurn(f.session.id, 'user_turn');
  return f.manager.dispatchAdmittedTask(admission!, {
    userMessage,
    preferredModel: 'openai:producer',
    interactionMode,
  });
}

test.each(['act', 'plan'] as const)(
  'streams the draft and commits the manager answer after Critic passes in %s',
  async (interactionMode) => {
    const f = await fixture();
    const entered = deferred();
    const release = deferred();
    const review = mock(async () => {
      entered.resolve();
      await release.promise;
      return { passed: true };
    });
    f.internal.runCriticGate = review;
    const turn = reply(f, interactionMode);
    try {
      await entered.promise;
      expect(delivered(f)).toEqual(['A cache reuses previous results.']);
      expect(
        (await f.messages.getAll(f.session.id)).filter((message) => message.role === 'assistant'),
      ).toHaveLength(0);
    } finally {
      release.resolve();
      await turn;
    }
    expect(review).toHaveBeenCalledTimes(1);
    expect(
      (await f.messages.getAll(f.session.id)).find((message) => message.role === 'assistant')
        ?.content,
    ).toBe('A cache reuses previous results.');
    expect(delivered(f)).toEqual(['A cache reuses previous results.']);
  },
);

test('replaces a rejected live draft and reviews the new candidate before committing', async () => {
  const f = await fixture();
  const review = mock(async () =>
    review.mock.calls.length === 1
      ? { passed: false, feedback: 'Explain invalidation too.' }
      : { passed: true },
  );
  f.internal.runCriticGate = review;
  let calls = 0;
  (f.providers as any).executeWithRetry = mock(async function* () {
    yield {
      type: 'content_delta',
      content:
        ++calls === 1
          ? 'A cache stores results.'
          : 'A cache reuses results and invalidates them when inputs change.',
    };
  });
  await reply(f);
  expect(review).toHaveBeenCalledTimes(2);
  const answerEvents = f.events.filter(
    ({ type }) => type === 'stream.delta' || type === 'stream.clear_content',
  );
  expect(
    answerEvents.map(({ type, payload }) =>
      type === 'stream.delta' ? payload.content : payload.scope,
    ),
  ).toEqual([
    'A cache stores results.',
    'final',
    'A cache reuses results and invalidates them when inputs change.',
  ]);
  expect(
    (await f.messages.getAll(f.session.id)).find((message) => message.role === 'assistant')
      ?.content,
  ).toBe('A cache reuses results and invalidates them when inputs change.');
});

test('Critic Off releases the answer without review', async () => {
  const f = await fixture();
  await f.sessions.update(f.session.id, { agentOverrides: { criticGateEnabled: false } });
  const review = mock(async () => ({ passed: true }));
  f.internal.runCriticGate = review;
  await reply(f);
  expect(review).not.toHaveBeenCalled();
  expect(f.events.some((event) => event.type === 'stream.delta')).toBe(true);
});

const PASS_REPORT = JSON.stringify({
  verdict: 'PASS',
  findings: [],
  checksReviewed: ['inspection'],
  unmetCriteria: [],
  skillReviews: [],
  verifierAssessment: { status: 'supported', evidence: 'Looks right' },
});

async function autoFixture(critic: string[] = ['openai:critic-a', 'openai:critic-b']) {
  const f = await fixture();
  await f.sessions.update(f.session.id, { agentOverrides: { criticMode: 'auto' } });
  writeFileSync(
    join(f.root, 'koryphaios.json'),
    JSON.stringify({
      agentSettings: {
        criticMode: 'auto',
        designDiscovery: false,
        intentInterview: 'off',
        managerModelAccess: { critic },
      },
    }),
  );
  return f;
}

/** The manager invoking the Critic while its turn is streaming. */
function managerRequests(
  f: Awaited<ReturnType<typeof fixture>>,
  request: { reason: string; model?: string },
) {
  const refusals: Array<string | undefined> = [];
  (f.providers as any).executeWithRetry = mock(async function* () {
    refusals.push(f.manager.requestCriticReview(f.session.id, f.root, request));
    yield { type: 'content_delta', content: 'A cache reuses previous results.' };
    yield { type: 'complete' };
  });
  return refusals;
}

const delivered = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.events.filter((event) => event.type === 'stream.delta').map((event) => event.payload.content);

test('Auto starts no review and asks nothing unless the manager invokes it', async () => {
  const f = await autoFixture();
  const review = mock(async () => ({ passed: true }));
  f.internal.runCriticGate = review;
  const asked = mock(async function* () {});
  (f.provider as Provider).streamResponse = asked;
  await reply(f);
  expect(asked).not.toHaveBeenCalled();
  expect(review).not.toHaveBeenCalled();
  expect(delivered(f)).toEqual(['A cache reuses previous results.']);
});

test('Auto reviews when the manager invokes it, on the model it named', async () => {
  const f = await autoFixture();
  const review = mock(async (..._args: unknown[]) => ({ passed: true }));
  f.internal.runCriticGate = review;
  managerRequests(f, { reason: 'Check the factual claim.', model: 'openai:critic-b' });
  await reply(f);
  expect(review).toHaveBeenCalledTimes(1);
  expect(review.mock.calls[0]?.[7]).toMatchObject({
    autoDecisionMade: true,
    criticModel: 'openai:critic-b',
  });
  expect(
    f.events.some(
      (event) =>
        event.type === 'system.info' &&
        event.payload.message.includes('Critic Auto · review required'),
    ),
  ).toBe(true);
});

test('a model outside the enabled Critic pool is refused and starts nothing', async () => {
  const f = await autoFixture();
  const review = mock(async () => ({ passed: true }));
  f.internal.runCriticGate = review;
  const refusals = managerRequests(f, { reason: 'Check it.', model: 'outside-pool' });
  await reply(f);
  expect(refusals[0]).toContain('not an enabled Critic model');
  expect(review).not.toHaveBeenCalled();
});

test('a request left over from an interrupted turn does not review the next one', async () => {
  const f = await autoFixture();
  const review = mock(async () => ({ passed: true }));
  f.internal.runCriticGate = review;
  f.manager.requestCriticReview(f.session.id, f.root, { reason: 'Stale.' });
  await reply(f);
  expect(review).not.toHaveBeenCalled();
});

test('Always retries a crashed Critic on another route and passes', async () => {
  const f = await fixture();
  writeFileSync(
    join(f.root, 'koryphaios.json'),
    JSON.stringify({
      agentSettings: {
        criticMode: 'always',
        designDiscovery: false,
        intentInterview: 'off',
        managerModelAccess: { critic: ['openai:critic-a', 'openai:critic-b'] },
      },
    }),
  );
  const attempted: string[] = [];
  (f.providers as any).executeWithRetry = mock(async function* (request: StreamRequest) {
    if (attempted.push(request.model) === 1) {
      yield { type: 'error', error: 'critic provider exploded' };
      return;
    }
    yield {
      type: 'content_delta',
      content: JSON.stringify({
        verdict: 'PASS',
        findings: [],
        checksReviewed: ['inspection'],
        unmetCriteria: [],
        skillReviews: [],
        verifierAssessment: { status: 'supported', evidence: 'Looks right' },
      }),
    };
  });
  const gate = await f.manager.runCriticGate(
    f.session.id,
    [{ role: 'assistant', content: 'Explained caching.' }],
    'openai:producer',
    'Explain caching',
    f.root,
    { provider: 'openai', model: 'producer' },
  );
  expect(gate.passed).toBe(true);
  expect(attempted).toHaveLength(2);
  expect(attempted[0]).not.toBe(attempted[1]);
  expect(
    f.internal.runtimes.peek(f.session.id)?.failedCriticRoutes.has(`openai:${attempted[0]}`),
  ).toBe(true);
  expect(
    f.events.some(
      (event) =>
        event.type === 'system.info' &&
        event.payload.message.includes('Retrying with another Critic'),
    ),
  ).toBe(true);
});

test('a malformed Critic report is retried on another route', async () => {
  const f = await fixture();
  writeFileSync(
    join(f.root, 'koryphaios.json'),
    JSON.stringify({
      agentSettings: {
        criticMode: 'always',
        designDiscovery: false,
        intentInterview: 'off',
        managerModelAccess: { critic: ['openai:critic-a', 'openai:critic-b'] },
      },
    }),
  );
  const attempted: string[] = [];
  (f.providers as any).executeWithRetry = mock(async function* (request: StreamRequest) {
    if (attempted.push(request.model) === 1) {
      yield { type: 'content_delta', content: 'I inspected it and it looked fine to me.' };
      return;
    }
    yield {
      type: 'content_delta',
      content: JSON.stringify({
        verdict: 'PASS',
        findings: [],
        checksReviewed: ['inspection'],
        unmetCriteria: [],
        skillReviews: [],
        verifierAssessment: { status: 'supported', evidence: 'Looks right' },
      }),
    };
  });
  const gate = await f.manager.runCriticGate(
    f.session.id,
    [{ role: 'assistant', content: 'Explained caching.' }],
    'openai:producer',
    'Explain caching',
    f.root,
    { provider: 'openai', model: 'producer' },
  );
  expect(gate.passed).toBe(true);
  expect(attempted).toHaveLength(2);
  expect(
    f.events.some(
      (event) => event.type === 'system.info' && event.payload.message.includes('malformed report'),
    ),
  ).toBe(true);
});

test('a requested Auto review moves to another enabled Critic when the named one fails', async () => {
  const f = await autoFixture();
  const attempted: string[] = [];
  (f.providers as any).executeWithRetry = mock(async function* (request: StreamRequest) {
    attempted.push(request.model);
    if (request.model === 'critic-a') {
      yield { type: 'error', error: 'critic-a exploded' };
      return;
    }
    yield { type: 'content_delta', content: PASS_REPORT };
  });
  const gate = await f.manager.runCriticGate(
    f.session.id,
    [{ role: 'assistant', content: 'Explained caching.' }],
    'openai:producer',
    'Explain caching',
    f.root,
    { provider: 'openai', model: 'producer' },
    undefined,
    { autoDecisionMade: true, criticModel: 'openai:critic-a' },
  );
  expect(gate.passed).toBe(true);
  expect(attempted).toEqual(['critic-a', 'critic-b']);
});

test('a session-remembered failed route still runs when the manager names it', async () => {
  const f = await autoFixture(['openai:critic-a']);
  f.internal.runtimes.get(f.session.id).failedCriticRoutes.set('openai:critic-a', {
    failedAt: Date.now(),
    error: 'previous crash',
  });
  const attempted: string[] = [];
  (f.providers as any).executeWithRetry = mock(async function* (request: StreamRequest) {
    attempted.push(request.model);
    yield { type: 'content_delta', content: PASS_REPORT };
  });
  const gate = await f.manager.runCriticGate(
    f.session.id,
    [{ role: 'assistant', content: 'Explained caching.' }],
    'openai:producer',
    'Explain caching',
    f.root,
    { provider: 'openai', model: 'producer' },
    undefined,
    { autoDecisionMade: true, criticModel: 'openai:critic-a' },
  );
  expect(gate.passed).toBe(true);
  expect(attempted).toEqual(['critic-a']);
  expect(f.internal.runtimes.peek(f.session.id)?.failedCriticRoutes.has('openai:critic-a')).toBe(
    false,
  );
});

test('a Critic that cannot run ships the manager answer as unverified, not as a rejection', async () => {
  const f = await fixture();
  writeFileSync(
    join(f.root, 'koryphaios.json'),
    JSON.stringify({
      agentSettings: {
        criticMode: 'always',
        designDiscovery: false,
        intentInterview: 'off',
        managerModelAccess: { critic: ['openai:critic-a', 'openai:critic-b'] },
      },
    }),
  );
  (f.providers as any).executeWithRetry = mock(async function* (request: StreamRequest) {
    if (request.model === 'producer') {
      yield { type: 'content_delta', content: 'A cache reuses previous results.' };
      return;
    }
    yield { type: 'error', error: 'critic provider exploded' };
  });
  await reply(f);
  const answer = f.events
    .filter((event) => event.type === 'stream.delta' && event.payload.agentId === 'kory-manager')
    .map((event) => event.payload.content)
    .join('');
  expect(answer).toContain('A cache reuses previous results.');
  expect(answer).toContain('UNVERIFIED: Critic could not run');
  expect(
    f.events.some(
      (event) =>
        event.type === 'stream.delta' &&
        String(event.payload.content).includes('CRITIC REQUIRES REPAIR'),
    ),
  ).toBe(false);
  const assistant = (await f.messages.getAll(f.session.id)).filter(
    (message) => message.role === 'assistant',
  );
  expect(assistant).toHaveLength(1);
  expect(String(assistant[0]?.content)).toContain('UNVERIFIED: Critic could not run');
  expect(String(assistant[0]?.content)).not.toContain('QUALITY GATE FAILED');
});

test('every Critic route failing returns criticUnavailable, skipped and not passed', async () => {
  const f = await fixture();
  writeFileSync(
    join(f.root, 'koryphaios.json'),
    JSON.stringify({
      agentSettings: {
        criticMode: 'always',
        designDiscovery: false,
        intentInterview: 'off',
        managerModelAccess: { critic: ['openai:critic-a', 'openai:critic-b'] },
      },
    }),
  );
  (f.providers as any).executeWithRetry = mock(async function* () {
    yield { type: 'error', error: 'critic provider exploded' };
  });
  const gate = await f.manager.runCriticGate(
    f.session.id,
    [{ role: 'assistant', content: 'Implemented caching.' }],
    'openai:producer',
    'Implement caching',
    f.root,
    { provider: 'openai', model: 'producer' },
  );
  expect(gate).toMatchObject({ passed: false, skipped: true, criticUnavailable: true });
  expect(String(gate.feedback)).toContain('Critic could not run');
});

test('Auto never reviews finished worker work on its own', async () => {
  const f = await autoFixture();
  const asked = mock(async function* () {});
  (f.provider as Provider).streamResponse = asked;
  f.internal.resolveIndependentRouting = mock(() => {
    throw new Error('No critic may be routed');
  });
  const gate = await f.manager.runCriticGate(
    f.session.id,
    [{ role: 'assistant', content: 'Implemented caching and verified it.' }],
    'openai:builder',
    'Implement caching',
    f.root,
    { provider: 'openai', model: 'builder' },
  );
  expect(gate).toMatchObject({ passed: true, skipped: true });
  expect(asked).not.toHaveBeenCalled();
  expect(f.events.some((event) => event.type === 'agent.spawned')).toBe(false);
});

test('Always still reviews while Auto is manager-selected', async () => {
  const f = await fixture();
  const review = mock(async () => ({ passed: true }));
  f.internal.runCriticGate = review;
  await reply(f);
  expect(review).toHaveBeenCalledTimes(1);
});

test('Auto does not review a completion claim by itself', async () => {
  const f = await fixture();
  await f.sessions.update(f.session.id, { agentOverrides: { criticMode: 'auto' } });
  (f.providers as any).executeWithRetry = mock(async function* () {
    yield { type: 'content_delta', content: 'I implemented caching. Tests passed.' };
  });
  const review = mock(async () => ({ passed: true }));
  f.internal.runCriticGate = review;
  await reply(f);
  expect(review).not.toHaveBeenCalled();
  expect(
    f.events.some(
      (event) => event.type === 'system.info' && event.payload.message.includes('review required'),
    ),
  ).toBe(false);
});

test('an eligible Critic review explains when no independent route can start', async () => {
  const f = await fixture();
  const result = await f.manager.runCriticGate(
    f.session.id,
    [{ role: 'assistant', content: 'Implemented caching.' }],
    'openai:producer',
    'Implement caching',
    f.root,
    { provider: 'openai', model: 'producer' },
  );

  expect(result.skipped).toBe(true);
  expect(
    f.events.some(
      (event) =>
        event.type === 'system.info' &&
        event.payload.message.includes('Critic review unavailable') &&
        event.payload.message.includes('distinct Critic provider/model'),
    ),
  ).toBe(true);
});

test.each(['yolo', 'guarded', 'ask'] as const)(
  'routes policy-required Critic action approval to the user in %s',
  async (mode) => {
    const f = await fixture(mode);
    f.internal.waitForUserInputInternal = mock(async () => 'Allow once');
    const approved = await f.internal.approveAgentAction(
      f.session.id,
      'critic-test',
      'Explain caching',
      { id: 'action', name: 'bash', input: { command: 'bun test' } },
      'Verify behavior',
      new AbortController().signal,
    );
    expect(approved).toBe(true);
    expect(f.internal.waitForUserInputInternal).toHaveBeenCalledTimes(1);
    expect((f.provider.streamResponse as any).mock.calls.length).toBe(0);
  },
);

test('universal Critic executes experiments and manages specialists in isolated copies', async () => {
  const f = await fixture();
  saveRoleGuidanceNote(f.root, 'manager', '', 'SYNTH_MANAGER_GUIDANCE');
  saveRoleGuidanceNote(f.root, 'critic', '', 'SYNTH_CRITIC_GUIDANCE');
  saveRoleGuidanceNote(f.root, 'test', '', 'SYNTH_TEST_GUIDANCE');
  writeFileSync(join(f.root, 'implementation.txt'), 'producer');
  f.tools.register(new DelegateToWorkerTool());
  f.tools.register(new ManageReviewAgentsTool());
  const commandRoots: string[] = [];
  f.tools.register({
    name: 'bash',
    description: 'Verification command fixture',
    inputSchema: {},
    run: async (ctx, call) => {
      commandRoots.push(ctx.workingDirectory);
      expect(ctx.requiredWorkspaceRoot).toBe(ctx.workingDirectory);
      writeFileSync(join(ctx.workingDirectory, 'implementation.txt'), 'red-team experiment');
      return {
        callId: call.id,
        name: call.name,
        output: 'Boundary checks passed',
        isError: false,
        durationMs: 1,
      };
    },
  });
  f.internal.resolveIndependentRouting = (_model: string, _provider: string, domain: string) => ({
    model: domain === 'critic' ? 'critic' : 'specialist',
    provider: 'openai',
  });
  const reviewRoots: string[] = [];
  const criticRequests: StreamRequest[] = [];
  let reviewRound = 0;
  let specialistTurns = 0;
  const emitCall = function* (name: string, input: object): Generator<ProviderEvent> {
    const toolCallId = crypto.randomUUID();
    yield { type: 'tool_use_start', toolCallId, toolName: name };
    yield { type: 'tool_use_delta', toolCallId, toolInput: JSON.stringify(input) };
    yield { type: 'tool_use_stop', toolCallId };
  };
  (f.providers as any).executeWithRetry = mock(async function* (request: StreamRequest) {
    if (request.model === 'producer') {
      expect(request.systemPrompt).not.toContain('SYNTH_CRITIC_GUIDANCE');
      expect(request.systemPrompt).not.toContain('SYNTH_TEST_GUIDANCE');
      yield { type: 'content_delta', content: 'Caching avoids redundant computation.' };
      return;
    }
    reviewRoots.push(request.workingDirectory!);
    if (request.model === 'critic') {
      expect(request.systemPrompt).toContain('SYNTH_CRITIC_GUIDANCE');
      expect(request.systemPrompt).not.toContain('SYNTH_MANAGER_GUIDANCE');
      expect(request.systemPrompt).not.toContain('SYNTH_TEST_GUIDANCE');
      criticRequests.push(request);
    }
    if (request.model === 'specialist') {
      expect(request.systemPrompt).toContain('SYNTH_TEST_GUIDANCE');
      expect(request.systemPrompt).not.toContain('SYNTH_MANAGER_GUIDANCE');
      expect(request.systemPrompt).not.toContain('SYNTH_CRITIC_GUIDANCE');
      specialistTurns++;
      yield {
        type: 'content_delta',
        content: 'Inspected implementation and independently checked invalidation behavior.',
      };
      return;
    }
    if (reviewRound++ === 0) {
      yield* emitCall('bash', { command: 'verify' });
      return;
    }
    if (reviewRound === 2) {
      yield* emitCall('delegate_to_worker', { task: 'Verify cache invalidation', domain: 'test' });
      return;
    }
    if (reviewRound === 3) {
      yield* emitCall('manage_review_agents', { action: 'list' });
      return;
    }
    if (reviewRound === 4) {
      const receipt = request.messages
        .filter((message) => message.role === 'tool')
        .map((message) => JSON.parse(String(message.content)))
        .find((result) => result.name === 'delegate_to_worker');
      const child = JSON.parse(receipt.output);
      yield* emitCall('manage_review_agents', {
        action: 'message',
        agentId: child.agentId,
        message: 'Also inspect empty cache behavior',
      });
      return;
    }
    yield {
      type: 'content_delta',
      content: JSON.stringify({
        verdict: 'PASS',
        findings: [],
        checksReviewed: ['Actual response, verification command and specialist evidence'],
        unmetCriteria: [],
        skillReviews: [],
        verifierAssessment: {
          status: 'supported',
          evidence: 'Checks and direct inspection support the claims',
        },
      }),
    };
  });
  await reply(f);
  expect(commandRoots).toHaveLength(1);
  expect(commandRoots[0]).not.toBe(f.root);
  expect(readFileSync(join(f.root, 'implementation.txt'), 'utf8')).toBe('producer');
  expect(specialistTurns).toBe(2);
  expect(new Set(reviewRoots).size).toBe(2);
  expect(reviewRoots.every((root) => !existsSync(root))).toBe(true);
  expect(criticRequests[0]).toMatchObject({
    interactionMode: 'act',
    harnessRole: 'critic',
  });
  expect(criticRequests[0]?.permissionMode).not.toBe('plan');
  expect(
    f.events.some(
      (event) =>
        event.type === 'stream.tool_call' && event.payload.toolCall.name === 'critic_review',
    ),
  ).toBe(true);
  expect(
    f.events
      .filter((event) => event.type === 'stream.delta' && event.payload.agentId === 'kory-manager')
      .map((event) => event.payload.content),
  ).toEqual(['Caching avoids redundant computation.']);
});

test('a failing deterministic check cannot be overridden by a Critic PASS', async () => {
  const f = await fixture();
  writeFileSync(join(f.root, 'package.json'), JSON.stringify({ scripts: { test: 'exit 1' } }));
  f.tools.register({
    name: 'bash',
    description: '',
    inputSchema: {},
    run: async (_ctx, call) => ({
      callId: call.id,
      name: call.name,
      output: 'A regression failed',
      isError: true,
      durationMs: 1,
    }),
  });
  f.internal.resolveIndependentRouting = () => ({ model: 'critic', provider: 'openai' });
  const executeWithRetry = mock(async function* () {
    yield {
      type: 'content_delta',
      content: JSON.stringify({
        verdict: 'PASS',
        findings: [],
        checksReviewed: ['test'],
        unmetCriteria: [],
        skillReviews: [],
        verifierAssessment: { status: 'supported', evidence: 'Inspection' },
      }),
    };
  });
  (f.providers as any).executeWithRetry = executeWithRetry;
  const gate = await f.manager.runCriticGate(
    f.session.id,
    [{ role: 'assistant', content: 'Implemented cache' }],
    'openai:producer',
    'Implement cache',
    f.root,
    { provider: 'openai', model: 'producer' },
  );
  expect(gate.passed).toBe(false);
  expect(gate.feedback).toContain('Hard checks failed');
  expect(
    f.events.some(
      (event) =>
        event.type === 'stream.tool_result' &&
        event.payload.toolResult.name === 'bash' &&
        event.payload.toolResult.isError,
    ),
  ).toBe(true);
  expect(executeWithRetry).not.toHaveBeenCalled();
});

test('preserves Critic errors and partial output when the provider fails after streaming', async () => {
  const f = await fixture();
  f.internal.resolveIndependentRouting = () => ({ model: 'critic', provider: 'openai' });
  (f.providers as any).executeWithRetry = mock(async function* (request: StreamRequest) {
    if (request.model === 'critic') {
      yield { type: 'content_delta', content: '{"verdict":"PASS","findings":[]' };
      yield { type: 'error', error: 'upstream stream closed after response bytes' };
      return;
    }
    yield { type: 'content_delta', content: 'Producer response.' };
  });

  const result = await f.manager.runCriticGate(
    f.session.id,
    [{ role: 'assistant', content: 'Producer response.' }],
    'openai:producer',
    'Review producer response',
    f.root,
    { provider: 'openai', model: 'producer' },
  );

  // The only route keeps failing, so the gate retried it until the attempt
  // cap and reported the Critic as unavailable — with every attempt's
  // error and partial output preserved in its own tool_result.
  expect(result.passed).toBe(false);
  expect(result.skipped).toBe(true);
  expect(result.criticUnavailable).toBe(true);
  expect(result.feedback).toContain('Critic could not run');
  expect(result.feedback).toContain('upstream stream closed after response bytes');
  const toolResults = f.events.filter(
    (event) =>
      event.type === 'stream.tool_result' && event.payload.toolResult.name === 'critic_review',
  );
  expect(toolResults).toHaveLength(3);
  for (const toolResult of toolResults) {
    expect(toolResult.payload.toolResult.criticOutcome).toBe('run_failed_after_output');
    expect(toolResult.payload.toolResult.output).toContain('Partial critic output');
  }
});

test('stopping during review clears the streamed draft and leaves no unreviewed answer committed', async () => {
  const f = await fixture();
  const entered = deferred();
  const release = deferred();
  f.internal.runCriticGate = mock(async () => {
    entered.resolve();
    await release.promise;
    return { passed: true };
  });
  const turn = reply(f);
  await entered.promise;
  f.manager.abortManagerRun(f.session.id);
  release.resolve();
  await turn;
  expect(delivered(f)).toEqual(['A cache reuses previous results.']);
  expect(
    f.events.some(
      ({ type, payload }) => type === 'stream.clear_content' && payload.scope === 'final',
    ),
  ).toBe(true);
  expect(
    (await f.messages.getAll(f.session.id)).filter((message) => message.role === 'assistant'),
  ).toHaveLength(0);
});

test('a Critic named on the manager model runs instead of withholding the answer', async () => {
  const f = await autoFixture(['openai:producer']);
  const attempted: string[] = [];
  (f.providers as any).executeWithRetry = mock(async function* (request: StreamRequest) {
    attempted.push(request.model);
    yield { type: 'content_delta', content: PASS_REPORT };
  });
  const gate = await f.manager.runCriticGate(
    f.session.id,
    [{ role: 'assistant', content: 'Explained caching.' }],
    'openai:producer',
    'Explain caching',
    f.root,
    { provider: 'openai', model: 'producer' },
    undefined,
    { autoDecisionMade: true, criticModel: 'openai:producer' },
  );
  expect(gate.passed).toBe(true);
  expect(attempted).toEqual(['producer']);
});

test('critic routing notes tell the manager which recently failed routes to avoid', async () => {
  const { buildCriticRoutingNotes } = await import('../services/CriticService');
  const now = Date.now();
  const failed = new Map([
    ['openai:critic-a', { failedAt: now - 1000, error: 'Critic returned a\nmalformed report' }],
    ['openai:old', { failedAt: now - 60 * 60 * 1000, error: 'stale' }],
  ]);
  const notes = buildCriticRoutingNotes(failed, now) ?? '';
  expect(notes).toContain('openai:critic-a failed to run (Critic returned a malformed report)');
  expect(notes).toContain('Do not prioritize');
  expect(notes).not.toContain('openai:old');
  expect(buildCriticRoutingNotes(new Map(), now)).toBeUndefined();
  expect(buildCriticRoutingNotes(undefined, now)).toBeUndefined();
});
