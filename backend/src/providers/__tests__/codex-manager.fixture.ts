// Child of the offline manager and worker tests. No user profiles, external network,
// shared database or Bun module mocks participate in this test.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Elysia } from 'elysia';
import type { KoryphaiosConfig, StoredMessage } from '@koryphaios/shared';
import { localAuth } from '../../auth/local-auth';
import { buildLocalBearerToken } from '../../auth/local-route-auth';
import { setContext } from '../../context';
import { initCreditAccountant } from '../../credit-accountant';
import { getDb, initDb } from '../../db';
import { executeDeviceWorkbench, setDeviceWorkbenchHandler } from '../../devices/workbench';
import type { AgentThreadState, AgentThreadEntry } from '../../kory/agent-thread';
import { GoalDriveService } from '../../kory/goal-drive-service';
import { KoryManager } from '../../kory/manager';
import { MCPManager } from '../../mcp/client';
import { errorHandler } from '../../middleware/error-handling';
import { agentSettingsRoutes } from '../../routes/v1/agent-settings';
import { messageRoutes } from '../../routes/v1/messages';
import { mcpBridgeRoutes } from '../../routes/v1/mcp-bridge';
import { SessionRunCoordinator } from '../../runs/session-run-coordinator';
import { SessionRunStore, deriveSessionTurnCommandIdentity } from '../../runs/session-run-store';
import { initEnforcedSpendCapsTable } from '../../security/spend-caps-enforced';
import { TimeTravelService } from '../../services/timetravel';
import { agentSteeringStore } from '../../stores/agent-steering-store';
import { ChecklistStore } from '../../stores/checklist-store';
import { GoalStore } from '../../stores/goal-store';
import { MessageStore } from '../../stores/message-store';
import { SessionStore } from '../../stores/session-store';
import { TaskStore } from '../../stores/task-store';
import { ReadFileTool, ToolRegistry } from '../../tools';
import { initWSBroker } from '../../ws/broker';
import { WSManager } from '../../ws/ws-manager';
import { getKoryphaiosCodexHome } from '../cli-bridges';
import { CodexCliProvider } from '../codex-cli';
import { ProviderRegistry } from '../registry';
import { answer, toolRequest } from './codex-offline-fixture';

const scenario = process.argv[2];
const linked = scenario.startsWith('linked-');
const role = linked ? scenario.slice('linked-'.length) : scenario;
assert(role === 'manager' || role === 'worker');
const worker = role === 'worker';
const agentId = worker ? 'offline-worker' : 'kory-manager';
const root = homedir();
assert.equal(process.env.KORY_CODEX_OFFLINE_ROOT, root);
assert.equal(process.env.DATABASE_URL, join(root, 'db', 'test.db'));
assert.equal(process.env.KORYPHAIOS_DATA_DIR, join(root, 'data'));
const fakeCredential = 'only-valid-on-the-local-fixture';
const version = Bun.spawnSync(['codex', '--version']);
assert.equal(version.stdout.toString().trim(), 'codex-cli 0.174.0');
const workspace = join(root, 'workspace');
const profile = join(root, '.codex');
mkdirSync(workspace, { mode: 0o700 });
mkdirSync(profile, { mode: 0o700, recursive: true });
writeFileSync(join(profile, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: fakeCredential }), {
  mode: 0o600,
});

const marker = crypto.randomUUID();
writeFileSync(join(workspace, 'sample.txt'), marker);
const original = 'Summarize the ALPHA_139 outline.';
const correction = 'Focus on the BETA_472 section.';
const followup = 'Now expand GAMMA_301.';
const late = 'Handle DELTA_805 separately.';
const lateAnswer = 'Separate outline 382';
const initialAnswer = 'Uncorrected outline 423';
const correctedAnswer = 'Corrected outline 789';
const finalAnswer = 'Expanded outline 401';
const backlog = [
  ['queue-one', 'Review EPSILON_117.', 'First queued answer'],
  ['queue-two', 'Review ZETA_812.', 'Second queued answer'],
] as const;
const inputs: string[] = [];
const userInputs: string[] = [];
const modelRuns: (string | undefined)[] = [];
const executions: unknown[] = [];
const toolOutputs: unknown[] = [];
const catalogStatuses: number[] = [];
const releaseFirst = Promise.withResolvers<void>();
const releaseNext = Promise.withResolvers<void>();
const app = new Elysia()
  .onError(errorHandler)
  .use(messageRoutes)
  .use(agentSettingsRoutes)
  .use(mcpBridgeRoutes);
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/api/')) {
      if (path === '/api/v1/mcp-bridge/execute') {
        // The production route verifies the signature and consumes its nonce.
        // Exclude the local bearer fallback from this proof.
        const { sessionId, role, toolName, input } = await request.clone().json();
        const response = await app.handle(request);
        const { ok, isError, output } = await response.clone().json();
        executions.push({
          sessionId,
          role,
          toolName,
          input,
          success: response.status === 200 && ok && !isError && output.includes(marker),
          signed:
            request.headers.has('x-kory-bridge-signature') && !request.headers.has('authorization'),
        });
        return response;
      }
      const response = await app.handle(request);
      if (path === '/api/v1/mcp-bridge/catalog') catalogStatuses.push(response.status);
      return response;
    }
    if (
      request.method !== 'POST' ||
      path !== '/v1/responses' ||
      request.headers.get('authorization') !== 'Bearer ' + fakeCredential
    )
      return new Response('Unexpected fixture request', { status: 403 });
    const payload = (await request.json()) as {
      input: { type: string; role?: string; call_id?: string; output?: unknown }[];
    };
    const index = inputs.push(JSON.stringify(payload.input));
    // The manager also names the current task in its developer instructions.
    // Count actual user deliveries separately from that task description.
    userInputs.push(JSON.stringify(payload.input.filter((item) => item.role === 'user')));
    modelRuns.push(kory.activeAgentRun(sessionId, agentId) ?? undefined);
    if (index === 1) await releaseFirst.promise;
    if (index === 2) return toolRequest('kory__read_file', 'mcp__kory');
    if (index === 3)
      toolOutputs.push(
        ...payload.input
          .filter((item) => item.type === 'function_call_output' && item.call_id === 'call_sample')
          .map((item) => item.output),
      );
    if (index === 4) await releaseNext.promise;
    return answer(
      'resp_' + index,
      [
        initialAnswer,
        undefined,
        correctedAnswer,
        finalAnswer,
        lateAnswer,
        ...backlog.map((row) => row[2]),
      ][index - 1] ?? 'unexpected call',
    );
  },
});
process.env.KORY_BACKEND_URL = server.url.origin;
// The CLI supplies the model catalog. Avoid the optional network lookup
// for price and capability enrichment in the application process.
const localFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const target = new URL(input instanceof Request ? input.url : input);
  if (target.href === 'https://models.dev/api.json') return Response.json({});
  assert.equal(target.origin, server.url.origin);
  return localFetch(input, init);
}, localFetch);
// Both model/list and inference use the fixture, including the separate
// private home that the production provider creates for app-server turns.
for (const home of [profile, getKoryphaiosCodexHome(profile)]) {
  writeFileSync(
    join(home, 'config.toml'),
    [
      'model_provider = "fixture"',
      '[model_providers.fixture]',
      'name = "Local fixture"',
      'base_url = "' + server.url.origin + '/v1"',
      'experimental_bearer_token = "' + fakeCredential + '"',
      'wire_api = "responses"',
      'request_max_retries = 0',
      'stream_max_retries = 0',
      '[analytics]',
      'enabled = false',
    ].join('\n'),
    { mode: 0o600 },
  );
}
await initDb();
await initEnforcedSpendCapsTable();
initCreditAccountant(join(root, 'data'));
const config: KoryphaiosConfig = {
  providers: { codex: { name: 'codex', disabled: false } },
  agents: { manager: { model: 'auto' }, coder: { model: 'auto' }, task: { model: 'auto' } },
  enableCritic: false,
  dataDirectory: join(root, 'data'),
};
const providers = new ProviderRegistry(config);
const codex = providers.get('codex');
assert(codex instanceof CodexCliProvider);
const catalog = await codex.refreshModels();
assert(catalog.length, codex.getModelDiscoveryError());

const model = 'codex:' + catalog[0].id;
const sessions = new SessionStore();
const messages = new MessageStore();
const tasks = new TaskStore();
const tools = new ToolRegistry();
const readFile = new ReadFileTool();
const read = readFile.run.bind(readFile);
const bridgeCallers: unknown[] = [];
readFile.run = async (ctx, call) => {
  bridgeCallers.push([ctx.agentId, ctx.activeProvider, ctx.activeModel, ctx.activeAccountId]);
  return read(ctx, call);
};
tools.register(readFile);
const goals = new GoalStore();
const timeTravel = new TimeTravelService(workspace, messages);
const wsManager = new WSManager();
const stopBroker = initWSBroker(wsManager);
const runs = new SessionRunCoordinator(new SessionRunStore(), (id, event) =>
  wsManager.broadcastToSession(id, event),
);
const kory = new KoryManager(
  providers,
  tools,
  workspace,
  config,
  sessions,
  messages,
  tasks,
  timeTravel,
  runs,
);
setContext({
  config,
  kory,
  sessions,
  messages,
  tasks,
  providers,
  tools,
  goals,
  timeTravel,
  runs,
  wsManager,
  goalDriver: new GoalDriveService(goals, sessions, kory, wsManager),
  checklists: new ChecklistStore(),
  mcpManager: new MCPManager(workspace),
});
const sessionId = (await sessions.create(undefined, 'Offline Codex', undefined, workspace)).id;
if (worker) {
  // Direct follow-ups require an existing agent. Seed only the idle thread.
  // Kory owns run admission, tool context, steering and subsequent dispatch.
  const threads = (kory as unknown as { agentThreads: Map<string, AgentThreadState> }).agentThreads;
  threads.set(agentId, {
    sessionId,
    identity: {
      id: agentId,
      name: 'Offline worker',
      role: 'coder',
      model: catalog[0].id,
      provider: 'codex',
      domain: 'general',
      glowColor: '#000000',
    },
    kind: 'worker',
    status: 'idle',
    providerName: 'codex',
    modelId: catalog[0].id,
    systemPrompt: 'Offline worker instructions',
    promptManifestHash: 'fixture',
    taskContractHash: 'fixture',
    promptCache: undefined,
    toolRole: 'worker',
    fallbacks: [],
    maxTurns: 3,
    maxTokens: 2048,
    messages: [],
    threadEntries: [],
    ctx: {
      sessionId,
      workingDirectory: workspace,
      allowedPaths: [workspace],
      isSandboxed: true,
      signal: new AbortController().signal,
    },
    busy: false,
    updatedAt: Date.now(),
  });
}
const messagePath = worker ? '/api/agent/' + agentId + '/message' : '/api/messages';
const threadPath = '/api/agent/' + agentId + '/thread?sessionId=' + sessionId;
// Simulate an authorized linked desktop without a provider bundle. The owner
// resolves Codex from its own registry and supplies the request identity.
if (linked)
  setDeviceWorkbenchHandler((request) => {
    assert.equal(request.headers.get('X-Koryphaios-Session'), sessionId);
    return app.handle(request);
  });
const authorization = linked ? undefined : buildLocalBearerToken(localAuth.createSession(['*']));
async function requestOwner(path: string, body?: Record<string, unknown>) {
  const method = body ? 'POST' : 'GET';
  if (linked) {
    const response = await executeDeviceWorkbench(
      sessionId,
      { path, method, body, target: { kind: 'linked-device', sessionId } },
      () => {},
      'desktop',
    );
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body).data;
  }
  assert(authorization);
  const response = await fetch(server.url.origin + path, {
    method,
    headers: { Authorization: authorization, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  return result.data;
}
const liveEntries: AgentThreadEntry[] = [];
const errors: unknown[] = [];
const liveSteers: unknown[] = [];
wsManager.onSessionEvent(sessionId, (event) => {
  if (event.type === 'stream.steering') liveSteers.push(event.payload);
  if (event.type === 'agent.thread_message') {
    const message = event.payload as { agentId: string; entry: AgentThreadEntry };
    if (message.agentId === agentId) liveEntries.push(message.entry);
  }
  if (event.type === 'system.error') errors.push(event.payload);
});
async function submit(
  clientMessageId: string,
  content: string,
  expectedRunId?: string,
  action = expectedRunId ? 'steer' : 'send',
) {
  const data = await requestOwner(messagePath, {
    sessionId,
    clientMessageId,
    content,
    model,
    action,
    expectedRunId,
  });
  assert.equal(data.sessionId, sessionId);
  assert.equal(data.agentId, agentId);
  assert.equal(data.clientMessageId, clientMessageId);
  return { ...data, commandId: worker ? data.commandId : data.steeringCommandId };
}
async function until(description: string, done: () => boolean) {
  const deadline = Date.now() + 9000;
  while (!done()) {
    assert.deepEqual(errors, []);
    if (Date.now() > deadline)
      throw new Error(
        'Timed out waiting for ' + description + ' after ' + inputs.length + ' calls',
      );
    await Bun.sleep(10);
  }
}
async function complete(runId: string) {
  await until('run completion', () => {
    const command = runs.getSessionTurnCommandForRun(runId);
    assert(command);
    assert(!['failed', 'cancelled'].includes(command.status), JSON.stringify(command));
    return command.status === 'completed';
  });
}
async function reloadWorker(): Promise<AgentThreadEntry[]> {
  return requestOwner(threadPath);
}
async function reload(): Promise<StoredMessage[]> {
  return (await requestOwner(messagePath + '/' + sessionId)).messages;
}

function once(input: string, text: string) {
  assert.equal(input.split(text).length - 1, 1, 'Expected exactly one occurrence of ' + text);
}

async function verify() {
  const first = await submit('initial-turn', original);
  assert.equal(first.status, worker ? 'running' : 'processing');
  assert(first.runId);
  await until('initial sampling', () => inputs.length === 1);
  assert.equal(kory.activeAgentRun(sessionId, agentId), first.runId);
  once(userInputs[0], original);
  assert(!inputs[0].includes(correction));
  const steer = () => submit('steer-turn', correction, first.runId);
  const pending = steer();
  const accepted = getDb().query(
    'SELECT accepted_at FROM agent_steering_commands WHERE session_id=? AND agent_id=? AND accepted_at IS NOT NULL',
  );
  await Promise.race([
    until('native acceptance', () => !!accepted.get(sessionId, agentId)),
    pending.then((row) => assert.fail('Premature receipt ' + JSON.stringify(row))),
  ]);
  releaseFirst.resolve();
  const receipt = await pending;
  assert.equal(receipt.status, 'steered');
  assert.equal(receipt.delivery, 'delivered');
  assert(receipt.commandId);
  assert.equal((await steer()).commandId, receipt.commandId);
  if (worker)
    await until(
      'worker idle',
      () => !kory.activeAgentRun(sessionId, agentId) && !kory.isSessionRunning(sessionId),
    );
  else await complete(first.runId);
  assert.equal(inputs.length, 3);
  assert.deepEqual(modelRuns, [first.runId, first.runId, first.runId]);
  once(inputs[1], correction);
  once(inputs[2], correction);
  assert.deepEqual(executions, [
    {
      sessionId,
      role,
      toolName: 'read_file',
      input: { path: 'sample.txt' },
      signed: true,
      success: true,
    },
  ]);
  assert.deepEqual(bridgeCallers, [
    [agentId, 'codex', catalog[0].id, codex.config.activeAccountId],
  ]);
  assert.equal(toolOutputs.length, 1);
  once(JSON.stringify(toolOutputs), marker);
  if (worker) {
    const entries = await reloadWorker();
    assert.deepEqual(
      entries.map((row) => [row.role, row.content]),
      [
        ['user', original],
        ['user', correction],
        ['assistant', correctedAnswer],
      ],
    );
    assert.equal(entries[1].id, receipt.commandId);
    assert.deepEqual(liveEntries, entries);
  } else {
    const rows = await reload();
    assert.deepEqual(
      rows.map((row) => [row.role, row.content]),
      [
        ['user', original],
        ['assistant', correctedAnswer],
      ],
    );
    assert.equal(rows[1].id, runs.getSessionTurnCommandForRun(first.runId)?.responseMessageId);
    assert.deepEqual(
      rows[1].parts
        ?.filter((part) => part.kind === 'notice' && part.commandId === receipt.commandId)
        .map((part) => part.kind === 'notice' && part.text),
      ['You steered: ' + correction],
    );
    assert.deepEqual(liveSteers, [
      {
        agentId: 'kory-manager',
        commandId: receipt.commandId,
        messageId: rows[1].id,
        content: correction,
      },
    ]);
  }
  const next = await submit('next-turn', followup);
  assert(next.runId && next.runId !== first.runId);
  await until('next sampling', () => inputs.length === 4);
  assert.equal(kory.activeAgentRun(sessionId, agentId), next.runId);
  for (const [id, text] of backlog)
    assert.equal((await submit(id, text, undefined, 'queue')).status, 'queued');
  // The live run has changed since this client last observed the chat. A
  // stale steer must queue separately, without entering the current turn.
  const parked = await submit('stale-run', late, first.runId);
  assert.equal(parked.delivery, 'late');
  assert.equal(parked.status, 'queued');
  assert.equal(inputs.length, 4);
  const order = [late, ...backlog.map((row) => row[1])];
  assert.deepEqual(
    (await agentSteeringStore.list(sessionId, agentId))
      .filter((row) => row.status === 'queued')
      .map((row) => row.content),
    order,
  );
  for (const text of order) assert(!inputs[3].includes(text));
  releaseNext.resolve();
  once(userInputs[3], followup);
  const history = inputs[3];
  for (const text of [original, correction, correctedAnswer]) once(history, text);
  assert(history.indexOf(original) < history.indexOf(correction));
  assert(history.indexOf(correction) < history.indexOf(correctedAnswer));
  assert(history.indexOf(correctedAnswer) < history.lastIndexOf(followup));
  assert(!history.includes(initialAnswer));
  if (!worker) {
    await complete(next.runId);
    const { commandKey } = deriveSessionTurnCommandIdentity({
      sessionId,
      source: 'user',
      sourceCommandId: 'stale-run',
    });
    await until('stale steer admission', () => !!runs.getSessionTurnCommand(commandKey));
    const queued = runs.getSessionTurnCommand(commandKey)!;
    assert.notEqual(queued.runId, next.runId);
    await complete(queued.runId);
  }
  await until(
    'priority and ordinary queue drain',
    () =>
      inputs.length >= 7 &&
      !kory.activeAgentRun(sessionId, agentId) &&
      !kory.isSessionRunning(sessionId) &&
      !agentSteeringStore.snapshot(sessionId, agentId).commands.length,
  );
  assert.equal(inputs.length, 7);
  assert.equal(modelRuns[3], next.runId);
  assert(modelRuns.every(Boolean));
  assert.equal(new Set(modelRuns).size, 5);
  for (const [i, text] of order.entries()) {
    const input = inputs[4 + i];
    once(userInputs[4 + i], text);
    once(input, correction);
    for (const later of order.slice(i + 1)) assert(!input.includes(later));
  }
  // A new app-server thread carries system context in developerInstructions.
  // Sending it again inside the user's prompt wastes context and changes roles.
  for (const input of inputs)
    once(input, worker ? 'Offline worker instructions' : '## Immutable task contract');
  assert(catalogStatuses.length >= 5);
  assert(catalogStatuses.every((status) => status === 200));
  const saved = worker ? await reloadWorker() : await reload();
  assert.deepEqual(
    saved.map((row) => row.content),
    [
      original,
      ...(worker ? [correction] : []),
      correctedAnswer,
      followup,
      finalAnswer,
      late,
      lateAnswer,
      ...backlog.flatMap((row) => row.slice(1)),
    ],
  );
  if (worker) assert.deepEqual(liveEntries, saved);
  assert.equal(liveSteers.length, worker ? 0 : 1);
  assert.equal(executions.length, 1);
  assert.deepEqual(errors, []);
}
try {
  await verify();
  console.log('Codex steering verified via ' + scenario);
} finally {
  if (linked) setDeviceWorkbenchHandler(undefined);
  releaseFirst.resolve();
  releaseNext.resolve();
  await kory.shutdown();
  stopBroker();
  wsManager.shutdown();
  server.stop(true);
}
process.exit(0);
