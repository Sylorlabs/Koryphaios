import { mock } from 'bun:test';
import { join } from 'node:path';
import { readFileSync, mkdirSync } from 'node:fs';
import type { WorkBuddyDaemonTurnInput } from '../../src/providers/workbuddy-daemon';
import type { Provider, ProviderEvent } from '../../src/providers/types';
import { check, eventName, roles, observe, type Route } from './report';
import { finished, request, priorityQueue } from './scenarios';
import { withBridge } from './bridge';
import { readSample } from './bridge-client';

// Override only desktop installation discovery and the daemon RPC boundary.
// The adapter still selects the model, scopes conversation reuse by role,
// configures MCP and rotates the active grant in a disposable profile.
export async function installWorkBuddy(scratch: string) {
  const configDir = join(scratch, 'workbuddy');
  mkdirSync(configDir);
  process.env.WORKBUDDY_CONFIG_DIR = configDir;
  process.env.WORKBUDDY_DESKTOP_APP_PATH = configDir;
  const runtime = await import('../../src/providers/workbuddy-desktop-runtime');
  const daemon = await import('../../src/providers/workbuddy-daemon');
  const model = 'fixture-fast';
  const received: Array<{ prompt: string; conversationId: string; reused: boolean }> = [];
  mock.module('../../src/providers/workbuddy-desktop-runtime', () => ({
    ...runtime,
    locateWorkBuddyDesktopApp: () => ({ appPath: configDir }),
    resolveWorkBuddyDesktopRuntime: () => ({
      configDir,
      cliBin: join(configDir, 'absent'),
      electronBin: join(configDir, 'absent'),
    }),
    readWorkBuddyDesktopModels: () => [
      {
        id: 'workbuddy-desktop-' + model,
        apiModelId: model,
        name: model,
        provider: 'workbuddy-desktop',
      },
    ],
  }));
  mock.module('../../src/providers/workbuddy-daemon', () => ({
    ...daemon,
    async *runWorkBuddyDaemonTurn(_runtime: unknown, input: WorkBuddyDaemonTurnInput) {
      check(
        input.model === model && input.cwd === process.cwd(),
        'Wrong daemon model or working directory',
      );
      const prompt = input.prompt.match(/probe-[A-Z]/g)?.join() ?? '';
      const conversationId = input.conversationId ?? crypto.randomUUID();
      const reused = !!input.conversationId;
      received.push({ prompt, conversationId, reused });
      yield { type: 'content_delta', content: 'fixture-' };
      let answer = 'ok';
      if (prompt === 'probe-T') {
        check(input.mcpServerNames?.join() === 'kory', 'Missing managed daemon server');
        const cfg = JSON.parse(readFileSync(join(configDir, 'mcp.json'), 'utf8'));
        answer = await readSample(cfg.mcpServers.kory);
      }
      yield { type: 'content_delta', content: answer };
      yield { type: 'complete', finishReason: 'end_turn' };
      return { conversationId, reused };
    },
  }));
  return async (route: Route, provider: Provider) => {
    route.transport = 'WorkBuddy Desktop daemon (simulated RPC)';
    const shared = crypto.randomUUID();
    for (const role of roles)
      for (const scenario of ['generation', 'tools', 'priority-queue', 'continuity']) {
        await observe(route, 'simulation', role, scenario, async (trace) => {
          const start = received.length;
          const send = async (letter: string, id: string, hold: () => Promise<void>) => {
            trace.push('run-' + letter);
            const req = request(role, model, letter, id);
            if (letter === 'N') req.forceFreshConversation = true;
            const collect = async (answer = 'ok') => {
              const events: ProviderEvent[] = [];
              for await (const e of provider.streamResponse(req)) {
                events.push(e);
                trace.push(eventName(e));
                if (letter === 'A' && e.content === 'fixture-') await hold();
              }
              finished(events, 'fixture-' + answer);
            };
            if (letter === 'T') await withBridge(req, trace, collect);
            else await collect();
          };
          const marker = scenario === 'tools' ? 'T' : 'G';
          const noop = async () => {};
          if (scenario === 'priority-queue') await priorityQueue(role, trace, send);
          else if (scenario === 'continuity') {
            for (const letter of ['G', 'H', 'N']) await send(letter, shared, noop);
            const [a, b, c] = received.slice(start);
            check(
              !a.reused &&
                b.reused &&
                a.conversationId === b.conversationId &&
                !c.reused &&
                c.conversationId !== b.conversationId,
              'Role or forced restart inherited the wrong conversation',
            );
          } else await send(marker, crypto.randomUUID(), noop);
          const expected =
            scenario === 'priority-queue' ? 'ADBC' : scenario === 'continuity' ? 'GHN' : marker;
          check(
            received
              .slice(start)
              .map((r) => r.prompt)
              .join() === Array.from(expected, (l) => 'probe-' + l).join(),
            'Unexpected daemon input',
          );
        });
      }
  };
}
