import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FreebuffProvider } from '../../src/providers/freebuff-cli';
import { FREEBUFF_CLI_DEFAULT_MODEL_ID as model } from '../../src/providers/freebuff-bundled-catalog';
import type { ProviderEvent } from '../../src/providers/types';
import { withBridge } from './bridge';
import { readSample } from './bridge-client';
import { check, eventName, observe, roles, type Route } from './report';
import { finished, request, priorityQueue } from './scenarios';

// Simulate the TUI and container. The real provider owns its private files,
// prompt receipt, log reduction, grant lifetime and shutdown sequence.
export async function runFreebuff(route: Route, scratch: string) {
  const profileDir = mkdtempSync(join(scratch, 'profile-'));
  const binary = join(profileDir, 'freebuff');
  writeFileSync(binary, 'fixture');
  writeFileSync(
    join(profileDir, 'credentials.json'),
    JSON.stringify({ default: { authToken: 'synthetic-only', fingerprintId: 'fixture' } }),
    { mode: 0o600 },
  );
  const prompts: string[] = [];
  let ready = '',
    root = '',
    submitted = false,
    exited = false,
    cleaned = false,
    output = '',
    emitted = false;
  const status = { kind: 'docker' as const, available: true, version: '0.2.36' };
  const provider = new FreebuffProvider(
    { name: 'freebuff', disabled: false },
    {
      discoverAccounts: () => [
        {
          id: 'fixture',
          label: 'Fixture',
          profileDir,
          authToken: 'synthetic-only',
          fingerprintId: 'fixture',
        },
      ],
      findBinary: () => binary,
      discoverCatalog: async () => ({
        cliVersion: status.version,
        models: [{ id: model, name: 'Fixture', multimodal: false }],
      }),
      discoverAccountCatalog: async () => ({ models: [], refreshAt: Date.now() + 60000 }),
      runtimeStatus: () => status,
      refreshRuntimeStatus: async () => status,
      scheduleRuntimeUpdate: () => {},
      forceRuntimeUpdate: async () => {
        throw new Error('Unexpected update');
      },
      readChatBlocks: async () => {
        throw new Error('No chat file');
      },
      createRunRoot: () => (root = join(scratch, '.koryphaios', crypto.randomUUID())),
      prepareBridge: async ({ servers, runRoot }) => {
        ready = join(runRoot, 'ready.json');
        return { readyPath: ready, servers, probeArgs: ['--probe'], cleanup: async () => {} };
      },
      createRuntime: async ({ workspace }) => {
        let loaded = '',
          pasted = '';
        cleaned = exited = submitted = emitted = false;
        output = '';
        return {
          ...status,
          bunBinary: process.execPath,
          freebuffBinary: binary,
          session: 'synthetic',
          exec: async () => JSON.stringify({ ready: true, toolCount: 1 }),
          start: async () => {
            writeFileSync(ready, '{"ready":true}');
          },
          tmux: async (args) => {
            const last = args.at(-1)!;
            if (args[0] === 'has-session' && exited) throw new Error('Session ended');
            if (args[0] === 'load-buffer') loaded = readFileSync(last, 'utf8');
            if (args[0] === 'paste-buffer') pasted = loaded;
            if (args[0] === 'capture-pane')
              return (
                'Freebuff 0.2.36\nenter a coding task or / for commands\n' +
                (pasted.length > 2000
                  ? 'Pasted text (' + pasted.length.toLocaleString() + ' chars)'
                  : pasted)
              );
            if (args[0] === 'send-keys' && last === 'C-c') exited = true;
            if (args[0] === 'send-keys' && last === 'Enter') {
              const marker = pasted.match(/probe-[A-DGT]/g)?.join() ?? '';
              prompts.push(marker);
              submitted = true;
              if (marker === 'probe-T') {
                const cfg = JSON.parse(
                  readFileSync(join(workspace, '.agents', 'mcp.json'), 'utf8'),
                );
                output = await readSample(cfg.mcpServers.kory);
              }
            }
            return '';
          },
          cleanup: async () => {
            cleaned = true;
          },
        };
      },
      readLogRows: async () => {
        if (!submitted || emitted) return [];
        emitted = true;
        return [
          ...(output
            ? [
                {
                  msg: 'step',
                  data: {
                    toolCalls: [
                      {
                        toolCallId: 't',
                        toolName: 'kory__read_file',
                        input: { path: 'fixture.txt' },
                      },
                    ],
                  },
                },
                {
                  msg: 'step results',
                  data: { toolResults: [{ toolCallId: 't', content: output, isError: false }] },
                },
              ]
            : []),
          {
            msg: 'End agent base3 step 1 (turn)',
            data: {
              agentId: 'main-agent',
              model: 'fixture',
              fullResponse: 'fixture-ok',
              shouldEndTurn: true,
            },
          },
          { msg: 'Main prompt finished', data: { outputType: 'lastMessage' } },
        ];
      },
    },
  );
  await provider.refreshModels();
  for (const role of roles)
    for (const scenario of ['generation', 'tools', 'priority-queue']) {
      await observe(route, 'simulation', role, scenario, async (trace) => {
        prompts.length = 0;
        const send = async (letter: string, id: string, hold: () => Promise<void>) => {
          trace.push('run-' + letter);
          const events: ProviderEvent[] = [];
          const req = request(role, model, letter, id);
          const collect = async () => {
            for await (const e of provider.streamResponse(req)) {
              events.push(e);
              trace.push(eventName(e));
              if (letter === 'A' && e.type === 'content_delta') await hold();
            }
            finished(events);
            check(exited && cleaned && !existsSync(root), 'Freebuff turn survived cleanup');
            trace.push('cleaned');
          };
          if (letter === 'T')
            await withBridge(req, trace, async (answer) => {
              await collect();
              const tools = events.filter((e) => e.type === 'tool_executed');
              check(
                tools.length === 1 &&
                  tools[0].toolName === 'kory__read_file' &&
                  tools[0].toolOutput === answer,
                'Missing signed TUI result',
              );
            });
          else await collect();
        };
        const marker = scenario === 'tools' ? 'T' : 'G';
        if (scenario === 'priority-queue') await priorityQueue(role, trace, send);
        else await send(marker, crypto.randomUUID(), async () => {});
        check(
          prompts.join() ===
            (scenario === 'priority-queue' ? 'probe-A,probe-D,probe-B,probe-C' : 'probe-' + marker),
          'Wrong TUI paste or duplicate submit',
        );
      });
    }
}
