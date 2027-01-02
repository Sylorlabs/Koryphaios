import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Content } from '@google/genai';
import type { KoryphaiosConfig } from '@koryphaios/shared';
import { KoryManager } from '../../kory/manager';
import { SessionStore } from '../../stores/session-store';
import { MessageStore } from '../../stores/message-store';
import { ToolRegistry } from '../../tools';
import { ReadFileTool } from '../../tools/files';
import { GoogleProvider } from '../google';
import type { ProviderRegistry } from '../registry';
import type { StreamRequest } from '../types';

const signature = 'U0lHTkVE';
const calls = [
  {
    functionCall: { name: 'read_file', args: { path: 'a.txt' }, id: 'first' },
    thoughtSignature: signature,
  },
  { functionCall: { name: 'read_file', args: { path: 'b.txt' } } },
];

// Drive both Kory loops and Google's installed SDK. Only the model transport
// is scripted, so real tool output, history projection and wire encoding run.
test.each(['manager', 'worker'])(
  '%s returns signed Gemini calls with both read_file results',
  async (role) => {
    const root = mkdtempSync(join(tmpdir(), 'google-tool-loop-'));
    const originalFetch = globalThis.fetch;
    const requests: Content[][] = [];
    globalThis.fetch = (async (url, init) => {
      if (!String(url).startsWith('https://gemini-fixture.test/'))
        throw new Error('Unexpected network request');
      requests.push(JSON.parse(String(init?.body)).contents);
      const chunks =
        requests.length === 1
          ? [
              { content: { role: 'model', parts: [calls[0]] } },
              { content: { role: 'model', parts: [calls[1]] }, finishReason: 'STOP' },
            ]
          : [
              {
                content: { role: 'model', parts: [{ text: 'Both files read.' }] },
                finishReason: 'STOP',
              },
            ];
      return new Response(
        chunks
          .map((candidate) => 'data: ' + JSON.stringify({ candidates: [candidate] }) + '\r\n\r\n')
          .join(''),
        {
          headers: { 'content-type': 'text/event-stream' },
        },
      );
    }) as typeof fetch;
    let manager: KoryManager | undefined;
    try {
      writeFileSync(join(root, 'a.txt'), 'alpha fixture');
      writeFileSync(join(root, 'b.txt'), 'beta fixture');
      const sessions = new SessionStore();
      const messages = new MessageStore();
      const session = await sessions.create('local-user', 'Google tools', undefined, root);
      await sessions.update(session.id, {
        agentOverrides: { criticMode: 'off', agentExecutionMode: 'single' },
      });
      const provider = new GoogleProvider({
        name: 'google',
        disabled: false,
        apiKey: 'test-only',
        baseUrl: 'https://gemini-fixture.test',
      });
      provider.listModels = () => [];
      provider.isAvailable = () => true;
      const providers = {
        resolveProvider: async () => provider,
        getAvailable: () => [provider],
        getStatus: () => [],
        getConfigs: () => ({}),
        get: () => undefined,
        isQuotaError: () => false,
        executeWithRetry: (request: StreamRequest) => provider.streamResponse(request),
      } as unknown as ProviderRegistry;
      const tools = new ToolRegistry();
      tools.register(new ReadFileTool());
      manager = new KoryManager(providers, tools, root, {} as KoryphaiosConfig, sessions, messages);
      const internal = manager as any;
      const model = 'gemini-test';
      manager.resolveActiveRouting = () => ({ model, provider: provider.name });
      internal.resolveSessionWorkingDirectory = async () => root;
      internal.events.emit = () => {};
      const prompt = 'Inspect both files';
      if (role === 'manager') {
        const admission = await manager.reserveSessionTurn(session.id, 'user_turn');
        await manager.dispatchAdmittedTask(admission!, {
          userMessage: prompt,
          preferredModel: 'google:' + model,
          interactionMode: 'act',
        });
        const stored = await messages.getContextMessages(session.id);
        expect(stored.find((message) => message.role === 'assistant')?.content).toBe(
          'Both files read.',
        );
        expect(JSON.stringify(stored)).not.toContain(signature);
      } else {
        const thread = {
          sessionId: session.id,
          identity: { id: 'agent' },
          toolRole: role,
          modelId: model,
          systemPrompt: 'Test',
          messages: [{ role: 'user', content: prompt }],
          threadEntries: [],
          ctx: { workingDirectory: root, sessionId: session.id, agentId: 'agent' },
          maxTokens: 100,
        };
        expect(await internal.processAgentThreadTurn(thread, provider)).toBe(true);
        expect(await internal.processAgentThreadTurn(thread, provider)).toBe(false);
        expect(thread.messages.at(-1)?.content).toBe('Both files read.');
        expect(JSON.stringify(thread.messages)).not.toContain(signature);
      }
      expect(requests).toHaveLength(2);
      const [modelTurn, results] = requests[1].slice(-2);
      expect(modelTurn).toEqual({ role: 'model', parts: calls });
      expect(results).toEqual({
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'read_file',
              id: 'first',
              response: { output: expect.stringContaining('alpha fixture') },
            },
          },
          {
            functionResponse: {
              name: 'read_file',
              response: { output: expect.stringContaining('beta fixture') },
            },
          },
        ],
      });
    } finally {
      globalThis.fetch = originalFetch;
      await manager?.shutdown();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
