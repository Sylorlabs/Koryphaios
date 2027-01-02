import { mock } from 'bun:test';
import { existsSync } from 'node:fs';
import { setContext } from '../../src/context';
import type { ToolContext } from '../../src/tools/registry';
import type { Provider, ProviderEvent } from '../../src/providers/types';
import { CODEBUFF_BASE_AGENT } from '../../src/providers/codebuff';
import { Endpoint, type FixtureServer } from './http';
import { check, roles, observe, eventName, type Route } from './report';
import { finished, priorityQueue, request } from './scenarios';
import type { CodebuffClientOptions } from '@codebuff/sdk';

// This runs last in the disposable runner. Substitute only the remote agent
// loop. The adapter composes its own pinned template and Kory SDK tools.
export async function runCodebuff(route: Route, provider: Provider, server: FixtureServer) {
  const fixture = new Endpoint();
  fixture.answer = async (req) => {
    check(
      req.method === 'GET' &&
        req.url === 'https://www.codebuff.com/api/v1/agents/codebuff/base/0.0.16',
      'Wrong Codebuff template',
    );
    return Response.json({
      version: '0.0.16',
      data: { toolNames: ['read_files'], model: 'fixture', mcpServers: {} },
    });
  };
  let session = '',
    role = '',
    workspace = '';
  const prompts: string[] = [];
  const calls: string[] = [];
  setContext({
    goals: { list: async () => [] },
    tools: {
      execute: async (ctx: ToolContext, call: { name: string; input: { query: string } }) => {
        check(
          ctx.activeProvider === 'codebuff' &&
            ctx.sessionId === session &&
            ctx.callerRole === role &&
            call.name === 'search_notes' &&
            call.input.query === 'fixture',
          'Wrong tool or Codebuff owner',
        );
        calls.push(call.name);
        return { output: 'fixture-result' };
      },
    },
  } as never);
  const sdk = await import('@codebuff/sdk');
  mock.module('@codebuff/sdk', () => ({
    ...sdk,
    CodebuffClient: class {
      constructor(private options: CodebuffClientOptions) {}
      async run({ agent, prompt }: { agent: { toolNames: string[] }; prompt: string }) {
        workspace = this.options.cwd!;
        check(
          existsSync(workspace) && workspace !== process.cwd(),
          'Missing disposable SDK workspace',
        );
        const marker = prompt.match(/probe-[A-Z]/g)?.join() ?? '';
        prompts.push(marker);
        if (marker === 'probe-F') return { output: { type: 'error', message: 'synthetic error' } };
        const emit = this.options.handleEvent as (event: unknown) => void;
        emit({ type: 'text', text: 'fixture-' });
        if (marker === 'probe-T') {
          const toolName = 'kory_search_notes';
          const tool = this.options.customToolDefinitions?.find((t) => t.toolName === toolName);
          check(agent.toolNames.includes(toolName) && tool, 'Missing Codebuff template membership');
          const input = { query: 'fixture' };
          emit({ type: 'tool_call', toolName, toolCallId: 'fixture', input });
          const output = await tool.execute(input);
          emit({ type: 'tool_result', toolName, toolCallId: 'fixture', output });
        }
        emit({ type: 'text', text: 'ok' });
        return { output: { type: 'lastMessage', value: [] } };
      }
    },
  }));
  await server(fixture, false, async () => {
    for (const owner of roles)
      for (const scenario of ['generation', 'tools', 'priority-queue', 'rejection']) {
        await observe(route, 'simulation', owner, scenario, async (trace) => {
          prompts.length = 0;
          calls.length = 0;
          const send = async (letter: string, id: string, hold: () => Promise<void>) => {
            role = owner;
            session = id;
            workspace = '';
            trace.push('run-' + letter);
            const events: ProviderEvent[] = [];
            for await (const e of provider.streamResponse(
              request(owner, CODEBUFF_BASE_AGENT, letter, id),
            )) {
              events.push(e);
              trace.push(eventName(e));
              if (letter === 'A' && e.content === 'fixture-') await hold();
            }
            check(!!workspace && !existsSync(workspace), 'Codebuff did not clean up SDK workspace');
            if (letter === 'F')
              check(
                events.length === 1 && events[0].type === 'error',
                'SDK error state became successful',
              );
            else finished(events);
            if (letter === 'T') {
              const tools = events.filter((e) => e.type === 'tool_executed');
              check(
                calls.join() === 'search_notes' &&
                  tools.length === 1 &&
                  tools[0].toolName === 'kory_search_notes' &&
                  tools[0].toolOutput?.includes('fixture-result') &&
                  JSON.parse(tools[0].toolInput ?? '{}').query === 'fixture',
                'Codebuff dropped tool input or result',
              );
            }
          };
          const marker = scenario === 'tools' ? 'T' : scenario === 'rejection' ? 'F' : 'G';
          if (scenario === 'priority-queue') await priorityQueue(owner, trace, send);
          else await send(marker, crypto.randomUUID(), async () => {});
          check(
            prompts.join() ===
              (scenario === 'priority-queue'
                ? 'probe-A,probe-D,probe-B,probe-C'
                : 'probe-' + marker),
            'Wrong Codebuff input',
          );
        });
      }
  });
}
