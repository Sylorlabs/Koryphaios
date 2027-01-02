import { Elysia } from 'elysia';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { KoryphaiosConfig } from '@koryphaios/shared';
import { setContext } from '../../src/context';
import { stageDeviceProviders } from '../../src/devices/provider-bundle';
import { executeDeviceWorkbench, setDeviceWorkbenchHandler } from '../../src/devices/workbench';
import type { AgentThreadState } from '../../src/kory/agent-thread';
import { KoryManager } from '../../src/kory/manager';
import {
  currentProviderExecutionScope,
  withProviderExecutionScope,
} from '../../src/providers/execution-scope';
import { registerLiveModelResolver } from '../../src/providers/models';
import type { ProviderRegistry } from '../../src/providers/registry';
import type { ProviderEvent, StreamRequest } from '../../src/providers/types';
import { agentSettingsRoutes } from '../../src/routes/v1/agent-settings';
import { messageRoutes } from '../../src/routes/v1/messages';
import { SessionRunCoordinator } from '../../src/runs/session-run-coordinator';
import { SessionRunStore } from '../../src/runs/session-run-store';
import { agentSteeringStore } from '../../src/stores/agent-steering-store';
import { MessageStore } from '../../src/stores/message-store';
import { SessionStore } from '../../src/stores/session-store';
import { ReadFileTool, ToolRegistry } from '../../src/tools';
import { Endpoint, type FixtureServer } from './http';
import { check, eventName, observe, roles, type Route } from './report';

const model = 'gpt-4o';

// The workbench uses the owner's production routes and durable admission.
// Only the peer, registry selection, model responses and (for one scenario)
// provider's steer handle are scripted. No installed device is contacted.
class LinkedEndpoint extends Endpoint {
  constructor(
    readonly marker: string,
    readonly useTool: boolean,
  ) {
    super();
  }
  readonly commands: string[] = [];
  override async answer(request: Request) {
    if (!new URL(request.url).pathname.endsWith('/chat/completions')) return super.answer(request);
    const { messages, tools, model: requested } = await request.json();
    const letter = messages.filter((m: { role: string }) => m.role === 'user').at(-1)?.content;
    const last = JSON.stringify(letter)
      ?.match(/probe-([A-D])/g)
      ?.at(-1)
      ?.slice(-1);
    check(requested === model && last, 'Wrong model or missing linked command');
    this.commands.push(last);
    const call = this.useTool && this.commands.length === 1;
    if (call)
      check(
        tools?.some((tool: { function: { name: string } }) => tool.function.name === 'read_file'),
        'Owner did not offer read_file',
      );
    if (this.useTool && !call)
      check(
        messages.some(
          (m: { role: string; content: string; tool_call_id: string }) =>
            m.role === 'tool' &&
            m.tool_call_id === 'read' &&
            JSON.stringify(m.content).includes(this.marker),
        ),
        'Missing linked file result',
      );
    const delta = call
      ? {
          tool_calls: [
            {
              index: 0,
              id: 'read',
              type: 'function',
              function: { name: 'read_file', arguments: '{"path":"fixture.txt"}' },
            },
          ],
        }
      : { content: this.marker + '-' + last };
    const frames = [
      { choices: [{ index: 0, delta }] },
      {
        choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      },
    ];
    return new Response(
      frames.map((f) => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
  }
}

export async function runLinked(routes: Route[], server: FixtureServer, scratch: string) {
  const route: Route = {
    name: 'linked-chat',
    adapter: 'Device workbench',
    transport: 'Owner RPC',
    offlineTransport: 'loopback via baseUrl',
    results: [],
  };
  routes.push(route);
  const app = new Elysia().use(messageRoutes).use(agentSettingsRoutes);
  const sessions = new SessionStore();
  const messages = new MessageStore();
  for (const layer of ['simulation', 'offline'] as const)
    for (const role of roles)
      for (const scenario of ['generation', 'tools', 'priority-queue', 'native-steer']) {
        if (layer === 'offline' && scenario === 'native-steer') continue;
        await observe(route, layer, role, scenario, async (trace) => {
          const root = mkdtempSync(join(scratch, 'linked-'));
          const session = await sessions.create('local-user', 'Fixture', undefined, root);
          const sessionId = session.id;
          const agentId = role === 'manager' ? 'kory-manager' : 'worker-1';
          await sessions.update(sessionId, {
            agentOverrides: {
              permissionMode: 'guarded',
              criticMode: 'off',
              agentExecutionMode: 'single',
            },
          });
          const endpoint = new LinkedEndpoint(crypto.randomUUID(), scenario === 'tools');
          writeFileSync(join(root, 'fixture.txt'), endpoint.marker);
          await server(endpoint, layer === 'offline', async (origin) => {
            const staged = stageDeviceProviders(
              {
                version: 1,
                providers: [
                  {
                    config: {
                      name: 'openai',
                      kind: 'openai',
                      baseUrl: (origin ?? 'https://fixture.invalid') + '/v1',
                      apiKey: 'synthetic',
                    },
                    models: [
                      {
                        name: model,
                        id: model,
                        contextWindow: 128000,
                        contextVerified: true,
                        maxOutputTokens: 8192,
                        functionCall: true,
                      },
                    ],
                  },
                ],
              },
              sessionId,
              () => {},
            );
            const adapter = staged.scope.providers.get('openai')!;
            const release = Promise.withResolvers<void>();
            let held = false;
            const deliveries: string[] = [];
            const providers = {
              resolveProvider: async () => adapter,
              getAvailable: () => [adapter],
              getStatus: () => [],
              getConfigs: () => ({}),
              get: () => adapter,
              isQuotaError: () => false,
              async *executeWithRetry(req: StreamRequest): AsyncGenerator<ProviderEvent> {
                check(
                  req.harnessRole === role &&
                    req.sessionId === sessionId &&
                    currentProviderExecutionScope() === staged.scope,
                  'Lost linked provider scope or role',
                );
                trace.push('owner-' + role);
                try {
                  for await (const event of adapter.streamResponse(req)) {
                    trace.push(eventName(event));
                    yield event;
                    if (
                      !held &&
                      event.type === 'content_delta' &&
                      ['priority-queue', 'native-steer'].includes(scenario)
                    ) {
                      if (scenario === 'native-steer')
                        req.onSteeringReady?.({
                          steer: async (command) => {
                            deliveries.push(command.text);
                            command.onAccepted?.();
                            command.onDelivered?.();
                            return 'delivered';
                          },
                        });
                      held = true;
                      await release.promise;
                    }
                  }
                } finally {
                  req.onSteeringReady?.(null);
                }
              },
            } as unknown as ProviderRegistry;
            const tools = new ToolRegistry();
            tools.register(new ReadFileTool());
            const runs = new SessionRunCoordinator(new SessionRunStore(), () => {});
            const kory = new KoryManager(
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
            kory.resolveActiveRouting = () => ({ provider: 'openai', model });
            registerLiveModelResolver((id, name) =>
              name === 'openai' && id === model ? adapter.listModels()[0] : undefined,
            );
            setContext({
              kory,
              sessions,
              messages,
              runs,
              providers,
              tools,
              wsManager: { broadcast: () => {}, broadcastToSession: () => {} },
            } as never);
            setDeviceWorkbenchHandler((req) => app.handle(req));
            // Seed only an existing, idle worker. The actual follow-up must
            // acquire a new owner SessionRun and its own tool context.
            if (role === 'worker') {
              const threads = (kory as unknown as { agentThreads: Map<string, AgentThreadState> })
                .agentThreads;
              threads.set(agentId, {
                sessionId,
                identity: {
                  id: agentId,
                  name: 'Fixture worker',
                  role: 'coder',
                  model,
                  provider: 'openai',
                  domain: 'general',
                  glowColor: '#000000',
                },
                kind: 'worker',
                status: 'idle',
                providerName: 'openai',
                modelId: model,
                systemPrompt: 'Fixture',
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
                  workingDirectory: root,
                  allowedPaths: [root],
                  isSandboxed: true,
                  signal: new AbortController().signal,
                },
                busy: false,
                updatedAt: Date.now(),
              });
            }
            const send = async (letter: string, action = 'send', expectedRunId?: string) => {
              const clientMessageId = crypto.randomUUID();
              const response = await withProviderExecutionScope(staged.scope, () =>
                executeDeviceWorkbench(
                  sessionId,
                  {
                    path:
                      role === 'manager' ? '/api/messages' : '/api/agent/' + agentId + '/message',
                    method: 'POST',
                    body: {
                      sessionId,
                      action,
                      content: 'probe-' + letter,
                      model: 'openai:' + model,
                      clientMessageId,
                      expectedRunId,
                    },
                  },
                  staged.scope.assertActive,
                ),
              );
              check(response.status === 200, 'Owner rejected linked command');
              const { ok, data } = JSON.parse(response.body);
              check(
                ok &&
                  data.sessionId === sessionId &&
                  data.agentId === agentId &&
                  data.clientMessageId === clientMessageId,
                'Wrong linked receipt',
              );
              trace.push('accepted-' + letter);
              return data;
            };
            const waitFor = async (predicate: () => boolean, reason: string) => {
              const deadline = Date.now() + 4000;
              while (!predicate() && Date.now() < deadline) await Bun.sleep(10);
              check(predicate(), reason);
            };
            try {
              const initial = await send('A');
              const queue = scenario === 'priority-queue';
              if (queue || scenario === 'native-steer') {
                await waitFor(() => held, 'Owner did not reach active stream');
                check(
                  initial.runId && initial.runId === kory.activeAgentRun(sessionId, agentId),
                  'Wrong active owner run',
                );
                if (queue)
                  for (const letter of ['B', 'C'])
                    check(
                      (await send(letter, 'queue')).status === 'queued',
                      'Linked send did not queue',
                    );
                const receipt = await send('D', 'steer', initial.runId);
                check(
                  receipt.delivery === (queue ? 'unsupported' : 'delivered') &&
                    receipt.status === (queue ? 'queued' : 'steered'),
                  'Wrong linked steering receipt',
                );
                check(
                  deliveries.join() === (queue ? '' : 'probe-D'),
                  'Wrong or duplicate native correction',
                );
                trace.push(queue ? 'fallback-D' : 'delivered-D');
                release.resolve();
              }
              const expected = queue ? 'ADBC' : scenario === 'tools' ? 'AA' : 'A';
              await waitFor(
                () =>
                  endpoint.commands.length >= expected.length &&
                  !kory.isSessionRunning(sessionId) &&
                  !kory.activeAgentRun(sessionId, agentId),
                'Linked turns did not settle',
              );
              check(
                endpoint.commands.join('') === expected &&
                  !(await agentSteeringStore.list(sessionId, agentId)).length,
                'Wrong owner dispatch or queue did not drain',
              );
              const rows =
                role === 'manager'
                  ? await messages.getAll(sessionId)
                  : kory.getAgentThreadEntries(sessionId, agentId);
              const answers = rows
                .filter((row) => row.role === 'assistant' && row.content)
                .map((row) => row.content);
              check(
                answers.join() ===
                  [...(queue ? 'ADBC' : 'A')]
                    .map((letter) => endpoint.marker + '-' + letter)
                    .join(),
                'Lost or repeated linked answers',
              );
              trace.push('owner-answers');
            } finally {
              release.resolve();
              await kory.shutdown();
              staged.cleanup();
              setDeviceWorkbenchHandler(undefined);
              registerLiveModelResolver(() => undefined);
            }
          });
        });
      }
}
