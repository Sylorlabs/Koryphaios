import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { check } from './report';
import type { SmokeTarget } from './smoke';

export const sandbox = [
  '/usr/bin/sandbox-exec',
  '-p',
  '(version 1)(allow default)(deny network*)(allow network* (local ip "localhost:*"))(allow network* (remote ip "localhost:*"))(deny mach-lookup (global-name "com.apple.securityd"))',
];

// Both profiles are disposable. Even the CLI sees only a random loopback
// credential. The launcher is the only process with the upstream API key.
export function stageCodex(env: NodeJS.ProcessEnv, binary: string, origin: string, token: string) {
  const home = env.HOME!;
  writeFileSync(
    join(home, '.koryphaios.json'),
    JSON.stringify({ providers: { codex: { name: 'codex', disabled: false } } }),
    { mode: 0o600, flag: 'wx' },
  );
  const cli = join(home, 'bin', 'codex');
  symlinkSync(binary, cli);
  const config = [
    'cli_auth_credentials_store = "file"',
    'model_provider = "probe"',
    '[model_providers.probe]',
    'name = "Evidence"',
    'base_url = "' + origin + '/v1"',
    'experimental_bearer_token = "' + token + '"',
    'wire_api = "responses"',
    'request_max_retries = 0',
    'stream_max_retries = 0',
    '[analytics]',
    'enabled = false',
  ].join('\n');
  const profile = join(home, '.codex');
  for (const dir of [profile, join(home, '.koryphaios', 'codex-home')]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'config.toml'), config, { mode: 0o600, flag: 'wx' });
  }
  writeFileSync(join(profile, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: token }), {
    mode: 0o600,
    flag: 'wx',
  });
  const version = spawnSync(sandbox[0], [...sandbox.slice(1), cli, '--version'], {
    cwd: env.PROJECT_ROOT,
    env: { ...env, PATH: join(home, 'bin') },
    timeout: 5000,
    encoding: 'utf8',
  });
  check(
    version.status === 0 && version.stdout.trim() === 'codex-cli 0.174.0',
    'Expected sandboxed Codex CLI 0.174.0',
  );
}

export function codexGateway(
  target: SmokeTarget,
  marker: string,
  mode: { key: string } | { fixture: true },
) {
  if ('key' in mode) check(mode.key.trim(), 'Missing Codex evidence API key');
  const token = crypto.randomUUID();
  const abort = new AbortController();
  let calls = 0;
  let failed = false;
  let readCallId: string | undefined;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      try {
        check(
          !failed &&
            request.method === 'POST' &&
            new URL(request.url).pathname === '/v1/responses' &&
            request.headers.get('authorization') === 'Bearer ' + token,
          'Wrong Codex operation',
        );
        const body = await request.json();
        check(
          body.model === target.model && body.stream === true && Array.isArray(body.input),
          'Wrong Codex request',
        );
        const read = target.tools && calls === 0;
        check(++calls <= (target.tools ? 2 : 1), 'Unexpected Codex retry');
        if (calls === 2)
          check(
            body.input.some(
              (item: { type: string; call_id?: string; output?: unknown }) =>
                item.type === 'function_call_output' &&
                !!readCallId &&
                item.call_id === readCallId &&
                JSON.stringify(item.output)?.includes(marker),
            ),
            'No tool round trip',
          );
        // Codex defers MCP schemas via tool_search. Expose the one permitted
        // operation directly and withhold all native and discovery tools.
        body.tools = read
          ? [
              {
                type: 'namespace',
                name: 'mcp__kory',
                description: 'Kory tools',
                tools: [
                  {
                    type: 'function',
                    name: 'kory__read_file',
                    description: 'Read probe.txt',
                    parameters: {
                      type: 'object',
                      properties: { path: { type: 'string', enum: ['probe.txt'] } },
                      required: ['path'],
                      additionalProperties: false,
                    },
                    strict: true,
                  },
                ],
              },
            ]
          : [];
        body.parallel_tool_calls = false;
        body.store = false;
        const response =
          'fixture' in mode
            ? simulatedResponse(read, marker)
            : await fetch('https://api.openai.com/v1/responses', {
                method: 'POST',
                headers: {
                  authorization: 'Bearer ' + mode.key,
                  'content-type': 'application/json',
                },
                body: JSON.stringify(body),
                redirect: 'error',
                signal: AbortSignal.any([request.signal, abort.signal, AbortSignal.timeout(60000)]),
              });
        check(
          response.ok && response.headers.get('content-type')?.startsWith('text/event-stream'),
          'Invalid Responses stream',
        );
        // Validate the full stream before allowing the app-server to act on it.
        const stream = await response.text();
        readCallId = validateCodexStream(stream, read);
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
      } catch {
        failed = true;
        return new Response(null, { status: 403 });
      }
    },
  });
  return {
    server,
    token,
    failed: () => failed,
    close: async () => {
      abort.abort();
      await server.stop(true);
    },
    verified: () => !failed && calls === (target.tools ? 2 : 1),
  };
}

export function validateCodexStream(stream: string, read: boolean) {
  let calls = 0;
  let complete = false;
  let id: string | undefined;
  for (const line of stream.split(/\r?\n/)) {
    if (!line || line.startsWith('event:') || line.startsWith(':')) continue;
    check(line.startsWith('data:'), 'Unexpected Codex stream framing');
    const data = line.slice(5).trim();
    if (data === '[DONE]') continue;
    const { type, item, response } = JSON.parse(data);
    check(!complete, 'Unexpected extra Codex event');
    if (item && item.type !== 'reasoning' && item.type !== 'message') {
      check(
        read &&
          item.type === 'function_call' &&
          item.namespace === 'mcp__kory' &&
          item.name === 'kory__read_file',
        'Unexpected Codex tool',
      );
      if (type === 'response.output_item.done') {
        check(typeof item.call_id === 'string' && item.call_id, 'Missing Codex call id');
        id = item.call_id;
        const args = JSON.parse(item.arguments);
        check(
          ++calls === 1 && Object.keys(args).length === 1 && args.path === 'probe.txt',
          'Wrong Codex tool arguments',
        );
      }
    }
    if (type === 'response.completed') complete = response.status === 'completed';
  }
  check(complete && calls === Number(read), 'Incomplete Codex stream');
  return id;
}

function simulatedResponse(read: boolean, marker: string) {
  const id = read ? 'resp_read' : 'resp_answer';
  const item = read
    ? {
        id: 'fc_read',
        type: 'function_call',
        call_id: 'call_read',
        namespace: 'mcp__kory',
        name: 'kory__read_file',
        arguments: JSON.stringify({ path: 'probe.txt' }),
        status: 'completed',
      }
    : {
        id: 'msg_answer',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: marker, annotations: [] }],
      };
  const events = [
    { type: 'response.created', response: { id } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: read ? { ...item, arguments: '', status: 'in_progress' } : { ...item, content: [] },
    },
    {
      type: read ? 'response.function_call_arguments.delta' : 'response.output_text.delta',
      output_index: 0,
      item_id: item.id,
      content_index: 0,
      delta: read ? item.arguments : marker,
    },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id,
        status: 'completed',
        output: [item],
        usage: { input_tokens: 10, output_tokens: 8, total_tokens: 18 },
      },
    },
  ];
  return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}
