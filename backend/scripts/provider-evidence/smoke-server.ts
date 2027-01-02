// Scratch bundle entrypoint only. No route or fixture hook in the product.
import '../../src/server';
import { getContext } from '../../src/context';
import type { AgentThreadState } from '../../src/kory/agent-thread';
import { laneWrap } from '../../src/runtime/lanes';
import type { SmokeTarget } from './smoke';
import type { ProviderName } from '@koryphaios/shared';

process.once(
  'message',
  laneWrap('evidence.setup', async (message: unknown) => {
    const { sessionId, target, marker } = message as {
      sessionId: string;
      target: SmokeTarget;
      marker: string;
    };
    const { kory, providers, tools } = getContext();
    const provider = target.provider as ProviderName;
    const root = process.cwd();
    const cli = target.provider === 'codex';
    if (cli) {
      const adapter = providers.get('codex');
      await adapter?.refreshModels?.();
      const matches = adapter?.listModels().filter((model) => model.apiModelId === target.model);
      if (matches?.length !== 1) {
        process.send?.('unexpected');
        return;
      }
      target.model = matches[0].id;
      process.send?.(target.model);
      const catalog = tools.getToolDefsForRole.bind(tools);
      tools.getToolDefsForRole = (...args) =>
        catalog(...args).filter((tool) => target.tools && tool.name === 'read_file');
    }
    const dispatch = providers.executeWithRetry.bind(providers);
    providers.executeWithRetry = async function* (request, preferred) {
      if (
        request.sessionId !== sessionId ||
        request.model !== target.model ||
        preferred !== provider ||
        (request.requiredProvider && request.requiredProvider !== provider) ||
        request.harnessRole !== target.role
      )
        throw new Error('Unselected dispatch');
      const offered = request.tools?.filter((t) => target.tools && t.name === 'read_file');
      const stream = dispatch({ ...request, requiredProvider: provider, tools: offered }, provider);
      for await (const event of stream) {
        if (
          event.type === 'tool_use_start' &&
          (!target.tools || cli || event.toolName !== 'read_file')
        ) {
          process.send?.('unexpected');
          throw new Error('Unselected tool request');
        }
        yield event;
      }
    };
    const execute = tools.execute.bind(tools);
    let calls = 0;
    tools.execute = async (ctx, call) => {
      if (
        ++calls !== 1 ||
        !target.tools ||
        ctx.sessionId !== sessionId ||
        call.name !== 'read_file' ||
        call.input.path !== 'probe.txt'
      ) {
        process.send?.('unexpected');
        throw new Error('Unselected tool');
      }
      const result = await execute(ctx, call);
      if (result.callId === call.id && !result.isError && result.output.includes(marker))
        process.send?.('read_file');
      return result;
    };
    if (target.role === 'worker') {
      const threads = (kory as unknown as { agentThreads: Map<string, AgentThreadState> })
        .agentThreads;
      const id = 'evidence-worker';
      threads.set(id, {
        sessionId,
        identity: {
          id,
          name: 'Fixture worker',
          role: 'coder',
          model: target.model,
          provider,
          domain: 'general',
          glowColor: '#000000',
        },
        kind: 'worker',
        status: 'idle',
        providerName: provider,
        modelId: target.model,
        systemPrompt: 'Complete only the requested probe.',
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
      process.on(
        'message',
        laneWrap('evidence.inspect', () => {
          const thread = threads.get(id);
          if (!thread || thread.busy || kory.activeAgentRun(sessionId, id)) return;
          const replies = thread.messages.filter((row) => row.role === 'assistant');
          const tool = replies[0]?.tool_calls?.[0];
          const valid =
            replies.flatMap((row) => row.tool_calls ?? []).length ===
              Number(target.tools && !cli) &&
            thread.status === 'done' &&
            !thread.fallbackHops?.length &&
            thread.providerName === provider &&
            thread.modelId === target.model &&
            replies.every((r) => r.producerProvider === provider) &&
            replies.length === (target.tools && !cli ? 2 : 1) &&
            (!target.tools ||
              cli ||
              (tool?.name === 'read_file' &&
                thread.messages.some(
                  (row) =>
                    row.role === 'tool' &&
                    row.tool_call_id === tool.id &&
                    JSON.stringify(row.content).includes(marker),
                )));
          process.send?.(valid ? 'done' : 'unexpected');
        }),
      );
    }
    process.send?.('ready');
  }),
);
