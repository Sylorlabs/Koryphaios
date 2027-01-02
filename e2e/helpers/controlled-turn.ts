import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { ApiClient } from './api';

type ChatInput = {
  model: string;
  messages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
  tools?: Array<{ function?: { name?: string } }>;
};
export type ScriptedAnswer = { text: string } | { tool: string; input: Record<string, unknown> };
export type ModelVisit = {
  latest: string;
  history: string[];
  results: Array<{ id?: string; content: string }>;
  tools: string[];
  signal: AbortSignal;
};

// Only the model is simulated. A request enters this server after the regular
// picker, admission, prompt builder, tool catalog and OpenAI adapter have run.
export async function controlledTurnProvider(
  api: ApiClient,
  respond: (visit: ModelVisit, index: number) => Promise<ScriptedAnswer> | ScriptedAnswer,
) {
  const visits: ModelVisit[] = [];
  const errors: string[] = [];
  const model = 'delivery-fixture';
  let serial = 0;
  const reply = (res: ServerResponse, answer: ScriptedAnswer) => {
    if (res.destroyed) return;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const id = 'chatcmpl-kory' + ++serial;
    const send = (delta: unknown, finish_reason: string | null = null) =>
      res.write(
        'data: ' +
          JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created: 1,
            model,
            choices: [{ delta, index: 0, finish_reason }],
          }) +
          '\n\n',
      );
    send({ role: 'assistant' });
    if ('tool' in answer) {
      send({
        tool_calls: [
          {
            index: 0,
            id: 'fixture_tool_' + serial,
            type: 'function',
            function: { name: answer.tool, arguments: JSON.stringify(answer.input) },
          },
        ],
      });
      send({}, 'tool_calls');
    } else {
      send({ content: answer.text });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  };
  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url?.startsWith('/v1/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: model, object: 'model', owned_by: 'kory-test', context_length: 131072 }],
          }),
        );
        return;
      }
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString()) as ChatInput;
      if (body.model !== model) throw Error('Wrong model');
      const text = (value: unknown) =>
        typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
      if (
        body.messages.some(
          (m) => m.role === 'system' && text(m.content).includes('You generate short chat titles'),
        )
      ) {
        reply(res, { text: 'Delivery fixture task' });
        return;
      }
      const history = body.messages.filter((m) => m.role === 'user').map((m) => text(m.content));
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const visit = {
        latest: history.at(-1) ?? '',
        history,
        signal: controller.signal,
        results: body.messages
          .filter((m) => m.role === 'tool')
          .map((m) => ({ id: m.tool_call_id, content: text(m.content) })),
        tools: (body.tools ?? []).map((t) => t.function?.name ?? ''),
      };
      visits.push(visit);
      reply(res, await respond(visit, visits.length - 1));
    } catch (e) {
      if (!res.destroyed) {
        errors.push(e instanceof Error ? e.message : 'failed');
        res.writeHead(500).end();
      }
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('No fixture endpoint');
  try {
    const response = await api.postJson<{ data: { id: string } }>('/api/providers/custom', {
      label: 'Turn delivery ' + randomUUID().slice(0, 8),
      baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
      kind: 'openai',
    });
    const provider = response.data.id;
    return {
      provider,
      model: provider + ':' + model,
      visits,
      errors,
      async close() {
        try {
          await api.delete('/api/providers/custom/' + provider).catch(() => undefined);
        } finally {
          server.closeAllConnections();
          server.close();
        }
      },
    };
  } catch (error) {
    server.closeAllConnections();
    server.close();
    throw error;
  }
}
