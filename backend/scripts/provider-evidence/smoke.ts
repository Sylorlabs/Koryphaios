import { PROVIDER_MANIFEST, type StoredMessage } from '@koryphaios/shared';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isMac } from '../../src/runtime/platform';
import { codexGateway, sandbox, stageCodex } from './smoke-codex';
import { isAbsolute, join } from 'node:path';
import { check, observe, type Route } from './report';

export interface SmokeTarget {
  binary?: string;
  provider: string;
  model: string;
  tools: boolean;
  role: 'manager' | 'worker';
}
export function selectLive(
  provider?: string,
  model?: string,
  tools = false,
  role?: string,
  binary?: string,
): SmokeTarget | undefined {
  if (provider === undefined && model === undefined && !tools && role === undefined) return;
  if (role !== undefined && role !== 'manager' && role !== 'worker')
    throw new Error('Select --role manager or --role worker');
  if (
    !provider ||
    !model ||
    model.length > 160 ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)*$/.test(model)
  )
    throw new Error('Live verification requires --live PROVIDER --model MODEL');
  if (provider === 'codex') {
    check(
      role && binary && isAbsolute(binary) && !model.includes('/'),
      'Codex requires --role, absolute --codex-binary and bare model id',
    );
    check(isMac(), 'Codex requires the macOS network sandbox');
    return { provider, model, tools, role, binary };
  }
  const spec = PROVIDER_MANIFEST.find((p) => p.name === provider);
  if (
    !spec ||
    spec.authMode !== 'api_key' ||
    !spec.baseUrl.startsWith('https://') ||
    ![
      'openai',
      'anthropic',
      'google',
      'aistudio',
      'groq',
      'xai',
      'mistral',
      'deepseek',
      'moonshot',
      'cerebras',
      'cohere',
      'fireworks',
      'togetherai',
      'nvidia',
      'openrouter',
      'minimax',
      'qwen',
      'stepfun',
      'siliconflow',
      'nebius',
      'deepinfra',
      'perplexity',
    ].includes(provider)
  )
    throw new Error('Choose a supported built-in API key chat route');
  if (['google', 'aistudio'].includes(provider) && model.includes('/'))
    throw new Error('Use the bare Gemini model id');
  return { provider, model, tools, role: role ?? 'manager' };
}

export async function smoke(
  routes: Route[],
  env: NodeJS.ProcessEnv,
  selection?: { live: SmokeTarget } | { fixture: SmokeTarget },
) {
  const live = selection && 'live' in selection ? selection.live : undefined;
  const target =
    selection && 'fixture' in selection
      ? selection.fixture
      : (live ?? { provider: 'local', model: 'test-model', tools: true, role: 'manager' });
  const route = routes.find((r) => r.name === target.provider)!;
  check(route && !route.nonChat && route.adapter !== 'none', 'Unavailable smoke adapter');
  const layer = live ? 'live' : 'offline';
  const scenario = live
    ? target.tools
      ? 'tools'
      : 'generation'
    : target.tools
      ? 'bundled generation and read_file'
      : 'bundled generation';
  const key = live ? process.env.KORY_EVIDENCE_API_KEY : undefined;
  if (live) {
    check(key?.trim(), 'Provide the selected provider API key in KORY_EVIDENCE_API_KEY');
  }
  await observe(route, layer, target.role, scenario, async (trace) => {
    const home = env.HOME!;
    const cwd = env.PROJECT_ROOT!;
    const build = join(home, '..', 'bundle');
    if (!existsSync(join(build, 'smoke-server.js'))) {
      const compiled = spawnSync(
        process.execPath,
        ['--no-env-file', join(import.meta.dir, 'build.ts'), build],
        { cwd, env, timeout: 60000, stdio: 'ignore' },
      );
      check(compiled.status === 0, 'Scratch backend build failed');
    }
    trace.push('built');
    const marker = 'KORY_' + crypto.randomUUID().replaceAll('-', '');
    writeFileSync(join(cwd, 'probe.txt'), marker);
    const cli = target.provider === 'codex';
    const mock =
      live || cli
        ? undefined
        : Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            async fetch(request) {
              const path = new URL(request.url).pathname;
              if (target.provider === 'google' || target.provider === 'aistudio') {
                if (path.endsWith('/models'))
                  return Response.json({
                    models: [
                      {
                        name: 'models/' + target.model,
                        supportedGenerationMethods: ['generateContent'],
                        inputTokenLimit: 128000,
                        outputTokenLimit: 8192,
                      },
                    ],
                  });
                const body = await request.json();
                const returned = body.contents.some(
                  (c: { parts: { functionResponse?: { name: string; response: object } }[] }) =>
                    c.parts.some(
                      ({ functionResponse }) =>
                        functionResponse?.name === 'read_file' &&
                        JSON.stringify(functionResponse.response).includes(marker),
                    ),
                );
                const part = returned
                  ? { text: marker }
                  : {
                      thoughtSignature: btoa('fixture'),
                      functionCall: {
                        id: 'call_read',
                        name: 'read_file',
                        args: { path: 'probe.txt' },
                      },
                    };
                return new Response(
                  'data: ' +
                    JSON.stringify({
                      candidates: [
                        { content: { role: 'model', parts: [part] }, finishReason: 'STOP' },
                      ],
                      usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 3 },
                    }) +
                    '\r\n\r\n',
                  { headers: { 'content-type': 'text/event-stream' } },
                );
              }
              if (path.endsWith('/models'))
                return Response.json({
                  object: 'list',
                  data: [{ id: target.model, object: 'model' }],
                });
              if (path.endsWith('/chat/completions')) {
                const body = await request.text();
                const text = body.includes(marker) ? marker : 'OK';
                const tool =
                  body.includes('Use read_file once on probe.txt') && !body.includes(marker);
                const delta = tool
                  ? {
                      tool_calls: [
                        {
                          id: 'call_read',
                          type: 'function',
                          index: 0,
                          function: {
                            name: 'read_file',
                            arguments: JSON.stringify({ path: 'probe.txt' }),
                          },
                        },
                      ],
                    }
                  : { content: text };
                const frames = [
                  { choices: [{ index: 0, delta }] },
                  {
                    choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }],
                    usage: { prompt_tokens: 5, completion_tokens: 3 },
                  },
                ];
                return new Response(
                  frames.map((f) => 'data: ' + JSON.stringify(f) + '\n\n').join('') +
                    'data: [DONE]\n\n',
                  { headers: { 'content-type': 'text/event-stream' } },
                );
              }
              return new Response(null, { status: 404 });
            },
          });
    const portProbe = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response(null),
    });
    const port = String(portProbe.port);
    await portProbe.stop(true);
    const origin = cli
      ? 'http://127.0.0.1:1'
      : target.provider !== 'local'
        ? new URL(PROVIDER_MANIFEST.find((p) => p.name === target.provider)!.baseUrl).origin
        : mock!.url.origin;
    const events = new Set<unknown>();
    const gateway = cli
      ? codexGateway(target, marker, live ? { key: key! } : { fixture: true })
      : undefined;
    try {
      if (gateway) {
        stageCodex(env, target.binary!, gateway.server.url.origin, gateway.token);
        trace.push('sandboxed-codex-0.174.0');
      }
      const backend = Bun.spawn(
        [
          ...(cli ? sandbox : []),
          process.execPath,
          '--no-env-file',
          '--preload',
          join(import.meta.dir, 'smoke-preload.ts'),
          join(build, 'smoke-server.js'),
        ],
        {
          cwd,
          detached: cli,
          ipc(message) {
            events.add(message);
          },
          env: {
            ...env,
            PATH: join(home, 'bin'),
            KORYPHAIOS_PORT: port,
            KORYPHAIOS_HOST: '127.0.0.1',
            KORY_EVIDENCE_ORIGIN: origin,
            KORY_EVIDENCE_MODEL: target.model,
            KORY_EVIDENCE_PROVIDER: target.provider,
            KORY_EVIDENCE_MOCK: mock?.url.origin,
            ...(live && !cli ? { HTTPS_PROXY: undefined, HTTP_PROXY: undefined } : {}),
            DATABASE_URL: 'sqlite:' + join(home, 'db', 'bundle.db'),
          },
          stdout: 'ignore',
          stderr: 'ignore',
        },
      );
      try {
        const active = join(env.KORYPHAIOS_DATA_DIR!, '.koryphaios', '.active-port.json');
        const deadline = Date.now() + 90000;
        while (!existsSync(active) && backend.exitCode === null && Date.now() < deadline - 60000)
          await Bun.sleep(100);
        check(existsSync(active), 'Scratch backend failed to bind');
        const address = JSON.parse(readFileSync(active, 'utf8'));
        check(address.pid === backend.pid && address.host === '127.0.0.1', 'Wrong backend process');
        const base = 'http://127.0.0.1:' + address.port;
        let token = '';
        async function api(path: string, method = 'GET', body?: object) {
          check(backend.exitCode === null, 'Backend exited');
          const res = await fetch(base + '/api/' + path, {
            method,
            headers: {
              ...(token ? { authorization: token } : {}),
              ...(body ? { 'content-type': 'application/json' } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
            redirect: 'error',
            signal: AbortSignal.timeout(5000),
          });
          check(res.ok, 'Scratch backend HTTP request failed');
          const value = await res.json();
          check(value.ok !== false, 'Scratch backend rejected request');
          return value;
        }
        const health = await api('health');
        check((health.pid ?? health.data?.pid) === backend.pid, 'Wrong health responder');
        trace.push('healthy');
        const auth = await api('auth/session', 'POST');
        token = auth.data?.bearerToken ?? auth.bearerToken;
        check(token, 'Scratch backend authorization failed');
        await api(
          'providers/' + target.provider,
          'PUT',
          cli
            ? {}
            : target.provider === 'local'
              ? { baseUrl: mock!.url.origin + '/v1' }
              : { apiKey: key ?? 'fixture' },
        );
        trace.push('configured');
        await api('agent/settings', 'PUT', { permissionMode: 'guarded', criticGateEnabled: false });
        const sessionId = (
          await api('sessions', 'POST', { title: 'Evidence', workingDirectory: cwd })
        ).data.id;
        trace.push('chat-1');
        backend.send({ sessionId, target, marker });
        while (
          !events.has('unexpected') &&
          !events.has('ready') &&
          backend.exitCode === null &&
          Date.now() < deadline
        )
          await Bun.sleep(50);
        check(events.has('ready'), 'Scratch probe setup failed');
        const selectedModel = cli
          ? [...events].find(
              (event): event is string =>
                typeof event === 'string' && event.startsWith('codex-account:'),
            )
          : target.model;
        check(selectedModel, 'Missing scoped Codex model');
        const content = target.tools
          ? 'Use read_file once on probe.txt and reply only with its contents. Do nothing else.'
          : 'Reply with exactly ' + marker + '. Do not use tools.';
        const worker = target.role === 'worker';
        const clientMessageId = crypto.randomUUID();
        const receipt = await api(worker ? 'agent/evidence-worker/message' : 'messages', 'POST', {
          sessionId,
          model: target.provider + ':' + selectedModel,
          content,
          clientMessageId,
          action: 'send',
        });
        check(
          receipt.data.status === (worker ? 'running' : 'processing') && receipt.data.runId,
          'No admitted run',
        );
        if (worker)
          check(
            receipt.data.sessionId === sessionId &&
              receipt.data.agentId === 'evidence-worker' &&
              receipt.data.clientMessageId === clientMessageId,
            'Wrong worker receipt',
          );
        trace.push('run-A');
        while (Date.now() < deadline) {
          await Bun.sleep(400);
          check(!gateway?.failed(), 'Unexpected Codex request or response');
          check(!events.has('unexpected'), 'Unexpected worker route or tool execution');
          if (worker) {
            if (!events.has('done')) {
              backend.send('inspect');
              continue;
            }
            const rows = (await api('agent/evidence-worker/thread?sessionId=' + sessionId))
              .data as import('../../src/kory/agent-thread').AgentThreadEntry[];
            const answers = rows.filter((r) => r.role === 'assistant');
            check(
              answers.length === 1 && answers[0].content.trim() === marker,
              'Wrong worker reply',
            );
            check(
              (gateway ? gateway.verified() : events.has('inference')) &&
                events.has('read_file') === target.tools,
              'Missing worker evidence',
            );
            if (target.tools) trace.push('read_file');
            trace.push('thread-reloaded');
            return;
          }
          const state = (await api('sessions')).runStates?.find(
            (row: { sessionId: string }) => row.sessionId === sessionId,
          );
          if (state?.status === 'error' || state?.terminalReason === 'error')
            throw new Error('Turn failed');
          if (!['terminal', 'idle'].includes(state?.status) && state?.phase !== 'idle') continue;
          const history = (await api('messages/' + sessionId)).data.messages as StoredMessage[];
          const answers = history.filter((m) => m.role === 'assistant');
          if (!answers.length) continue;
          check(
            answers.length === 1 &&
              answers[0].model === selectedModel &&
              answers[0].provider === target.provider,
            'Wrong saved route or duplicate answer',
          );
          const tools = answers[0].parts?.filter((p) => p.kind === 'tool') ?? [];
          if (target.tools) {
            check(
              tools.length === 1 &&
                tools[0].name === 'read_file' &&
                !tools[0].isError &&
                tools[0].output?.includes(marker),
              'Missing saved read_file result',
            );
            trace.push('read_file');
          } else check(!tools.length, 'Unexpected tool execution');
          check(answers[0].content.trim() === marker, 'Missing or incorrect saved output');
          check(
            (gateway ? gateway.verified() : events.has('inference')) &&
              events.has('read_file') === target.tools,
            'Missing manager evidence',
          );
          trace.push('persisted');
          return;
        }
        check(false, 'No completed response before deadline');
      } finally {
        const { terminateChildProcess } = await import('../../src/providers/terminate-child');
        await terminateChildProcess(backend);
      }
    } finally {
      await gateway?.close();
      await mock?.stop(true);
    }
  });
}
