import {
  toolContinuation,
  type Provider,
  type ProviderEvent,
  type StreamRequest,
} from '../../src/providers/types';
import { agentSteeringStore as queue } from '../../src/stores/agent-steering-store';
import { check, eventName, observe, roles, type Route, type Layer } from './report';
import {
  verifyGemini,
  Endpoint,
  pinnedHosts,
  marker,
  modelFor,
  toolName,
  type FixtureServer,
} from './http';
import { createProviderInstance } from '../../src/providers/provider-factory';

export type ChatRole = (typeof roles)[number];
export function request(
  role: ChatRole,
  model: string,
  letter: string,
  sessionId: string,
): StreamRequest {
  return {
    harnessRole: role,
    model,
    sessionId,
    workingDirectory: process.cwd(),
    permissionMode: 'guarded',
    systemPrompt: 'Synthetic test',
    messages: [{ role: 'user', content: 'probe-' + letter }],
    signal: AbortSignal.timeout(8000),
  };
}

export async function managedTextExchange(provider: Provider, req: StreamRequest, trace: string[]) {
  const name = `evidence_${req.harnessRole}_probe`;
  const inputSchema = {
    type: 'object',
    properties: { step: { type: 'integer' } },
    required: ['step'],
  };
  req.tools = [name, 'unavailable_tool'].map((name) => ({
    name,
    description: 'Fixture',
    inputSchema,
  }));
  req.allowedToolNames = [name];
  const events = await Array.fromAsync(provider.streamResponse(req));
  trace.push(...events.map(eventName));
  finished(events, '');
  const calls = events.filter((e) => e.type.startsWith('tool_use_'));
  const id = calls[0]?.toolCallId;
  check(
    id &&
      calls.map(eventName).join() === 'tool_use_start,tool_use_delta,tool_use_stop' &&
      calls.every((e) => e.toolName === name && e.toolCallId === id) &&
      calls.slice(1).every((e) => JSON.parse(e.toolInput ?? '{}').step === 1) &&
      events.at(-1)?.finishReason === 'tool_use' &&
      !events.some((e) => e.type === 'tool_executed'),
    'Invalid managed tool request',
  );
  req.messages.push(
    { role: 'assistant', content: '', tool_calls: [{ id, name, input: { step: 1 } }] },
    { role: 'tool', tool_call_id: id, content: 'returned-value' },
  );
  const result = await Array.fromAsync(provider.streamResponse(req));
  trace.push(...result.map(eventName));
  finished(result);
  check(!result.some((e) => e.type.startsWith('tool_use_')), 'Repeated managed tool request');
}

export function finished(events: ProviderEvent[], expected = marker) {
  check(!events.some((e) => e.type === 'error'), 'Provider returned an error');
  check(events.filter((e) => e.type === 'complete').length === 1, 'Expected one completion');
  check(
    events
      .filter((e) => e.type === 'content_delta')
      .map((e) => e.content)
      .join('') === expected,
    'Incorrect or repeated content',
  );
}

// Drive storage and real adapter input together. The fixture is the caller,
// not the production manager. The product tests must still prove admission.
export async function priorityQueue(
  role: ChatRole,
  trace: string[],
  send: (letter: string, session: string, hold: () => Promise<void>) => Promise<void>,
) {
  const sessionId = crypto.randomUUID();
  const agentId = role === 'manager' ? 'kory-manager' : 'worker-1';
  const state = () => queue.state(sessionId, agentId);
  const bump = (action: string) => trace.push(action + '@' + state().revision);
  let held = false;
  await send('A', sessionId, async () => {
    check(!held, 'Repeated A checkpoint');
    held = true;
    for (const content of ['B', 'C', 'D']) {
      const initialStatus = content === 'D' ? 'dispatching' : 'queued';
      const item = await queue.enqueue({ agentId, sessionId, content, initialStatus });
      bump('save-' + content);
      if (content === 'D') {
        check(
          (await queue.claimNext(sessionId, agentId)) === null,
          'Pending handoff lost exclusivity',
        );
        check(queue.delivery(item.id, 'unsupported'), 'Priority fallback refused');
        bump('fallback-D');
      }
    }
  });
  check(held, 'Missing A checkpoint');
  for (const expected of ['D', 'B', 'C']) {
    const item = await queue.claimNext(sessionId, agentId);
    check(item?.content === expected, 'Wrong or missing next command');
    bump('claim-' + expected);
    await queue.updateStatus(item.id, 'running');
    await send(item.content, sessionId, async () => {
      throw new Error('Unexpected second checkpoint');
    });
    await queue.updateStatus(item.id, 'completed');
    bump('finish-' + expected);
  }
  check((await queue.list(sessionId, agentId)).length === 0, 'Queue did not drain');
}

export async function runHttp(
  route: Route,
  provider: Provider,
  server: FixtureServer,
  layer: Layer,
  version?: string,
  throughRelay?: (host: Provider, role: ChatRole) => Provider,
) {
  const fixture = new Endpoint(provider.name);
  const name = provider.name;
  const model = modelFor(name);
  const hasUsage = !['gitlab', 'notion', 'capy'].includes(name);
  const textTools = ['gitlab', 'notion'].includes(name);
  const gemini = ['google', 'aistudio', 'vertexai', 'custom:gemini'].includes(name);
  const supportsTools = name !== 'capy';
  await server(fixture, layer === 'offline', async (origin) => {
    const host =
      origin && !pinnedHosts[name]
        ? createProviderInstance(
            name,
            {
              ...provider.config,
              baseUrl: origin + (name === 'anthropic' || name === 'custom:anthropic' ? '' : '/v1'),
            },
            new Set(),
          )
        : provider;
    check(host, 'Offline adapter missing');
    if (origin)
      route.offlineTransport = pinnedHosts[name]
        ? 'loopback via fetch routing'
        : 'loopback via baseUrl';
    for (const role of roles) {
      const adapter = throughRelay?.(host, role) ?? host;
      const run = async (
        req: StreamRequest,
        trace: string[],
        call = 0,
        hold?: () => Promise<void>,
      ) => {
        fixture.call = call;
        const start = fixture.inputs.length;
        const events: ProviderEvent[] = [];
        for await (const e of adapter.streamResponse(req)) {
          events.push(e);
          trace.push(eventName(e));
          if (hold && e.type === 'content_delta') {
            await hold();
            hold = undefined;
          }
        }
        check(fixture.inputs.length === start + 1, 'Expected exactly one inference request');
        check(
          fixture.inputs[start].includes(String(req.messages[0].content)),
          'Prompt did not reach provider',
        );
        return events;
      };
      await observe(
        route,
        layer,
        role,
        'generation',
        async (trace) => {
          const events = await run(request(role, model, 'A', crypto.randomUUID()), trace);
          finished(events);
          if (hasUsage) {
            check(
              events.filter((e) => e.type === 'content_delta').length === 2,
              'Missing partial text',
            );
            check(
              events.some((e) => e.tokensIn === 10) && events.some((e) => e.tokensOut === 5),
              'Missing provider usage',
            );
          }
        },
        version,
      );
      const tools = async (req: StreamRequest, trace: string[], hold: () => Promise<void>) => {
        req.tools = [
          {
            name: toolName,
            description: 'Fixture',
            inputSchema: { type: 'object', properties: { step: { type: 'integer' } } },
          },
        ];
        const seen = new Set<string>();
        for (const step of [1, 2]) {
          const events = await run(req, trace, step);
          const stop = events.filter((e) => e.type === 'tool_use_stop');
          const body = fixture.inputs.at(-1)!;
          check(body.includes(toolName), 'Missing tool declaration');
          if (gemini) verifyGemini(body, step - 1);
          check(
            !events.some((e) => e.type === 'error') &&
              events.filter((e) => e.type === 'complete').length === 1 &&
              events.some((e) => e.type === 'complete' && e.finishReason === 'tool_use'),
            'Missing tool terminal reason',
          );
          const start = events.filter((event) => event.type === 'tool_use_start');
          const deltas = events.filter((event) => event.type === 'tool_use_delta');
          const args = deltas.map((event) => event.toolInput).join('');
          check(
            start.length === 1 &&
              stop.length === 1 &&
              start[0].toolName === toolName &&
              (stop[0].toolName ?? toolName) === toolName &&
              !!stop[0].toolCallId &&
              !seen.has(stop[0].toolCallId) &&
              start[0].toolCallId === stop[0].toolCallId &&
              events.indexOf(start[0]) < events.indexOf(stop[0]) &&
              events.indexOf(stop[0]) < events.findIndex((event) => event.type === 'complete') &&
              deltas.every(
                (event) =>
                  event.toolCallId === stop[0].toolCallId &&
                  events.indexOf(start[0]) < events.indexOf(event) &&
                  events.indexOf(event) < events.indexOf(stop[0]),
              ) &&
              (textTools || (gemini && step === 2) || stop[0].toolCallId === 'fixture_' + step) &&
              JSON.parse(args || stop[0].toolInput || '{}').step === step &&
              (gemini ? !!args : JSON.parse(stop[0].toolInput ?? '{}').step === step),
            'Wrong tool identity or arguments',
          );
          seen.add(stop[0].toolCallId);
          req.messages.push(
            {
              role: 'assistant',
              content: '',
              reasoningContent:
                events
                  .filter((e) => e.type === 'thinking_delta')
                  .map((e) => e.thinking)
                  .join('') || undefined,
              tool_calls: [
                {
                  id: stop[0].toolCallId,
                  name: toolName,
                  input: JSON.parse(args || stop[0].toolInput!),
                  [toolContinuation]: stop[0][toolContinuation],
                },
              ],
            },
            { role: 'tool', tool_call_id: stop[0].toolCallId, content: 'result-' + step },
          );
          if (step === 1) await hold();
        }
        finished(await run(req, trace));
        const last = fixture.inputs.at(-1)!;
        if (gemini) verifyGemini(last, 2);
        check(last.includes('result-1') && last.includes('result-2'), 'Lost a tool result');
      };
      if (name === 'capy') {
        await observe(route, layer, role, 'managed-tools-refused', async (trace) => {
          const req = request(role, model, 'A', crypto.randomUUID());
          req.tools = [{ name: toolName, description: 'Fixture', inputSchema: { type: 'object' } }];
          const start = fixture.inputs.length;
          const events = await Array.fromAsync(adapter.streamResponse(req));
          trace.push(...events.map(eventName));
          check(
            fixture.inputs.length === start &&
              events.length === 1 &&
              events[0].type === 'error' &&
              events[0].error?.includes('cannot run Koryphaios tools'),
            'Capy accepted or silently dropped managed tools',
          );
        });
      }
      if (supportsTools)
        await observe(
          route,
          layer,
          role,
          'tools',
          (trace) => tools(request(role, model, 'A', crypto.randomUUID()), trace, async () => {}),
          version,
        );
      await observe(
        route,
        layer,
        role,
        'priority-queue',
        (trace) =>
          priorityQueue(role, trace, async (letter, sessionId, hold) => {
            trace.push('run-' + letter);
            const req = request(role, model, letter, sessionId);
            if (letter === 'A' && supportsTools) await tools(req, trace, hold);
            else finished(await run(req, trace, 0, letter === 'A' ? hold : undefined));
            const inputs = fixture.inputs.at(-1)!.match(/probe-[A-D]/g);
            check(inputs?.join() === 'probe-' + letter, 'Wrong or extra queued input');
          }),
        version,
      );
      if (
        layer === 'offline' &&
        !textTools &&
        hasUsage &&
        supportsTools &&
        !['bedrock', 'codex-auth'].includes(name)
      )
        await observe(
          route,
          layer,
          role,
          'client-abort',
          async (trace) => {
            fixture.hold = true;
            fixture.cancelled = false;
            const stop = new AbortController();
            const req = request(role, model, 'A', crypto.randomUUID());
            req.signal = AbortSignal.any([stop.signal, AbortSignal.timeout(4000)]);
            try {
              const events: ProviderEvent[] = [];
              try {
                for await (const e of adapter.streamResponse(req)) {
                  events.push(e);
                  trace.push(eventName(e));
                  if (e.type === 'content_delta' && e.content === 'first') {
                    trace.push('abort');
                    stop.abort();
                  }
                }
              } catch (error) {
                // RelayGuestClient rejects a cancelled iterator. Require both
                // explicit local cancellation and the underlying HTTP close.
                if (!stop.signal.aborted) throw error;
                if (throughRelay && error instanceof Error && error.message === 'Cancelled')
                  trace.push('relay-cancelled');
                else if (gemini && error === req.signal?.reason) trace.push('sdk-cancelled');
                else throw error;
              }
              check(
                stop.signal.aborted && !events.some((e) => e.type === 'complete'),
                'Local abort returned a completion or no partial output',
              );
              const deadline = Date.now() + 1000;
              while (!fixture.cancelled && Date.now() < deadline) await Bun.sleep(10);
              check(fixture.cancelled, 'Loopback server did not observe client disconnect');
              trace.push('disconnected');
            } finally {
              fixture.hold = false;
            }
          },
          version,
        );
      await observe(
        route,
        layer,
        role,
        'rejection',
        async (trace) => {
          fixture.reject = true;
          try {
            const events = await run(request(role, model, 'A', crypto.randomUUID()), trace);
            check(
              events.some((e) => e.type === 'error') &&
                !events.some((e) => e.type === 'complete' || e.type === 'content_delta'),
              'Request rejection became success',
            );
          } finally {
            fixture.reject = false;
          }
        },
        version,
      );
    }
  });
}
