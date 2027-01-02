import { beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KoryphaiosConfig } from '@koryphaios/shared';
import { initDb } from '../../db';
import type { ProviderRegistry } from '../../providers';
import { createGenericModel, registerLiveModelResolver } from '../../providers/models';
import type { ProviderEvent, StreamRequest } from '../../providers/types';
import { SessionRunCoordinator } from '../../runs/session-run-coordinator';
import { SessionRunStore } from '../../runs/session-run-store';
import { discardTree } from '../../runtime/discard-tree';
import { canonicalizePath, isWindows } from '../../runtime/platform';
import { MessageStore } from '../../stores/message-store';
import { SessionStore } from '../../stores/session-store';
import {
  BashTool,
  ListAgentMessagesTool,
  ListSessionsTool,
  SendAgentMessageTool,
  ToolRegistry,
} from '../../tools';
import { configureSessionsDirectory, resetSessionsDirectory } from '../../tools/sessions-directory';
import { KoryManager } from '../manager';
import { configureAgentMail, resetAgentMail } from '../services/agent-mail-service';

beforeAll(async () => {
  await initDb();
});

function* tool(name: string, input: Record<string, unknown>): Generator<ProviderEvent> {
  const toolCallId = crypto.randomUUID();
  yield { type: 'tool_use_start', toolCallId, toolName: name };
  yield { type: 'tool_use_delta', toolCallId, toolInput: JSON.stringify(input) };
  yield { type: 'tool_use_stop', toolCallId };
}

function lastResult(request: StreamRequest) {
  const message = request.messages.at(-1);
  if (message?.role !== 'tool' || typeof message.content !== 'string')
    throw new Error('Missing tool receipt');
  const receipt = JSON.parse(message.content);
  expect(receipt.isError).toBe(false);
  expect(receipt.callId).toBe(message.tool_call_id);
  return receipt.output as string;
}

const directory = () => tool('list_sessions', { scope: 'this_project' });

// Only inference is scripted. Both real turns go through admission, persisted
// history, the tool registry, mail policy and the provider steering channel.
for (const native of [true, false]) {
  test(
    'project peers coordinate during active turns via ' +
      (native ? 'native steering' : 'next request'),
    async () => {
      const root = canonicalizePath(mkdtempSync(join(tmpdir(), 'kory-team-')));
      const build = native && !isWindows();
      if (build) {
        mkdirSync(join(root, 'dist'));
        writeFileSync(
          join(root, 'package.json'),
          JSON.stringify({ scripts: { build: 'bun compile.js' } }),
        );
        writeFileSync(
          join(root, 'compile.js'),
          "import {appendFileSync} from 'node:fs'; appendFileSync('dist/count', '1'); await Bun.sleep(250); console.log('leader-only log')",
        );
      }
      const rebuild = () => tool('bash', { command: 'bun run build', shareBuild: true });
      const sessions = new SessionStore();
      const messages = new MessageStore();
      const receiver = await sessions.create('local-user', 'API consumer', undefined, root);
      const sender = await sessions.create('local-user', 'Library owner', undefined, root);
      await sessions.create('local-user', 'Unrelated project', undefined, root + '-other');
      for (const chat of [receiver, sender]) {
        await sessions.update(chat.id, {
          agentOverrides: {
            permissionMode: 'yolo',
            criticMode: 'off',
            agentExecutionMode: 'single',
          },
        });
      }

      const waiting = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const consumer: StreamRequest[] = [];
      const library: StreamRequest[] = [];
      const nudges: string[] = [];
      let activeDuringNotice = false;
      const finding = 'The v2 schema removed legacy_id. Check the migration.';
      const provider = { name: 'openai', config: {} };
      const providers = {
        resolveProvider: async () => provider,
        getAvailable: () => [provider],
        getStatus: () => [],
        getConfigs: () => ({}),
        get: () => undefined,
        isQuotaError: () => false,
        executeWithRetry: async function* (req: StreamRequest): AsyncGenerator<ProviderEvent> {
          if (req.sessionId === receiver.id) {
            consumer.push(req);
            if (consumer.length === 1) {
              yield { type: 'usage_update', tokensIn: 1500, tokensOut: 36 };
              yield* directory();
              return;
            }
            if (consumer.length === 2) {
              if (native)
                req.onSteeringReady?.({
                  steer: async ({ text }) => {
                    nudges.push(text);
                    return 'delivered';
                  },
                });
              waiting.resolve();
              await resume.promise;
              req.onSteeringReady?.(null);
              yield* build ? rebuild() : directory();
              return;
            }
            if (consumer.length === 3) {
              const id = req.systemPrompt
                .split('\n')
                .find((line) => line.includes(finding))
                ?.match(/"id":"([^"]+)"/)?.[1];
              if (id) {
                yield* tool('list_agent_messages', { acknowledge: id });
                return;
              }
            }
            yield { type: 'content_delta', content: 'Consumer verified.' };
          } else if (req.sessionId === sender.id) {
            library.push(req);
            if (library.length === 1) yield* directory();
            else if (library.length === 2)
              yield* tool('send_agent_message', {
                projectNotice: 'invalidation',
                subject: 'Schema change',
                body: finding,
              });
            else if (library.length === 3) {
              activeDuringNotice = kory.isSessionRunning(receiver.id) && consumer.length === 2;
              resume.resolve();
              if (build) yield* rebuild();
              else yield { type: 'content_delta', content: 'Migration verified.' };
            } else yield { type: 'content_delta', content: 'Migration verified.' };
          } else throw new Error('Unexpected provider call');
        },
      } as unknown as ProviderRegistry;
      const tools = new ToolRegistry();
      tools.register(new ListSessionsTool());
      if (build) tools.register(new BashTool());
      tools.register(new SendAgentMessageTool());
      tools.register(new ListAgentMessagesTool());
      const kory = new KoryManager(
        providers,
        tools,
        root,
        {} as KoryphaiosConfig,
        sessions,
        messages,
        undefined,
        undefined,
        new SessionRunCoordinator(new SessionRunStore(), () => undefined),
      );
      kory.resolveActiveRouting = (preferred = 'openai:gpt-4o') => ({
        model: preferred.split(':').at(-1)!,
        provider: 'openai',
      });
      registerLiveModelResolver((id, provider) =>
        id === 'gpt-4o' && provider === 'openai'
          ? { ...createGenericModel(id, provider), contextWindow: 128_000, contextVerified: true }
          : undefined,
      );
      configureSessionsDirectory({ kory, sessions, messages });
      configureAgentMail({ kory, sessions });
      const run = async (sessionId: string, userMessage: string) => {
        const turn = await kory.startSessionTurn({
          sessionId,
          userMessage,
          source: 'user',
          sourceCommandId: crypto.randomUUID(),
          preferredModel: 'openai:gpt-4o',
          contextWindow: 65536,
          interactionMode: 'act',
        });
        if (turn.accepted !== true) throw new Error('Turn rejected');
        return turn.completion;
      };
      const active = run(receiver.id, 'Check consumer compatibility.');
      try {
        await Promise.race([
          waiting.promise,
          active.then((result) => {
            throw new Error('Receiver exited early ' + JSON.stringify(result));
          }),
        ]);
        const sent = await run(sender.id, 'Review migration.');
        expect(sent.status).toBe('completed');
        expect(activeDuringNotice).toBe(true);
        expect(nudges).toHaveLength(native ? 1 : 0);
        if (native) expect(nudges[0]).toContain(finding);
        expect((await active).status).toBe('completed');
        expect(consumer[2].systemPrompt).toContain(finding);
        expect(consumer[3].systemPrompt).not.toContain(finding);
        expect(consumer).toHaveLength(4);
        if (build) {
          const results = [lastResult(consumer[2]), lastResult(library[3])];
          expect(
            results.filter((output) => output.includes('leader-only log')),
            JSON.stringify(results),
          ).toHaveLength(1);
          expect(results.filter((output) => output.includes('Joined an identical'))).toHaveLength(
            1,
          );
          expect(readFileSync(join(root, 'dist/count'), 'utf8')).toBe('1');
        }
        expect(library).toHaveLength(build ? 4 : 3);
        expect(consumer[0].systemPrompt).toContain('Library owner');
        for (const roster of [library[0].systemPrompt, lastResult(library[1])]) {
          expect(roster).not.toContain('Unrelated project');
          const lines = roster.split('\n');
          const peer = lines.findIndex(
            (line) =>
              line.startsWith('{') && line.includes(receiver.id) && line.includes('API consumer'),
          );
          expect(peer).toBeGreaterThanOrEqual(0);
          expect(JSON.parse(lines[peer + 1])).toMatchObject({
            name: 'Kory',
            role: 'manager',
            state: 'busy',
            provider: 'openai',
            model: 'gpt-4o',
            context: { used: expect.any(Number), max: 65_536, estimated: true },
          });
        }
        expect(lastResult(library[2])).toContain(receiver.id);
        expect(lastResult(consumer[3])).toContain(finding);
        const history = await messages.getContextMessages(receiver.id);
        expect(history.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
          'Check consumer compatibility.',
        ]);
      } finally {
        resume.resolve();
        await Promise.allSettled([active]);
        registerLiveModelResolver(() => undefined);
        resetAgentMail();
        resetSessionsDirectory();
        await kory.shutdown();
        discardTree(root);
      }
    },
  );
}
