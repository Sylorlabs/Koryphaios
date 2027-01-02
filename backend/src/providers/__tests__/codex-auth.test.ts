import { afterAll, beforeEach, describe, expect, it, mock, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KoryphaiosConfig, ProviderConfig } from '@koryphaios/shared';
import { ProviderRegistry } from '../registry';
import { streamChatgptDirectResponses } from '../chatgpt-direct-responses';
import { CodexAuthProvider } from '../codex-auth';
import {
  CHATGPT_DIRECT_AUTH_MARKER,
  CHATGPT_DIRECT_PLAN_SCOPE,
  CHATGPT_ISSUER,
  chatgptDirectHomeDir,
  resetChatgptDirectCredentialsForTesting,
  type ChatgptDirectRecord,
} from '../chatgpt-direct-auth';
import type { StreamRequest } from '../types';

setDefaultTimeout(30000);

function config(): KoryphaiosConfig {
  return {
    providers: {},
    agents: {
      manager: { model: 'gpt-5.6-sol' },
      coder: { model: 'gpt-5.6-sol' },
      task: { model: 'gpt-5.6-sol' },
    },
    server: { port: 3000, host: 'localhost' },
    dataDirectory: '.koryphaios-test',
  };
}

function directProviderConfig(authToken = CHATGPT_DIRECT_AUTH_MARKER): ProviderConfig {
  return {
    name: 'codex-auth',
    authToken,
    disabled: false,
  } as ProviderConfig;
}

function streamRequest(): StreamRequest {
  return {
    model: 'gpt-6.1-sol',
    systemPrompt: 'Be helpful.',
    messages: [{ role: 'user', content: 'Hi.' }],
    sessionId: 'test-session-codex-auth',
  };
}

async function collect(events: AsyncGenerator<{ type: string; error?: string }>) {
  const out: Array<{ type: string; error?: string }> = [];
  for await (const event of events) out.push(event);
  return out;
}

function writeDirectRecord(record: Partial<ChatgptDirectRecord> = {}): ChatgptDirectRecord {
  const full: ChatgptDirectRecord = {
    email: 'user@example.com',
    issuer: CHATGPT_ISSUER,
    subject: 'user-sub-1',
    client_id: 'oaiapp_saved_1',
    ext_agent_host_id: 'urn:uuid:host-1',
    id_token: 'id-token',
    access_token: 'access-token-1',
    refresh_token: 'refresh-token-1',
    token_type: 'Bearer',
    expires_in: 3600,
    scopes: [CHATGPT_DIRECT_PLAN_SCOPE, 'openid', 'offline_access'],
    saved_at: new Date().toISOString(),
    expires_at: Date.now() + 3600_000,
    ...record,
  };
  writeFileSync(
    join(chatgptDirectHomeDir(), 'credentials.json'),
    JSON.stringify({ version: 1, records: [full] }),
    { encoding: 'utf8', mode: 0o600 },
  );
  return full;
}

let homeDir = '';
const originalHome = process.env.KORY_CHATGPT_DIRECT_HOME;

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), 'kory-codex-auth-'));
  process.env.KORY_CHATGPT_DIRECT_HOME = homeDir;
  resetChatgptDirectCredentialsForTesting();
});

afterAll(() => {
  if (originalHome === undefined) delete process.env.KORY_CHATGPT_DIRECT_HOME;
  else process.env.KORY_CHATGPT_DIRECT_HOME = originalHome;
  rmSync(homeDir, { recursive: true, force: true });
  mock.restore();
});

describe('Codex Auth — Koryphaios direct ChatGPT plan connection', () => {
  it('rejects API keys because it is not the OpenAI API provider', async () => {
    const registry = new ProviderRegistry(config());
    const result = await registry.setCredentials('codex-auth', { apiKey: 'sk-not-accepted' });

    expect(result.success).toBe(false);
    expect(result.error).toContain('account auth only');
  });

  it('rejects the retired Codex app-server marker and tells the user to sign in again', async () => {
    const registry = new ProviderRegistry(config());
    const result = await registry.setCredentials('codex-auth', {
      authToken: 'codex-managed-chatgpt',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('direct ChatGPT plan connection');
    expect(registry.get('codex-auth')?.isAvailable() ?? false).toBe(false);
  });

  it('is unavailable without a direct connection and never falls back to Codex', async () => {
    const provider = new CodexAuthProvider(directProviderConfig());
    expect(provider.isAvailable()).toBe(false);
    expect(provider.listModels()).toEqual([]);
    const events = await collect(provider.streamResponse(streamRequest()));
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe('error');
    expect(events[0]!.error).toContain('Not signed in with a ChatGPT plan connection');
  });

  it('activates from direct credentials verified against /v1/models', async () => {
    writeDirectRecord();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.openai.com/v1/models') {
        return new Response(
          JSON.stringify({
            models: [{ slug: 'gpt-6.1-sol', display_name: 'GPT-6.1 Sol', visibility: 'list' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    try {
      const registry = new ProviderRegistry(config());
      const result = await registry.setCredentials('codex-auth', {
        authToken: CHATGPT_DIRECT_AUTH_MARKER,
      });
      expect(result).toEqual({ success: true });
      expect(registry.get('codex-auth')?.isAvailable()).toBe(true);
      expect(
        registry
          .get('codex-auth')
          ?.listModels()
          .map((model) => model.id),
      ).toEqual(['gpt-6.1-sol']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('keeps synthetic screenshot bytes in the native image block only, with storage disabled', async () => {
    const imageData = 'S09SWS1TWU5USEVUSUMtSU1BR0U=';
    const request: StreamRequest = {
      ...streamRequest(),
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect synthetic image.' },
            { type: 'image', imageData, imageMimeType: 'image/png' },
          ],
        },
      ],
    };
    let body: Record<string, unknown> | undefined;
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return new Response(
        'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }) as typeof fetch;
    const events = await collect(
      streamChatgptDirectResponses(request, {
        accessToken: 'synthetic-never-network-token',
        endpoint: 'https://example.invalid/responses',
        fetchImpl,
      }),
    );
    expect(events.some((event) => event.type === 'complete')).toBe(true);
    expect(body).toMatchObject({
      store: false,
      stream: true,
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'Inspect synthetic image.' },
            { type: 'input_image', image_url: `data:image/png;base64,${imageData}` },
          ],
        },
      ],
    });
    expect(JSON.stringify(body?.instructions ?? '')).not.toContain(imageData);
    expect(JSON.stringify(body).split(imageData)).toHaveLength(2);
  });

  it('streams a direct turn without any codex binary on PATH', async () => {
    writeDirectRecord();
    const emptyBin = mkdtempSync(join(tmpdir(), 'kory-no-codex-'));
    const originalPath = process.env.PATH;
    const originalFetch = globalThis.fetch;
    process.env.PATH = emptyBin;
    globalThis.fetch = (async () =>
      new Response(
        [
          'event: response.output_text.delta',
          'data: {"type":"response.output_text.delta","delta":"Hello from ChatGPT."}',
          '',
          'event: response.completed',
          'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":7,"output_tokens":3}}}',
          '',
        ].join('\n'),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )) as typeof fetch;
    try {
      const provider = new CodexAuthProvider(directProviderConfig());
      expect(provider.isAvailable()).toBe(true);
      const events = await collect(provider.streamResponse(streamRequest()));
      expect(
        events
          .filter((event) => event.type === 'content_delta')
          .map((event) => (event as { content?: string }).content)
          .join(''),
      ).toBe('Hello from ChatGPT.');
      expect(events.some((event) => event.type === 'complete')).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      rmSync(emptyBin, { recursive: true, force: true });
    }
  });
});
