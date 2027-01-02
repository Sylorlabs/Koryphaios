import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ProviderConfig } from '@koryphaios/shared';
import { withBridge } from '../../../scripts/provider-evidence/bridge';
import { canonicalizePath } from '../../runtime/platform';
import { BUILTIN_ACP_CLI_BY_PROVIDER, BuiltinAcpCliProvider } from '../acp/builtin-cli-provider';
import { ACP_DEFAULT_MODEL_ID } from '../acp/provider';
import type { StreamRequest } from '../types';

const [, , provider, role, version, binary, personalHome] = process.argv;
const root = homedir();
assert(personalHome && provider === 'junie');
assert.equal(process.env.KORYPHAIOS_DATA_DIR, join(root, 'data'));
assert(root === process.env.KORY_JUNIE_OFFLINE_ROOT && process.cwd() === join(root, 'workspace'));
assert(role === 'manager' || role === 'worker');
const req: StreamRequest = {
  harnessRole: role,
  model: ACP_DEFAULT_MODEL_ID,
  sessionId: crypto.randomUUID(),
  workingDirectory: process.cwd(),
  systemPrompt: 'Offline fixture',
  messages: [],
};
const model = 'gpt-5.4';
const key = 'only-valid-on-the-local-fixture';
const inputs: string[][] = [];
const cancel = new AbortController();
let cancelledAt = 0;
let hold: (() => Promise<void>) | undefined;
let answer = '';
let failure: unknown;
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    assert.equal(request.headers.get('authorization'), 'Bearer ' + key);
    if (path === '/v1/model/info' && request.method === 'GET')
      return Response.json({
        data: [
          {
            model_name: model,
            litellm_params: { model: 'openai/' + model },
            model_info: {
              id: model,
              base_model: model,
              mode: 'chat',
              litellm_provider: 'openai',
              max_input_tokens: 100000,
              max_output_tokens: 16000,
              supports_function_calling: true,
            },
          },
        ],
      });
    assert.equal(path, '/v1/chat/completions');
    assert.equal(request.method, 'POST');
    const body = (await request.json()) as {
      model: string;
      stream: boolean;
      messages: { role: string; content: string; tool_call_id?: string }[];
      tools?: { function: { name: string } }[];
    };
    assert.equal(body.model, model);
    const reply = (message: Record<string, unknown>) =>
      Response.json({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        model,
        created: 123,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', ...message },
            finish_reason: message.tool_calls ? 'tool_calls' : 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      });

    // Junie performs tool filtering and generates step summaries and titles
    // through the same LiteLLM endpoint. Only tool-bearing turns drive the queue.
    if (!body.tools?.length) {
      const instruction = body.messages[0].content;
      if (instruction.includes('capability filter')) {
        assert(instruction.includes('1. **kory_kory__read_file**'));
        return reply({ content: '1' });
      }
      if (instruction.includes('task step summarizer')) {
        assert(answer && JSON.stringify(body.messages).includes(answer));
        return reply({ content: 'Read ' + answer });
      }
      return reply({ content: 'Offline title' });
    }
    assert.equal(body.stream, false);
    const messages = JSON.stringify(body.messages);
    assert(messages.includes('offline-' + role));
    const names = body.tools.map((t) => t.function.name);
    inputs.push(messages.match(/probe-[A-D]/g) ?? []);
    const id = inputs.length;
    const tool = (name: string, args: Record<string, unknown>) =>
      reply({
        content: null,
        tool_calls: [
          {
            id: 'tool_' + id,
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      });
    if (id === 1) {
      const read = 'mcp_kory_kory__read_file';
      assert(names.includes(read));
      return tool(read, { path: 'fixture.txt' });
    }
    if (id === 2) {
      const result = body.messages.at(-1);
      assert(result?.role === 'tool' && result.tool_call_id === 'tool_1');
      assert(answer && JSON.stringify(result.content).includes(answer));
      // Hold the continuation until B, C and the priority fallback have been saved.
      assert(hold);
      await hold();
    }
    if (id === 6) {
      assert(messages.includes('cancel-now'));
      cancelledAt = performance.now();
      cancel.abort();
      return new Response(new ReadableStream());
    }
    assert(id < 6 && names.includes('answer'));
    return tool('answer', { full_answer: ['', '', 'fixture-ok', 'ack-D', 'ack-B', 'ack-C'][id] });
  },
  error(e) {
    failure ??= e;
    return new Response(null, { status: 403 });
  },
});
try {
  await withBridge(req, [], async (value) => {
    answer = value;
    // JVM realpath resolution needs metadata on the parent directories.
    const app = join(dirname(binary), 'Applications/junie.app');
    const parents = new Set<string>();
    for (const path of [app, root, process.execPath]) {
      for (let dir = dirname(path); dir !== '/'; dir = dirname(dir)) parents.add(dir);
    }
    const profile = `(version 1)(allow default)
(deny file-write* network*)
(deny file-read* (subpath "/System/Volumes/Data/Users")(subpath (param "PERSONAL")))
(deny file-read* (subpath "/Users")(subpath "/Volumes")(subpath "/Network")(subpath "/private/var/folders")(subpath "/private/var/root")(subpath "/private/tmp")(subpath "/private/var/tmp"))
(allow file-read-metadata ${[...parents].map((dir) => `(literal ${JSON.stringify(dir)})`).join(' ')})
(allow file-read* (literal (param "CLI")) (subpath (param "APP")) (literal (param "BUN")))
(allow file-read* file-write* (subpath (param "ROOT")) (literal "/dev/null"))
(deny file-write* (literal (param "WRAPPER")) (literal (param "PROFILE")))
(deny process-exec (literal "/usr/bin/security"))
(deny mach-lookup (global-name "com.apple.securityd")(global-name "com.apple.secd"))
(allow network-outbound (remote ip "localhost:${server.port}") (remote ip "localhost:${process.env.KORYPHAIOS_PORT}"))`;
    writeFileSync(join(root, 'profile'), profile);
    const wrapper = join(root, 'junie');
    const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
    writeFileSync(
      wrapper,
      `#!/bin/sh
if [ "$1" = --acp=true ]; then echo "$$" >> "$HOME/acp-pids"; fi
export JAVA_TOOL_OPTIONS="-Duser.home=$HOME -Djava.io.tmpdir=$HOME -Djava.net.preferIPv4Stack=true"
exec /usr/bin/sandbox-exec -D PERSONAL=${quote(personalHome)} -D WRAPPER="$0" -D PROFILE="$HOME/profile" -D ROOT="$HOME" -D CLI=${quote(binary)} -D APP=${quote(app)} -D BUN=${quote(canonicalizePath(process.execPath))} -f "$HOME/profile" ${quote(binary)} "$@" --skip-update-check --share-anonymous-statistics=false --provider=litellm --litellm-url=${server.url.origin} --litellm-api-key=${key} --model=${model}
`,
      { mode: 0o700 },
    );
    process.env.PATH = root + ':/usr/bin:/bin';
    const check = spawnSync(wrapper, ['--version'], { encoding: 'utf8', timeout: 5000 });
    assert.equal(check.status, 0, check.stderr);
    assert.equal(check.stdout.trim(), 'Junie version: ' + version + ' (3659.7)');
    const adapter = new BuiltinAcpCliProvider(
      { name: 'junie' } as ProviderConfig,
      BUILTIN_ACP_CLI_BY_PROVIDER.get('junie')!,
    );
    assert.equal(adapter.resolveLaunch()?.command, wrapper);
    const { initDb } = await import('../../db');
    await initDb();
    const { finished, priorityQueue } =
      await import('../../../scripts/provider-evidence/scenarios');
    await priorityQueue(role, [], async (letter, sessionId, checkpoint) => {
      req.sessionId = sessionId;
      hold = checkpoint;
      const signal = AbortSignal.timeout(13000);
      const events = await Array.fromAsync(
        adapter.streamResponse({
          ...req,
          signal,
          messages: [{ role: 'user', content: 'offline-' + role + ' probe-' + letter }],
        }),
      );
      if (failure) throw failure;
      assert(!signal.aborted);
      finished(events, (letter === 'A' ? 'fixture-ok' : 'ack-' + letter) + '\n\n');
      assert.equal(events.at(-1)?.finishReason, 'end_turn');
      const executed = events.filter((e) => e.type === 'tool_executed');
      assert.equal(executed.length, letter === 'A' ? 1 : 0);
      if (letter === 'A') {
        assert.equal(executed[0].isError, false);
        assert.equal(executed[0].toolOutput, 'Read ' + answer);
      }
    });
    assert.deepEqual(inputs, [['probe-A'], ['probe-A'], ['probe-D'], ['probe-B'], ['probe-C']]);
    req.signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(13000)]);
    req.messages = [{ role: 'user', content: 'offline-' + role + ' cancel-now' }];
    for await (const event of adapter.streamResponse(req))
      assert(event.type !== 'complete' && event.type !== 'error');
    if (failure) throw failure;
    assert(cancel.signal.aborted);
    assert.equal(inputs.length, 6);
    const pids = readFileSync(join(root, 'acp-pids'), 'utf8').trim().split('\n').map(Number);
    assert.equal(pids.length, 5);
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
    assert(performance.now() - cancelledAt < 5000, 'CLI did not stop promptly');
  });
} finally {
  server.stop(true);
}
console.log('Junie offline verified');
process.exit(0);
