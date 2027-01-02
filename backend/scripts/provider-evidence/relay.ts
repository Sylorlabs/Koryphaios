import { relayGuestClient } from '../../src/collaboration/relay-guest-client';
import { RemoteProvider } from '../../src/providers/remote-provider';
import {
  lifecycleCapabilities,
  type Provider,
  type ProviderEvent,
} from '../../src/providers/types';
import { check, roles, observe, eventName, type Route } from './report';
import { createProviderInstance } from '../../src/providers/provider-factory';
import { config, type FixtureServer } from './http';
import { request, finished, priorityQueue, runHttp } from './scenarios';
import { bridgeTool } from './bridge';

// Connect the production guest to a local model-only relay. The host is
// simulated. No project is scanned or transferred for these inference calls.
export async function runRelay(routes: Route[], transport: FixtureServer) {
  const provider = new RemoteProvider({
    id: 'remote-openai',
    hostProvider: 'openai',
    label: 'Fixture',
    agentic: false,
    models: [],
  });
  const route: Route = {
    name: 'remote-*',
    adapter: provider.constructor.name,
    transport: 'Relay WebSocket',
    declared: lifecycleCapabilities(provider as Provider),
    results: [],
  };
  routes.push(route);
  const requests: string[] = [];
  const cancelled: string[] = [];
  let host: Provider | undefined;
  const running = new Map<string, AbortController>();
  let current = '';
  let expectedRole = '';
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, server) {
      if (!server.upgrade(req)) return new Response(null, { status: 403 });
    },
    websocket: {
      open(ws) {
        ws.send(
          JSON.stringify({
            type: 'init',
            tier: { id: 'models', permissions: { useRemoteProviders: true } },
          }),
        );
      },
      async message(ws, frame) {
        const { type, requestId, payload } = JSON.parse(String(frame));
        if (type === 'inference-cancel') {
          cancelled.push(requestId);
          running.get(requestId)?.abort();
          return;
        }
        const send = (event: ProviderEvent) =>
          ws.send(JSON.stringify({ type: 'inference-event', requestId, event }));
        const end = () => ws.send(JSON.stringify({ type: 'inference-done', requestId }));
        if (
          type !== 'inference-request' ||
          payload.provider !== 'openai' ||
          payload.model !== (host ? 'test-model' : 'fixture-model') ||
          payload.agentic !== false ||
          payload.projectSync ||
          payload.harnessRole !== expectedRole
        ) {
          ws.close();
          return;
        }
        if (host) {
          // Offline: use the installed model SDK on the other side of the
          // socket. Only its upstream HTTP endpoint remains synthetic.
          const stop = new AbortController();
          running.set(requestId, stop);
          try {
            for await (const event of host.streamResponse({ ...payload, signal: stop.signal })) {
              if (!stop.signal.aborted) send(event);
            }
            end();
          } catch {
            ws.send(
              JSON.stringify({ type: 'inference-error', requestId, error: 'Fixture host failed' }),
            );
          } finally {
            running.delete(requestId);
          }
          return;
        }
        current = requestId;
        const marker = JSON.stringify(payload.messages)
          .match(/probe-[A-Z]/g)
          ?.join();
        requests.push(marker ?? '');
        if (marker === 'probe-T') {
          if (payload.tools?.[0]?.name !== 'read_file') {
            ws.close();
            return;
          }
          const tool = { toolName: 'read_file', toolCallId: 'call-1' };
          send({ type: 'tool_use_start', ...tool });
          send({ type: 'tool_use_stop', ...tool, toolInput: '{"path":"fixture.txt"}' });
          send({ type: 'complete', finishReason: 'tool_use' });
          end();
          return;
        }
        send({ type: 'content_delta', content: 'fixture-' });
        if (marker === 'probe-X') return;
        if (marker === 'probe-F') {
          ws.close();
          return;
        }
        send({ type: 'content_delta', content: 'ok' });
        send({ type: 'complete', finishReason: 'end_turn' });
        end();
      },
    },
  });
  try {
    for (const role of roles) {
      expectedRole = role;
      await relayGuestClient.connect(server.url.origin + '/?token=synthetic', 'fixture', true);
      const make = (letter: string, id = crypto.randomUUID() as string) =>
        request(role, 'fixture-model', letter, id);
      for (const scenario of ['generation', 'priority-queue']) {
        await observe(route, 'simulation', role, scenario, async (trace) => {
          requests.length = 0;
          const send = async (letter: string, id: string, hold: () => Promise<void>) => {
            const events = [];
            trace.push('run-' + letter);
            for await (const e of provider.streamResponse(make(letter, id))) {
              events.push(e);
              trace.push(eventName(e));
              if (letter === 'A' && e.content === 'fixture-') await hold();
            }
            finished(events);
          };
          if (scenario === 'priority-queue') await priorityQueue(role, trace, send);
          else await send('G', crypto.randomUUID(), async () => {});
          check(
            requests.join() ===
              (scenario === 'generation' ? 'probe-G' : 'probe-A,probe-D,probe-B,probe-C'),
            'Wrong relay route or admission order',
          );
        });
      }
      await observe(route, 'simulation', role, 'tools', async (trace) => {
        const events = await Array.fromAsync(
          provider.streamResponse({ ...make('T'), tools: [bridgeTool] }),
        );
        trace.push(...events.map(eventName));
        check(
          trace.join() === 'tool_use_start,tool_use_stop,complete' &&
            events[0].toolCallId === 'call-1' &&
            events[1].toolName === 'read_file' &&
            events[1].toolCallId === 'call-1' &&
            JSON.parse(events[1].toolInput ?? '{}').path === 'fixture.txt' &&
            events[2].finishReason === 'tool_use',
          'Lost relay tool call or argument',
        );
      });
      for (const cancel of [true, false]) {
        await observe(
          route,
          'simulation',
          role,
          cancel ? 'cancel' : 'disconnect',
          async (trace) => {
            const stop = new AbortController();
            const req = make(cancel ? 'X' : 'F');
            req.signal = AbortSignal.any([stop.signal, req.signal!]);
            cancelled.length = 0;
            let failure = '';
            try {
              for await (const event of provider.streamResponse(req)) {
                trace.push(eventName(event));
                if (cancel && event.content === 'fixture-') stop.abort();
              }
            } catch (error) {
              failure = error instanceof Error ? error.message : '';
            }
            check(
              trace.join() === 'content_delta' &&
                failure === (cancel ? 'Cancelled' : 'Host connection closed'),
              'Unexpected relay termination',
            );
            if (cancel) {
              const until = Date.now() + 1000;
              while (!cancelled.length && Date.now() < until) await Bun.sleep(5);
              check(
                cancelled.length === 1 && cancelled[0] === current,
                'Missing correlated relay cancellation',
              );
            }
            trace.push(cancel ? 'cancelled' : 'disconnected');
          },
        );
      }
      relayGuestClient.disconnect();
    }
    const upstream = createProviderInstance('openai', config('openai'), new Set());
    check(upstream, 'Missing relay host adapter');
    await relayGuestClient.connect(server.url.origin + '/?token=synthetic', 'fixture', true);
    await runHttp(route, upstream, transport, 'offline', undefined, (adapter, role) => {
      host = adapter;
      expectedRole = role;
      return provider;
    });
  } finally {
    for (const stop of running.values()) stop.abort();
    relayGuestClient.disconnect();
    server.stop(true);
  }
}
