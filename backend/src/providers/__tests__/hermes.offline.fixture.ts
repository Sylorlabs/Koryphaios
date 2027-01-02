import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ProviderConfig } from '@koryphaios/shared';
import { canonicalizePath, isContainedBy } from '../../runtime/platform';
import { HermesCliProvider } from '../hermes-cli';
const [, , role, version, binary, personalHome] = process.argv;
const root = homedir();
assert(
  personalHome &&
    root === process.env.KORY_HERMES_OFFLINE_ROOT &&
    process.cwd() === join(root, 'workspace'),
);
assert(role === 'manager' || role === 'worker');

const { initDb } = await import('../../db');
await initDb();
const { finished, request, managedTextExchange, priorityQueue } =
  await import('../../../scripts/provider-evidence/scenarios');
const { marker } = await import('../../../scripts/provider-evidence/http');

// The source installer scopes Python dependency selection to HERMES_HOME.
// Reuse just the installed interpreter and libraries, keeping leases in scratch.
const installed = join(personalHome, '.hermes');
const source = join(installed, 'hermes-agent');
const key = createHash('sha256').update(source).digest('hex').slice(0, 16);
const packages = join(installed, 'installs', key);
const env = canonicalizePath(
  JSON.parse(readFileSync(join(packages, 'facts.json'), 'utf8')).packages.venv.environment,
);
assert(isContainedBy(join(packages, 'environments'), env));
const local = join(root, '.hermes', 'installs', key);
const venv = join(local, 'environments', 'fixture', 'venv');
mkdirSync(venv, { recursive: true });
for (const path of ['lib', 'bin', 'pyvenv.cfg']) symlinkSync(join(env, path), join(venv, path));
writeFileSync(
  join(local, 'facts.json'),
  JSON.stringify({ schema: 1, packages: { venv: { environment: venv } } }),
);
writeFileSync(join(root, '.hermes', 'config.yaml'), '{}');
const python = canonicalizePath(join(env, 'bin/python'));
const pythonRoot = dirname(dirname(python));
assert(isContainedBy(join(installed, 'tools'), pythonRoot));
const profile = `(version 1)(allow default)
(deny file-write* network*)
(deny file-read* (subpath "/System/Volumes/Data/Users") (subpath (param "PERSONAL")))
(deny file-read* (subpath "/Users")(subpath "/Volumes")(subpath "/Network")(subpath "/private/var/folders")(subpath "/private/var/root")(subpath "/private/tmp")(subpath "/private/var/tmp"))
(allow file-read* (literal (param "CLI")) (subpath (param "PYTHON")) (subpath (param "VENV")) (subpath (param "SOURCE")))
(deny file-read* (regex #"/[.]env($|[.])") (regex #"/[.]git(/|$)"))
(allow file-read* file-write* (subpath (param "ROOT")) (literal "/dev/null"))
(deny file-write* (literal (param "WRAPPER")) (literal (param "PROFILE")))
(deny process-exec (literal "/usr/bin/security"))
(deny mach-lookup (global-name "com.apple.securityd")(global-name "com.apple.secd"))
(allow network-outbound (remote ip (param "GATEWAY")))`;
writeFileSync(join(root, 'profile'), profile);
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const wrapper = join(root, 'workspace', 'hermes');
// One CLI process per submit. Validate both the input and the response
// at each checkpoint, including A's partial output before enqueueing.
const sequence = ['tool', 'result', 'A', 'D', 'B', 'C', 'cancel'];
let stage = 0;
// Hermes stream-json uses the gateway protocol. An explicit URL skips
// daemon discovery and startup. Only the gateway is scripted.
let release: (() => void) | undefined;
const gateway = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(req, server) {
    if (!server.upgrade(req)) return new Response(null, { status: 403 });
  },
  websocket: {
    message(ws, data) {
      const { id, method, params } = JSON.parse(String(data));
      const respond = (result: unknown) => ws.send(JSON.stringify({ jsonrpc: '2.0', id, result }));
      const session_id = 'fixture-' + stage;
      const admission_id = 'prompt-' + stage;
      const event = (type: string, text: string) =>
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'event',
            params: { session_id, admission_id, type, payload: { text, outcome: 'completed' } },
          }),
        );
      switch (method) {
        case 'runtime.describe':
          respond({ session_create: { sources: ['oneshot'], parameters: ['model', 'cwd'] } });
          break;
        case 'session.create':
          assert.equal(params.model, 'local');
          assert.equal(params.cwd, process.cwd());
          respond({ stored_session_id: session_id });
          break;
        case 'prompt.submit': {
          assert.equal(params.session_id, session_id);
          const tool = 'evidence_' + role + '_probe';
          respond({ admission_id });
          const step = sequence[stage++];
          assert(step, 'Unexpected extra prompt');
          const reply = (text: string) => {
            event('message.delta', text);
            event('message.complete', text);
          };
          if (step === 'tool' || step === 'result') {
            assert(params.text.includes('probe-tools'));
            assert(params.text.includes(tool) && !params.text.includes('unavailable_tool'));
            if (step === 'result') {
              assert(params.text.includes('returned-value') && params.text.includes('"step":1'));
              reply(marker);
            } else
              reply(
                '<<TOOL_CALL>>' +
                  JSON.stringify({ tool, arguments: { step: 1 } }) +
                  '<<END_TOOL_CALL>>',
              );
          } else if (step === 'cancel') {
            assert(params.text.includes('probe-cancel'));
            event('message.delta', 'pending');
          } else {
            assert.deepEqual(params.text.match(/probe-[A-D]/g), ['probe-' + step]);
            if (step === 'A') {
              event('message.delta', 'fixture-');
              release = () => {
                event('message.delta', 'ok');
                event('message.complete', marker);
              };
            } else reply('ack-' + step);
          }
          break;
        }
        case 'prompt.receipt':
          respond({ result: { completed: true } });
          break;
        default:
          assert.fail('Unexpected RPC ' + method);
      }
    },
  },
});
try {
  writeFileSync(
    wrapper,
    `#!/bin/sh
HOME=${quote(root)}
echo $$ > "$HOME/pid"
exec /usr/bin/env -i HOME="$HOME" TMPDIR="$HOME" PATH=/usr/bin:/bin HERMES_HOME="$HOME/.hermes" HERMES_DISABLE_LAZY_INSTALLS=1 HERMES_TUI_GATEWAY_URL=ws://127.0.0.1:${gateway.port} /usr/bin/sandbox-exec -D PERSONAL=${quote(personalHome)} -D WRAPPER="$0" -D PROFILE="$HOME/profile" -D ROOT="$HOME" -D CLI=${quote(binary)} -D PYTHON=${quote(pythonRoot)} -D VENV=${quote(env)} -D SOURCE=${quote(source)} -D GATEWAY=localhost:${gateway.port} -f "$HOME/profile" ${quote(binary)} "$@"
`,
    { mode: 0o700 },
  );
  const check = spawnSync(wrapper, ['--version'], { encoding: 'utf8', timeout: 8000 });
  assert.equal(check.status, 0, check.stderr);
  assert.equal(check.stdout.split(/\s+/)[2], 'v' + version);
  const adapter = new HermesCliProvider({ name: 'hermes' } as ProviderConfig);
  // An unknown explicit account must not spawn the wrapper or contact the fixture gateway.
  const unavailable = [];
  for await (const event of adapter.streamResponse({ ...request(role, 'local', 'do-not-send', crypto.randomUUID()), accountId: 'synthetic-missing-account' })) unavailable.push(event);
  assert(unavailable.some(event => event.type === 'error' && event.error?.includes('Selected Hermes account is unavailable')));
  assert.equal(stage, 0);
  await managedTextExchange(adapter, request(role, 'local', 'tools', crypto.randomUUID()), []);
  assert.equal(sequence[stage], 'A');
  await priorityQueue(role, [], async (letter, sessionId, hold) => {
    const events = [];
    for await (const e of adapter.streamResponse(request(role, 'local', letter, sessionId))) {
      events.push(e);
      if (e.type === 'content_delta' && e.content === 'fixture-' && letter === 'A') {
        assert(release);
        await hold();
        release();
        release = undefined;
      }
    }
    finished(events, letter === 'A' ? marker : 'ack-' + letter);
    assert.equal(events.at(-1)?.finishReason, 'end_turn');
  });
  assert.equal(sequence[stage], 'cancel');
  const req = request(role, 'local', 'cancel', crypto.randomUUID());
  // Every wrapper uses exec so the PID belongs to the real CLI on receipt
  // of 'pending'. Signal zero observes liveness without terminating it.
  const cancel = new AbortController();
  let pid = 0;
  let start = 0;
  for await (const e of adapter.streamResponse({
    ...req,
    signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(8000)]),
  })) {
    assert(e.type !== 'complete' && e.type !== 'error');
    if (e.type === 'content_delta') {
      assert.equal(e.content, 'pending');
      assert(!cancel.signal.aborted);
      pid = Number(readFileSync(join(root, 'pid'), 'utf8'));
      assert(pid > 1);
      process.kill(pid, 0);
      start = performance.now();
      cancel.abort();
    }
  }
  assert(cancel.signal.aborted);
  assert.equal(stage, sequence.length);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert(performance.now() - start < 5000);
} catch (err) {
  writeFileSync(
    join(root, 'failure'),
    err instanceof Error ? (err.stack ?? err.message) : String(err),
  );
  throw err;
} finally {
  gateway.stop(true);
}
writeFileSync(join(root, 'verified'), sequence.join(','));
