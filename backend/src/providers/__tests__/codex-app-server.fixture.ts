import { answer, toolRequest } from './codex-offline-fixture';
import { expect } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { streamCodexAppTurn } from '../codex-app-turn';
import { whichBinary } from '../cli-detection';
import type { ProviderSteeringHandle } from '../types';

import { createKoryBridgeGrantLease, verifySignedBridgeRequest } from '../bridge-grant';
import { codexAppItemEvents, codexAppMcpConfig } from '../codex-cli';

const fakeCredential = 'only-valid-on-the-local-fixture';
const correction = 'Use the corrected focus';
const bridgeEnabled = process.argv[2] === 'bridge';
if (!process.env.KORY_CODEX_OFFLINE_ROOT || process.env.KORY_CODEX_OFFLINE_ROOT !== homedir()) {
  throw new Error('Start this fixture through codex-app-server.offline.test.ts');
}
const binary = whichBinary('codex');
if (!binary) throw new Error('Install the pinned Codex CLI before running the offline test');
const env = { PATH: process.env.PATH ?? dirname(binary) + ':/usr/bin:/bin' };
const root = homedir();
const home = join(root, '.koryphaios', 'codex-home');
const cwd = join(root, 'workspace');
mkdirSync(home, { mode: 0o700, recursive: true });
mkdirSync(cwd, { mode: 0o700 });
const image = join(cwd, 'sample.png');
writeFileSync(
  image,
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGNgZGLGihiGlgQAlkgBgXOtT1gAAAAASUVORK5CYII=',
    'base64',
  ),
);
const lease = createKoryBridgeGrantLease('test-codex-local', 'manager');
const calls: unknown[] = [];
let catalogs = 0;
const firstSampling = Promise.withResolvers<void>();
const releaseFirst = Promise.withResolvers<void>();
const captured: Array<Record<string, unknown>> = [];
const unexpected: string[] = [];
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (bridgeEnabled && path.startsWith('/api/v1/mcp-bridge/')) {
      const body = (await request.json()) as { toolName?: string; input?: unknown };
      const grant = verifySignedBridgeRequest(request.headers, 'mcp', request.method, path, body);
      if (!grant || grant.sessionId !== 'test-codex-local' || grant.role !== 'manager')
        return new Response(null, { status: 401 });
      if (path.endsWith('/catalog')) {
        catalogs++;
        return Response.json({
          tools: [
            {
              name: 'kory__read_file',
              description: 'Read sample',
              inputSchema: {
                type: 'object',
                properties: { path: { type: 'string' } },
                required: ['path'],
                additionalProperties: false,
              },
            },
          ],
        });
      }
      if (path.endsWith('/execute')) {
        calls.push({ name: body.toolName, input: body.input });
        return Response.json({ output: 'sample text from verified bridge', isError: false });
      }
    }
    if (
      request.method !== 'POST' ||
      path !== '/v1/responses' ||
      request.headers.get('authorization') !== 'Bearer ' + fakeCredential
    ) {
      unexpected.push(request.method + ' ' + path);
      return new Response('Unexpected local fixture request', { status: 403 });
    }
    const payload = (await request.json()) as Record<string, unknown>;
    captured.push(payload);
    if (captured.length === 1) {
      firstSampling.resolve();
      await releaseFirst.promise;
      return answer('resp_first', 'original fixture answer');
    }
    if (!JSON.stringify(payload.input).includes(correction)) {
      return new Response('Missing corrected input', { status: 422 });
    }
    if (bridgeEnabled && captured.length === 2) {
      return toolRequest('kory__read_file', 'mcp__kory');
    }
    return answer('resp_corrected', 'corrected fixture answer');
  },
});
writeFileSync(
  join(home, 'config.toml'),
  [
    'model = "gpt-5-codex"',
    'model_provider = "fixture"',
    '[model_providers.fixture]',
    'name = "Local fixture"',
    'base_url = "http://127.0.0.1:' + server.port + '/v1"',
    'env_key = "KORY_FIXTURE_KEY"',
    'wire_api = "responses"',
    'request_max_retries = 0',
    'stream_max_retries = 0',
    '[analytics]',
    'enabled = false',
  ].join('\n'),
  { mode: 0o600 },
);
let hello = '';
let diagnostics = '';
const runSpawn = ((_command: string, argv: string[], opts: Parameters<typeof spawn>[2]) => {
  const child = spawn(binary, argv, {
    ...opts,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk: Buffer) => {
    if (!hello.includes('\n')) hello += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    diagnostics += chunk.toString();
  });
  child.on('exit', (code, signal) => {
    diagnostics += ' exited ' + String(code) + ' ' + String(signal);
  });
  child.stdin.on('error', (error) => {
    diagnostics += ' stdin ' + error.message;
  });
  return child;
}) as typeof spawn;
const ready = Promise.withResolvers<ProviderSteeringHandle>();
const accepted = Promise.withResolvers<void>();
const stop = new AbortController();
const collected = Array.fromAsync(
  streamCodexAppTurn({
    binary,
    codexHome: home,
    cwd,
    env: {
      ...env,
      HOME: home,
      CODEX_HOME: home,
      USERPROFILE: home,
      KORY_FIXTURE_KEY: fakeCredential,
      HTTP_PROXY: 'http://127.0.0.1:1',
      HTTPS_PROXY: 'http://127.0.0.1:1',
      ALL_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: '127.0.0.1,localhost',
    },
    spawnChild: runSpawn,
    signal: stop.signal,
    idleMs: 7_000,
    ceilingMs: 10_000,
    threadOptions: {
      model: 'gpt-5-codex',
      developerInstructions: 'Offline fixture system instruction',
      ...(bridgeEnabled
        ? {
            config: {
              mcp_servers: codexAppMcpConfig([
                {
                  name: 'kory',
                  transport: 'stdio',
                  command: process.execPath,
                  args: [join(import.meta.dir, '..', 'kory-mcp-bridge.ts')],
                  env: {
                    KORY_BACKEND_URL: server.url.origin,
                    KORY_BRIDGE_AUTH_FILE: lease.grant(['mcp:catalog', 'mcp:execute']).path,
                  },
                },
              ]),
            },
          }
        : {}),
    },
    turnOptions: {
      input: [
        { type: 'text', text: 'Start initial fixture task', text_elements: [] },
        ...(bridgeEnabled ? [{ type: 'localImage', path: image }] : []),
      ],
    },
    onNativeReady: () => undefined,
    onSteeringReady: (handle) => {
      if (handle) ready.resolve(handle);
    },
    completedItem: (item) => codexAppItemEvents(item, ['read_file']),
    usage: (usage) => [{ type: 'usage_update', tokensIn: Number(usage.inputTokens) }],
    failure: () => ({ type: 'error', error: 'Offline Codex did not complete' }),
  }),
);
try {
  const handle = await Promise.race([
    ready.promise,
    collected.then(() => {
      throw new Error('No native turn started. ' + hello.slice(0, 500) + diagnostics.slice(0, 500));
    }),
  ]);
  expect(hello.split('\n')[0]).toContain('Koryphaios/0.174.0 ');
  await Promise.race([
    firstSampling.promise,
    collected.then(() => {
      throw new Error('No local model request');
    }),
  ]);
  const result = handle.steer({
    id: 'fixture-correction',
    text: correction,
    onAccepted: accepted.resolve,
  });
  await Promise.race([
    accepted.promise,
    result.then((outcome) => {
      if (outcome !== 'delivered') throw new Error('Steer was not accepted: ' + outcome);
    }),
  ]);
  releaseFirst.resolve();
  expect(await result).toBe('delivered');
  const events = await collected;
  expect(
    events
      .filter((event) => event.type === 'content_delta')
      .map((event) => event.content)
      .join(''),
  ).toBe('corrected fixture answer');
  expect(events.filter((event) => event.type === 'complete')).toHaveLength(1);
  expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
  expect(unexpected).toEqual([]);
  expect(captured).toHaveLength(bridgeEnabled ? 3 : 2);
  expect(JSON.stringify(captured[0]?.input).includes('Offline fixture system instruction')).toBe(
    true,
  );
  if (bridgeEnabled) {
    expect(catalogs).toBeGreaterThan(0);
    expect(calls).toEqual([{ name: 'read_file', input: { path: 'sample.txt' } }]);
    expect(JSON.stringify(captured[0]?.input).includes('input_image')).toBe(true);
    expect(JSON.stringify(captured[2]?.input).includes('sample text from verified bridge')).toBe(
      true,
    );
    expect(events.filter((e) => e.type === 'tool_executed')).toHaveLength(1);
  }
} finally {
  releaseFirst.resolve();
  stop.abort();
  await collected.catch(() => undefined);
  lease.cleanup();
  server.stop(true);
}
console.log('Codex steering verified');
process.exit(0);
