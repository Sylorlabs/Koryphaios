import assert from 'node:assert/strict';
import { spawn, spawnSync, type SpawnOptions } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ProviderConfig } from '@koryphaios/shared';
import { withBridge } from '../../../scripts/provider-evidence/bridge';
import { ClaudeCodeProvider } from '../claude-code';
import type { StreamRequest } from '../types';
import { CliOfflineQueue } from './cli-offline-queue.fixture';

const [, , role, version, binary] = process.argv;
const root = homedir();
assert(root === process.env.KORY_CLAUDE_OFFLINE_ROOT && process.cwd() === join(root, 'workspace'));
assert(role === 'manager' || role === 'worker');
const key = 'only-valid-on-the-local-fixture';
const cancel = new AbortController();
const queue = new CliOfflineQueue();
let answer = '';
const model = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path !== '/v1/messages' || req.method !== 'POST' || req.headers.get('x-api-key') !== key)
      return new Response(null, { status: 403 });
    const body = (await req.json()) as {
      model: string;
      stream: boolean;
      messages: unknown[];
      tools: { name: string }[];
    };
    const messages = JSON.stringify(body.messages);
    if (!body.stream || !messages.includes('offline-' + role))
      return new Response(null, { status: 400 });
    const reply = queue.next(messages, answer);
    if (reply.text === 'tool') {
      const tool = body.tools.find((t) => t.name === 'mcp__kory__kory__read_file');
      assert(tool);
      return stream(body.model, reply, tool.name);
    }
    return stream(body.model, reply);
  },
});
function stream(
  model: string,
  { id, text, remainder }: ReturnType<CliOfflineQueue['next']>,
  name?: string,
) {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'msg_' + id,
        type: 'message',
        model,
        role: 'assistant',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 7, output_tokens: 1 },
      },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: name
        ? { type: 'tool_use', id: 'toolu_read', name, input: {} }
        : { type: 'text', text: '' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: name
        ? { type: 'input_json_delta', partial_json: JSON.stringify({ path: 'fixture.txt' }) }
        : {
            type: 'text_delta',
            text,
          },
    },
  ];
  const tail = [
    ...(remainder
      ? [{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: remainder } }]
      : []),
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: name ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 5 },
    },
    { type: 'message_stop' },
  ];
  const encode = (items: { type: string }[]) =>
    items.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join('');
  return queue.response(encode(events), encode(tail));
}

process.env.ANTHROPIC_BASE_URL = model.url.origin;
process.env.ANTHROPIC_API_KEY = key;
const req: StreamRequest = {
  harnessRole: role,
  model: 'opus',
  sessionId: crypto.randomUUID(),
  workingDirectory: process.cwd(),
  systemPrompt: 'Offline fixture',
  messages: [{ role: 'user', content: 'offline-' + role }],
};
try {
  await withBridge(req, [], async (value) => {
    answer = value;
    // Apply the same Seatbelt profile to the version and catalog probes,
    // inference processes, and inherited stdio MCP bridge. Only the two
    // ephemeral test ports are reachable. Never pass through the caller's env.
    const profile = `(version 1)(allow default)
  (deny file-write*)
  (allow file-write* (subpath (param "ROOT")) (literal "/dev/null"))
  (deny file* (subpath "/Users") (subpath "/private/var/root") (subpath "/Volumes") (subpath "/Network"))
  (deny process-exec (literal "/usr/bin/security"))
  (deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.secd"))
  (deny network*)
  (allow network-outbound (remote ip "localhost:${model.port}") (remote ip "localhost:${Number(process.env.KORYPHAIOS_PORT)}"))`;
    const prefix = ['-D', 'ROOT=' + root, '-p', profile, binary];
    const env = {
      XDG_CONFIG_HOME: join(root, 'config'),
      XDG_STATE_HOME: join(root, 'state'),
      XDG_CACHE_HOME: join(root, 'cache'),
      XDG_DATA_HOME: join(root, 'share'),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      ENABLE_TOOL_SEARCH: 'false',
    };
    const check = spawnSync('/usr/bin/sandbox-exec', [...prefix, '--version'], {
      env: { ...env, HOME: root, PATH: '/usr/bin:/bin', TMPDIR: root },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(check.status, 0, check.stderr);
    assert.equal(check.stdout.trim(), version + ' (Claude Code)');
    const exits: Promise<void>[] = [];
    let cancelledAt = 0;
    let turns = 0;
    const launch = (cmd: string, args: string[], opts: SpawnOptions) => {
      assert.equal(cmd, 'claude');
      if (args.includes('--include-partial-messages')) turns++;
      const child = spawn('/usr/bin/sandbox-exec', [...prefix, ...args], {
        ...opts,
        env: { ...opts.env, ...env },
      });
      exits.push(new Promise((resolve) => child.once('exit', () => resolve())));
      return child;
    };
    const adapter = new ClaudeCodeProvider(
      { name: 'claude' } as ProviderConfig,
      launch as typeof spawn,
    );
    const events = await queue.run(adapter, req, role);
    const executed = events.filter((e) => e.type === 'tool_executed');
    assert.equal(executed.length, 1);
    assert.equal(executed[0].toolCallId, 'toolu_read');
    assert.equal(executed[0].toolOutput, answer);
    assert.equal(executed[0].isError, false);
    assert(!events.some((e) => e.type === 'error'));
    req.signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(10000)]);
    req.messages = [{ role: 'user', content: 'offline-' + role + ' cancel-now' }];
    for await (const event of adapter.streamResponse(req)) {
      assert(event.type !== 'complete' && event.type !== 'error');
      if (event.type === 'content_delta') {
        assert.equal(event.content, 'pending');
        assert(!cancel.signal.aborted);
        cancelledAt = performance.now();
        cancel.abort();
      }
    }
    assert(cancel.signal.aborted);
    queue.verifyCancellation();
    assert.equal(turns, 5);
    await Promise.all(exits);
    assert(performance.now() - cancelledAt < 5000, 'CLI did not stop promptly');
  });
} finally {
  model.stop(true);
}
// All observed children exited. Skip the model cache's leftover probe timers.
console.log('Claude offline verified');
process.exit(0);
