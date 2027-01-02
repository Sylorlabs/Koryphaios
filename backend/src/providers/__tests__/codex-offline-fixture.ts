import { expect } from 'bun:test';
import { mkdtemp, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { findExecutableOnPath, isMac } from '../../runtime/platform';

export const skipOffline = process.env.KORY_TEST_CODEX_OFFLINE !== '1' || !isMac();

// Sandbox the complete Bun child before creating any stdio channels or
// loading provider accounts. Redirect diagnostics to files because the
// sandbox can block Bun's inherited socket pairs on macOS.
export async function runOffline(
  scenario: 'manager' | 'worker' | 'plain' | 'bridge' | 'linked-manager' | 'linked-worker',
) {
  const roleTest = scenario !== 'plain' && scenario !== 'bridge';
  const file = roleTest ? 'codex-manager.fixture.ts' : 'codex-app-server.fixture.ts';
  const binary = process.env.KORY_TEST_CODEX_OFFLINE_BINARY || Bun.which('codex');
  if (!binary) throw new Error('Install Codex CLI 0.174.0 for the offline test');
  const root = await mkdtemp(join(tmpdir(), 'kory-codex-offline-'));
  try {
    await symlink(resolve(binary), join(root, 'codex'));
    // A dangling link would otherwise fall through to another installation.
    if (!findExecutableOnPath('codex', root))
      throw new Error('The requested offline Codex CLI is not executable');
    const stdoutFile = Bun.file(join(root, 'out.log'));
    const stderrFile = Bun.file(join(root, 'err.log'));
    const child = Bun.spawn(
      [
        '/usr/bin/sandbox-exec',
        '-p',
        loopbackOnly,
        process.execPath,
        '--no-env-file',
        join(import.meta.dir, file),
        scenario,
      ],
      {
        cwd: root,
        env: {
          HOME: root,
          USERPROFILE: root,
          PATH: root + ':' + process.env.PATH,
          NODE_ENV: 'test',
          DATABASE_URL: join(root, 'db', 'test.db'),
          KORYPHAIOS_DATA_DIR: join(root, 'data'),
          KORY_WATCHDOG_DISABLED: '1',
          KORY_DISABLE_CLI_AUTODETECT: '1',
          KORY_DISABLE_PROVIDER_AUTODETECT: '1',
          KORY_CODEX_OFFLINE_ROOT: root,
          HTTP_PROXY: 'http://127.0.0.1:1',
          HTTPS_PROXY: 'http://127.0.0.1:1',
          ALL_PROXY: 'http://127.0.0.1:1',
          NO_PROXY: '127.0.0.1,localhost',
        },
        stdout: stdoutFile,
        stderr: stderrFile,
        timeout: roleTest ? 42_000 : 15_000,
      },
    );
    const code = await child.exited;
    const stdout = await stdoutFile.text();
    const stderr = await stderrFile.text();
    if (code)
      throw new Error(
        `Offline ${scenario} exited ${code}\n${stdout.slice(-3000)}\n${stderr.slice(-3000)}`,
      );
    expect(stdout).toContain(
      roleTest ? 'Codex steering verified via ' + scenario : 'Codex steering verified',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const loopbackOnly =
  '(version 1)(allow default)(deny network*)(allow network* (local ip "localhost:*"))(allow network* (remote ip "localhost:*"))';
export function answer(id: string, text: string): Response {
  const item = {
    type: 'message',
    id: 'msg_' + id,
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  const events = [
    { type: 'response.created', response: { id } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
    {
      type: 'response.output_text.delta',
      output_index: 0,
      item_id: item.id,
      content_index: 0,
      delta: text,
    },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id,
        status: 'completed',
        output: [item],
        usage: {
          input_tokens: 10,
          output_tokens: 8,
          total_tokens: 18,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    },
  ];
  return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

export function toolRequest(name: string, namespace?: string): Response {
  const id = 'resp_read';
  const item = {
    type: 'function_call',
    name,
    id: 'fc_sample',
    call_id: 'call_sample',
    status: 'completed',
    arguments: JSON.stringify({ path: 'sample.txt' }),
    ...(namespace ? { namespace } : {}),
  };
  const events = [
    { type: 'response.created', response: { id } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, arguments: '', status: 'in_progress' },
    },
    {
      type: 'response.function_call_arguments.delta',
      output_index: 0,
      item_id: item.id,
      delta: item.arguments,
    },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id,
        status: 'completed',
        output: [item],
        usage: {
          input_tokens: 10,
          output_tokens: 6,
          total_tokens: 16,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    },
  ];
  return new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}
