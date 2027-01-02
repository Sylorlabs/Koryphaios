import assert from 'node:assert/strict';
import { spawn, spawnSync, type SpawnOptions } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ProviderConfig } from '@koryphaios/shared';
import { withBridge } from '../../../scripts/provider-evidence/bridge';
import { canonicalizePath } from '../../runtime/platform';
import { OpenCodeCliProvider } from '../opencode-cli';
import type { StreamRequest } from '../types';
import { CliOfflineQueue } from './cli-offline-queue.fixture';
const [, , provider, role, version, binary, personalHome] = process.argv;
const root = homedir();
assert(personalHome);
assert(provider === 'acp:fixture' || provider === 'opencode');
assert.equal(process.env.KORYPHAIOS_DATA_DIR, join(root, 'data'));
assert(
  root === process.env.KORY_OPENCODE_OFFLINE_ROOT && process.cwd() === join(root, 'workspace'),
);
assert(role === 'manager' || role === 'worker');
async function registeredAgent(command: string, model: string) {
  const { validateAcpAgentInput } = await import('../acp/agent-definitions');
  const { saveAcpAgent, saveAcpProbeVerdict } = await import('../acp/agent-store');
  const { probeAcpAgent } = await import('../acp/probe');
  const { AcpAgentProvider } = await import('../acp/provider');
  const { ProviderRegistry } = await import('../registry');
  const { env, ...input } = validateAcpAgentInput({
    id: 'fixture',
    label: 'OpenCode',
    command,
    args: ['acp'],
    cwdPolicy: 'workspace',
    permissionProfile: 'bridge-only',
  });
  const def = {
    ...input,
    envNames: Object.keys(env),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  saveAcpAgent(def, env);
  const verdict = await probeAcpAgent(def);
  assert(verdict.ok, verdict.error);
  assert.equal(verdict.protocolVersion, 1);
  assert(verdict.models.includes(model));
  saveAcpProbeVerdict(def.id, verdict);
  const registry = new ProviderRegistry();
  const adapter = registry.resolveProvider(model, 'acp:fixture');
  assert(adapter instanceof AcpAgentProvider && adapter.isAvailable());
  assert.equal(adapter.name, 'acp:fixture');
  assert.equal(adapter, registry.get('acp:fixture'));
  return adapter;
}

const key = 'only-valid-on-the-local-fixture';
const cancel = new AbortController();
const queue = new CliOfflineQueue();
let answer = '';
const model = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    if (
      req.method !== 'POST' ||
      new URL(req.url).pathname !== '/v1/chat/completions' ||
      req.headers.get('authorization') !== 'Bearer ' + key
    )
      return new Response(null, { status: 403 });
    const body = (await req.json()) as {
      model: string;
      stream: boolean;
      messages: unknown[];
      tools: { function: { name: string } }[];
    };
    const messages = JSON.stringify(body.messages);
    if (body.model !== 'local' || !body.stream || !messages.includes('offline-' + role))
      return new Response(null, { status: 403 });
    // OpenCode independently requests a session title without a tool list.
    if (!body.tools)
      return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    const { id, text, remainder } = queue.next(messages, answer);
    let chunk: Record<string, unknown>;
    if (text === 'tool') {
      const name = body.tools.find((t) => t.function.name === 'execute')?.function.name;
      assert(name);
      chunk = {
        tool_calls: [
          {
            index: 0,
            id: 'toolu_read',
            type: 'function',
            function: {
              name,
              arguments: JSON.stringify({
                code: "return await tools.kory.kory__read_file({path:'fixture.txt'})",
              }),
            },
          },
        ],
      };
    } else {
      chunk = { content: text };
    }
    const encode = (delta: Record<string, unknown>, i: number) =>
      'data: ' +
      JSON.stringify({
        id: 'test-' + id,
        object: 'chat.completion.chunk',
        created: 123,
        model: body.model,
        choices: [
          {
            index: 0,
            delta,
            finish_reason: i === 0 ? null : text === 'tool' ? 'tool_calls' : 'stop',
          },
        ],
      }) +
      '\n\n';
    const tail = remainder ? encode({ content: remainder }, 0) : '';
    return queue.response(encode(chunk, 0), tail + encode({}, 1) + 'data: [DONE]\n\n');
  },
});
const req: StreamRequest = {
  harnessRole: role,
  model: 'fixture/local',
  sessionId: crypto.randomUUID(),
  workingDirectory: process.cwd(),
  systemPrompt: 'Offline fixture',
  messages: [{ role: 'user', content: 'offline-' + role }],
};
try {
  await withBridge(req, [], async (value) => {
    answer = value;
    // The ACP CLI starts its own standalone server on an ephemeral loopback port.
    // Keep both ends on loopback. Catalog probes use execFile outside the ACP
    // spawn seam, so install the same sandbox wrapper for every CLI invocation.
    const profile = `(version 1)(allow default)
(deny file-write* network*)
(deny file-read* (subpath "/System/Volumes/Data/Users") (subpath (param "PERSONAL")))
(deny file-read* (subpath "/Users")(subpath "/Volumes")(subpath "/Network")(subpath "/private/var/folders")(subpath "/private/var/root")(subpath "/private/tmp")(subpath "/private/var/tmp"))
(allow file-read* (literal (param "CLI")) (literal (param "BUN")))
(allow file-read* file-write* (subpath (param "ROOT")) (literal "/dev/null"))
(deny file-write* (literal (param "WRAPPER")) (literal (param "PROFILE")))
(deny process-exec (literal "/usr/bin/security"))
(deny mach-lookup (global-name "com.apple.securityd")(global-name "com.apple.secd"))
(allow network-bind network-inbound (local ip "localhost:*"))
(allow network* (subpath (param "ROOT")))
(allow network-outbound (remote ip "localhost:*"))`;
    writeFileSync(join(root, 'profile'), profile);
    writeFileSync(
      join(root, 'opencode.json'),
      JSON.stringify({
        model: req.model,
        small_model: req.model,
        enabled_providers: ['fixture'],
        provider: {
          fixture: {
            npm: '@ai-sdk/openai-compatible',
            name: 'Fixture',
            options: { baseURL: model.url.origin + '/v1', apiKey: key },
            models: { local: { name: 'Local', limit: { context: 32000, output: 4000 } } },
          },
        },
      }),
    );
    const wrapper = join(root, 'workspace', 'opencode');
    const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
    writeFileSync(
      wrapper,
      `#!/bin/sh
if [ "$1" = acp ]; then echo "$$" >> "$HOME/acp-pids"; fi
export OPENCODE_DISABLE_MODELS_FETCH=true OPENCODE_DISABLE_AUTOUPDATE=true OPENCODE_CONFIG="$HOME/opencode.json"
exec /usr/bin/sandbox-exec -D PERSONAL=${quote(personalHome)} -D WRAPPER="$0" -D PROFILE="$HOME/profile" -D ROOT="$HOME" -D CLI=${quote(binary)} -D BUN=${quote(canonicalizePath(process.execPath))} -f "$HOME/profile" ${quote(binary)} "$@"
`,
      { mode: 0o700 },
    );
    if (provider === 'opencode') process.env.KORY_OPENCODE_BIN = wrapper;
    const check = spawnSync(wrapper, ['--version'], { encoding: 'utf8', timeout: 5000 });
    assert.equal(check.status, 0, check.stderr);
    assert.equal(check.stdout.trim(), 'opencode v' + version);
    const exits: Promise<void>[] = [];
    let cancelledAt = 0;
    const launch = (cmd: string, args: string[], opts: SpawnOptions) => {
      assert.equal(cmd, wrapper);
      const child = spawn(cmd, args, opts);
      exits.push(new Promise((resolve) => child.once('exit', () => resolve())));
      return child;
    };
    const adapter =
      provider === 'acp:fixture'
        ? await registeredAgent(wrapper, req.model)
        : new OpenCodeCliProvider({ name: 'opencode' } as ProviderConfig, launch as typeof spawn);
    const events = await queue.run(adapter, req, role);
    const executed = events.filter((e) => e.type === 'tool_executed');
    assert.equal(executed.length, 1);
    assert.equal(executed[0].toolCallId, 'toolu_read:kory.kory__read_file');
    assert(executed[0].toolOutput?.includes(answer));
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
    if (provider === 'acp:fixture') {
      // The registered adapter has no spawn injection seam. The wrapper execs
      // sandbox-exec in place so we can observe the probe and five turn PIDs.
      const pids = readFileSync(join(root, 'acp-pids'), 'utf8').trim().split('\n').map(Number);
      assert.equal(pids.length, 6);
      for (const pid of pids) {
        assert(Number.isInteger(pid) && pid > 1);
        while (performance.now() - cancelledAt < 5000) {
          try {
            process.kill(pid, 0);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ESRCH') break;
            throw e;
          }
          await Bun.sleep(20);
        }
      }
    } else {
      assert.equal(exits.length, 5);
      await Promise.all(exits);
    }
    assert(performance.now() - cancelledAt < 5000, 'CLI did not stop promptly');
  });
} finally {
  model.stop(true);
}
// All observed children exited. Skip the model cache's leftover probe timers.
console.log('OpenCode offline verified');
process.exit(0);
