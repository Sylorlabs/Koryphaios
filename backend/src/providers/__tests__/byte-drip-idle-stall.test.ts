// Byte-drip regression tests for the CLI provider idle clocks.
//
// Every provider below used to re-arm its 5-minute idle timeout on ANY
// stdout chunk, including partial bytes with no newline. A child drip-feeding
// newline-less bytes just under the deadline therefore defeated the idle
// timeout forever and hung the turn silently. The fix re-arms only when a
// COMPLETE newline-terminated frame is processed (the DeepAI pattern), so
// partial bytes stay buffered and the idle clock still fires.
//
// Each test runs the real provider against a fake CLI binary on PATH. The
// idle window is shortened through the KORY_TEST_*_IDLE_MS env seam so the
// drip cases finish in well under a second; production defaults stay 300s.
//
// No em dashes in this file by repo convention for agent-written text.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { ProviderEvent, StreamRequest } from '../types';

const isUnix = process.platform !== 'win32';

let root: string;
let binDir: string;
let savedPath: string | undefined;
let savedHome: string | undefined;
const savedEnv: Record<string, string | undefined> = {};

const IDLE_ENV_KEYS = [
  'KORY_TEST_CLAUDE_IDLE_MS',
  'KORY_TEST_CODEX_IDLE_MS',
  'KORY_TEST_CURSOR_IDLE_MS',
  'KORY_TEST_QODER_IDLE_MS',
  'KORY_TEST_HERMES_IDLE_MS',
  'KORY_TEST_CODEBUDDY_IDLE_MS',
  'KORY_TEST_GROK_IDLE_MS',
  'KORY_TEST_DEVIN_IDLE_MS',
] as const;

function setIdleEnv(provider: string, ms: number): void {
  process.env[`KORY_TEST_${provider}_IDLE_MS`] = String(ms);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kory-byte-drip-'));
  binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  // Codex discovers its account from <home>/.codex/auth.json.
  mkdirSync(join(root, '.codex'), { recursive: true });
  writeFileSync(join(root, '.codex', 'auth.json'), '{}');
  savedPath = process.env.PATH;
  savedHome = process.env.HOME;
  for (const key of IDLE_ENV_KEYS) savedEnv[key] = process.env[key];
  // Login signals the providers gate on before spawning.
  process.env.CURSOR_API_KEY = 'test-cursor-key';
  process.env.QODER_PERSONAL_ACCESS_TOKEN = 'test-qoder-token';
  process.env.HERMES_API_KEY = 'test-hermes-key';
  process.env.CODEBUDDY_API_KEY = 'test-codebuddy-key';
  process.env.GROK_API_KEY = 'test-grok-key';
  process.env.COGNITION_API_KEY = 'test-devin-key';
  process.env.PATH = `${binDir}${delimiter}${savedPath ?? ''}`;
});

afterEach(() => {
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  for (const key of IDLE_ENV_KEYS) {
    const v = savedEnv[key];
    if (v === undefined) delete process.env[key];
    else process.env[key] = v;
  }
  delete process.env.CURSOR_API_KEY;
  delete process.env.QODER_PERSONAL_ACCESS_TOKEN;
  delete process.env.HERMES_API_KEY;
  delete process.env.CODEBUDDY_API_KEY;
  delete process.env.GROK_API_KEY;
  delete process.env.COGNITION_API_KEY;
  rmSync(root, { recursive: true, force: true });
});

/** Write a fake CLI binary. `body` is a Node script (shebang prepended). */
function fakeBinary(name: string, body: string): void {
  const path = join(binDir, name);
  writeFileSync(path, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
}

const CURSOR_LIST = 'if(process.argv.includes("--list-models")){console.log(JSON.stringify(["gpt-5"]));process.exit(0);}\n';
const QODER_LIST = 'if(process.argv.includes("--list-models")){console.log(JSON.stringify(["model"]));process.exit(0);}\n';

const DRIP_BODY = `
if (process.argv.includes('--help') || process.argv.includes('version')) { process.stdout.write('devin 0.0.0 help\n'); process.exit(0); }

process.stdin.resume();
setInterval(() => process.stdout.write('{"type":"partial"'), 25);
`;

// Emits one complete line, then a second line split mid-chunk so the joined
// text only appears once the newline lands.
function splitBody(lines: string[], splitAt: number): string {
  const payload = JSON.stringify(lines);
  return `
process.stdin.resume();
const lines = ${payload};
const joined = lines.map(l => l + String.fromCharCode(10)).join('');
const cut = ${splitAt};
process.stdout.write(joined.slice(0, cut));
setTimeout(() => {
  process.stdout.write(joined.slice(cut));
}, 30);
`;
}

async function collect(gen: AsyncGenerator<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

function contentText(events: ProviderEvent[]): string {
  return events
    .filter((e): e is Extract<ProviderEvent, { type: 'content_delta' }> => e.type === 'content_delta')
    .map((e) => e.content)
    .join('');
}

function request(model: string, extra: Partial<StreamRequest> = {}): StreamRequest {
  return {
    model,
    systemPrompt: 'You are a careful engineering reviewer. Answer briefly and precisely.',
    messages: [{ role: 'user', content: 'Summarise the following paragraph for a colleague in the office today please.' }],
    workingDirectory: root,
    ...extra,
  } as StreamRequest;
}

describe.skipIf(!isUnix)('byte-drip idle stall (NDJSON providers)', () => {
  it('claude: partial-line drip times out instead of hanging', async () => {
    setIdleEnv('CLAUDE', 150);
    fakeBinary('claude', DRIP_BODY);
    const { ClaudeCodeProvider } = await import('../claude-code');
    const provider = new ClaudeCodeProvider({ name: 'claude', authToken: 'cli:claude:test', disabled: false } as never);
    const started = Date.now();
    const events = await collect(provider.streamResponse(request('sonnet')));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(events.some((e) => e.type === 'error') || !events.some((e) => e.type === 'complete')).toBe(true);
  }, 15000);

  it('claude: chunk boundary mid-line then completion yields joined text', async () => {
    setIdleEnv('CLAUDE', 2000);
    const line1 = JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello, ' } } });
    const line2 = JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'world' } } });
    const result = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
    fakeBinary('claude', splitBody([line1, line2, result], 23));
    const { ClaudeCodeProvider } = await import('../claude-code');
    const provider = new ClaudeCodeProvider({ name: 'claude', authToken: 'cli:claude:test', disabled: false } as never);
    const events = await collect(provider.streamResponse(request('sonnet')));
    expect(contentText(events)).toBe('Hello, world');
    expect(events.some((e) => e.type === 'complete')).toBe(true);
  }, 15000);

  it('codex: partial-line drip times out instead of hanging', async () => {
    setIdleEnv('CODEX', 150);
    fakeBinary('codex', DRIP_BODY);
    const { CodexCliProvider } = await import('../codex-cli');
    const provider = new CodexCliProvider({ name: 'codex', disabled: false } as never, undefined as never, root);
    const started = Date.now();
    const events = await collect(provider.streamResponse(request('gpt-5-codex')));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(events.some((e) => e.type === 'error') || !events.some((e) => e.type === 'complete')).toBe(true);
  }, 15000);

  it('codex: complete-line reconnect keepalives hit the absolute ceiling instead of hanging', async () => {
    // Live-observed stall (2026-12-25): with the ChatGPT backend unreachable
    // the CLI emits complete "waiting for network" JSONL lines forever. Each
    // line is genuine progress for the idle clock, so only the absolute
    // ceiling (4x idle here) can end the turn.
    setIdleEnv('CODEX', 150);
    fakeBinary(
      'codex',
      `
process.stdin.resume();
setInterval(() => {
  process.stdout.write(JSON.stringify({ type: 'error', message: 'Reconnecting... waiting for network (Connection failed: error sending request)' }) + String.fromCharCode(10));
}, 40);
`,
    );
    const { CodexCliProvider } = await import('../codex-cli');
    const provider = new CodexCliProvider({ name: 'codex', disabled: false } as never, undefined as never, root);
    const started = Date.now();
    const events = await collect(provider.streamResponse(request('gpt-5-codex')));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(events.some((e) => e.type === 'error') || !events.some((e) => e.type === 'complete')).toBe(true);
  }, 15000);

  it('codex: chunk boundary mid-line then completion yields joined text', async () => {
    setIdleEnv('CODEX', 2000);
    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Hello, ' } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'world' } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } }),
    ];
    fakeBinary('codex', splitBody(lines, 31));
    const { CodexCliProvider } = await import('../codex-cli');
    const provider = new CodexCliProvider({ name: 'codex', disabled: false } as never, undefined as never, root);
    const events = await collect(provider.streamResponse(request('gpt-5-codex')));
    expect(contentText(events)).toContain('Hello, world');
    expect(events.some((e) => e.type === 'complete')).toBe(true);
  }, 15000);

  it('cursor: partial-line drip times out instead of hanging', async () => {
    setIdleEnv('CURSOR', 150);
    fakeBinary('cursor-agent', CURSOR_LIST + DRIP_BODY);
    const { CursorProvider } = await import('../cursor');
    const provider = new CursorProvider({ name: 'cursor', disabled: false } as never);
    const started = Date.now();
    const events = await collect(provider.streamResponse(request('gpt-5')));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(events.some((e) => e.type === 'error') || !events.some((e) => e.type === 'complete')).toBe(true);
  }, 15000);

  it('cursor: chunk boundary mid-line then completion yields joined text', async () => {
    setIdleEnv('CURSOR', 2000);
    const lines = [
      JSON.stringify({ type: 'assistant', timestamp_ms: 1, message: { content: [{ type: 'text', text: 'Hello, ' }] } }),
      JSON.stringify({ type: 'assistant', timestamp_ms: 2, message: { content: [{ type: 'text', text: 'world' }] } }),
      JSON.stringify({ type: 'result', usage: { inputTokens: 10, outputTokens: 2 } }),
    ];
    fakeBinary('cursor-agent', CURSOR_LIST + splitBody(lines, 19));
    const { CursorProvider } = await import('../cursor');
    const provider = new CursorProvider({ name: 'cursor', disabled: false } as never);
    const events = await collect(provider.streamResponse(request('gpt-5')));
    expect(contentText(events)).toBe('Hello, world');
    expect(events.some((e) => e.type === 'complete')).toBe(true);
  }, 15000);

  it('qoder: partial-line drip times out instead of hanging', async () => {
    setIdleEnv('QODER', 150);
    fakeBinary('qodercli', QODER_LIST + DRIP_BODY);
    const { QoderCliProvider } = await import('../qoder-cli');
    const provider = new QoderCliProvider({ name: 'qoder', disabled: false } as never);
    const started = Date.now();
    const events = await collect(provider.streamResponse(request('qoder-model')));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(events.some((e) => e.type === 'error') || !events.some((e) => e.type === 'complete')).toBe(true);
  }, 15000);

  it('qoder: chunk boundary mid-line then completion yields joined text', async () => {
    setIdleEnv('QODER', 2000);
    const lines = [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello, ' }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'world' }] } }),
      JSON.stringify({ type: 'result', usage: { input_tokens: 10, output_tokens: 2 } }),
    ];
    fakeBinary('qodercli', QODER_LIST + splitBody(lines, 27));
    const { QoderCliProvider } = await import('../qoder-cli');
    const provider = new QoderCliProvider({ name: 'qoder', disabled: false } as never);
    const events = await collect(provider.streamResponse(request('qoder-model')));
    expect(contentText(events)).toBe('Hello, world');
    expect(events.some((e) => e.type === 'complete')).toBe(true);
  }, 15000);

  it('hermes: partial-line drip times out instead of hanging', async () => {
    setIdleEnv('HERMES', 150);
    fakeBinary('hermes', DRIP_BODY);
    const { HermesCliProvider } = await import('../hermes-cli');
    const provider = new HermesCliProvider({ name: 'hermes', disabled: false } as never);
    const started = Date.now();
    const events = await collect(provider.streamResponse(request('hermes-model')));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(events.some((e) => e.type === 'error') || !events.some((e) => e.type === 'complete')).toBe(true);
  }, 15000);

  it('hermes: chunk boundary mid-line then completion yields joined text', async () => {
    setIdleEnv('HERMES', 2000);
    const lines = [
      JSON.stringify({ type: 'text', text: 'Hello, ' }),
      JSON.stringify({ type: 'text', text: 'world' }),
      JSON.stringify({ type: 'result', exit_code: 0, tokens: { input: 10, output: 2 } }),
    ];
    fakeBinary('hermes', splitBody(lines, 17));
    const { HermesCliProvider } = await import('../hermes-cli');
    const provider = new HermesCliProvider({ name: 'hermes', disabled: false } as never);
    const events = await collect(provider.streamResponse(request('hermes-model')));
    expect(contentText(events)).toBe('Hello, world');
    expect(events.some((e) => e.type === 'complete')).toBe(true);
  }, 15000);

  it('codebuddy: partial-line drip times out instead of hanging', async () => {
    setIdleEnv('CODEBUDDY', 150);
    fakeBinary('codebuddy', DRIP_BODY);
    const { CodeBuddyProvider } = await import('../codebuddy');
    const provider = new CodeBuddyProvider({ name: 'codebuddy', disabled: false } as never);
    provider.listModels = () => [{ id: 'codebuddy-model', apiModelId: 'codebuddy-model' } as never];
    const started = Date.now();
    const events = await collect(provider.streamResponse(request('codebuddy-model')));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(events.some((e) => e.type === 'error') || !events.some((e) => e.type === 'complete')).toBe(true);
  }, 15000);

  it('codebuddy: chunk boundary mid-line then completion yields joined text', async () => {
    setIdleEnv('CODEBUDDY', 2000);
    const lines = [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello, ' }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'world' }] } }),
      JSON.stringify({ type: 'result', is_error: false, result: 'ok' }),
    ];
    fakeBinary('codebuddy', splitBody(lines, 21));
    const { CodeBuddyProvider } = await import('../codebuddy');
    const provider = new CodeBuddyProvider({ name: 'codebuddy', disabled: false } as never);
    provider.listModels = () => [{ id: 'codebuddy-model', apiModelId: 'codebuddy-model' } as never];
    const events = await collect(provider.streamResponse(request('codebuddy-model')));
    expect(contentText(events)).toContain('Hello, world');
    expect(events.some((e) => e.type === 'complete')).toBe(true);
  }, 15000);

  it('grok: partial-line drip times out instead of hanging', async () => {
    setIdleEnv('GROK', 150);
    fakeBinary('grok', DRIP_BODY);
    const { GrokBuildProvider } = await import('../grok-build');
    const provider = new GrokBuildProvider({ name: 'grok', authToken: 'cli:grok:1', disabled: false } as never);
    const started = Date.now();
    const events = await collect(provider.streamResponse(request('grok-build')));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(events.some((e) => e.type === 'error') || !events.some((e) => e.type === 'complete')).toBe(true);
  }, 20000);

  it('grok: chunk boundary mid-line then completion yields joined text', async () => {
    setIdleEnv('GROK', 2000);
    const lines = [
      JSON.stringify({ type: 'text', data: 'Hello, ' }),
      JSON.stringify({ type: 'text', data: 'world' }),
      JSON.stringify({ type: 'end', stopReason: 'end_turn' }),
    ];
    fakeBinary('grok', splitBody(lines, 15));
    const { GrokBuildProvider } = await import('../grok-build');
    const provider = new GrokBuildProvider({ name: 'grok', authToken: 'cli:grok:1', disabled: false } as never);
    const events = await collect(provider.streamResponse(request('grok-build')));
    expect(contentText(events)).toBe('Hello, world');
    expect(events.some((e) => e.type === 'complete')).toBe(true);
  }, 20000);
});

describe.skipIf(!isUnix)('byte-drip idle stall (devin free-form stdout)', () => {
  it('devin: stdout drip with no transcript activity hits the absolute ceiling', async () => {
    setIdleEnv('DEVIN', 150);
    fakeBinary('devin', DRIP_BODY);
    const { DevinProvider } = await import('../devin');
    const provider = new DevinProvider({ name: 'devin', disabled: false } as never);
    const started = Date.now();
    const events = await collect(
      provider.streamResponse(request('devin-model', { workingDirectory: root })),
    );
    expect(Date.now() - started).toBeLessThan(8000);
    expect(events.some((e) => e.type === 'error')).toBe(true);
  }, 20000);
});

describe.skipIf(!isUnix)('byte-drip idle stall (ACP turn pump)', () => {
  it('acp turn: hang-prompt agent with short idle window ends the turn with an error', async () => {
    const { AcpClient } = await import('../acp/client');
    const { streamAcpTurn } = await import('../acp/turn');
    const { FAKE_ACP_AGENT_SOURCE } = await import('./acp-fake-agent');
    const scriptPath = join(root, 'fake-acp.cjs');
    writeFileSync(scriptPath, FAKE_ACP_AGENT_SOURCE);
    const client = new AcpClient({
      command: process.execPath,
      args: [scriptPath],
      cwd: root,
      env: { ...process.env, FAKE_ACP_MODE: 'hang-prompt' },
      providerName: 'acp:fake',
      label: 'Fake',
    });
    await client.connect();
    const session = await client.newSession({ cwd: root });
    const started = Date.now();
    const events = await collect(
      streamAcpTurn({
        client,
        sessionId: session.sessionId,
        promptBlocks: [{ type: 'text', text: 'hi' }],
        providerName: 'acp:fake',
        label: 'Fake',
        idleTimeoutMs: 200,
        cancelDisconnectMs: 300,
      }),
    );
    expect(Date.now() - started).toBeLessThan(8000);
    expect(events.some((e) => e.type === 'error')).toBe(true);
    await client.disconnect();
  }, 20000);
});
