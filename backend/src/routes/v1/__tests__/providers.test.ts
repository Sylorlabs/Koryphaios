import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
// Test fixtures represent provider-reported discovery; product code ships no list.
// discoveredCopilotModels was removed — the mock now returns [] to match
// the real CopilotProvider behavior (no bundled models before discovery).
const discoveredCodexModels = [
  {
    id: 'codex-test',
    name: 'Codex test',
    provider: 'codex' as const,
    contextWindow: 0,
    maxOutputTokens: 4096,
  },
];

process.env.NODE_ENV = 'test';
process.env.SESSION_TOKEN_SECRET =
  process.env.SESSION_TOKEN_SECRET ?? 'test_only_not_for_production_aaaaaaaaaa';
const previousDataDir = process.env.KORYPHAIOS_DATA_DIR;
const previousKmsPassphrase = process.env.KORYPHAIOS_KMS_PASSPHRASE;
const providerRouteDataDir = mkdtempSync(join(tmpdir(), 'kory-provider-route-data-'));
process.env.KORYPHAIOS_DATA_DIR = providerRouteDataDir;
process.env.KORYPHAIOS_KMS_PASSPHRASE =
  'provider-route-test-passphrase-that-is-never-used-outside-this-test';

const dbPath = join(providerRouteDataDir, 'providers.sqlite');
process.env.DATABASE_URL = `sqlite://${dbPath}`;

const startCopilotDeviceAuthMock = mock(async () => ({
  deviceCode: 'device-code-123',
  userCode: 'ABCD-EFGH',
  verificationUri: 'https://github.com/login/device',
  verificationUriComplete: 'https://github.com/login/device?user_code=ABCD-EFGH',
  expiresIn: 900,
  interval: 5,
}));
const pollCopilotDeviceAuthMock = mock(async () => ({
  accessToken: 'gho_device_token',
}));
const startKimiCodeDeviceAuthMock = mock(async () => ({
  deviceCode: 'kimi-device-code-123',
  userCode: 'KIMI-5678',
  verificationUri: 'https://auth.kimi.com/device',
  verificationUriComplete: 'https://auth.kimi.com/device?user_code=KIMI-5678',
  expiresIn: 900,
  interval: 5,
}));
const pollKimiCodeDeviceAuthMock = mock(async () => ({
  accessToken: 'kimi-device-token',
  refreshToken: 'kimi-refresh-token',
  tokenType: 'Bearer',
  expiresIn: 3600,
  scope: 'openid profile',
}));
const resetCodexDeviceAuthSessionsMock = mock(() => {});
const logoutCodexAppServerMock = mock(async () => {});
const clearKimiCodeAuthStateMock = mock(() => {});
const saveKimiCodeAuthStateMock = mock(() => {});
const createKimiCodeAuthMarkerMock = mock(() => 'oauth:kimicode:test-marker');
const startCodexChatgptDeviceCodeLoginMock = mock(async () => ({
  loginId: 'codex-login-123',
  verificationUrl: 'https://auth.openai.com/codex/device',
  userCode: 'CODEX-1234',
}));
const waitForCodexLoginCompletionMock = mock(async () => ({
  loginId: 'codex-login-123',
  success: false,
  error: 'authorization_pending',
}));
const codexAccountMock = mock(async () => ({
  account: { type: 'chatgpt', email: 'user@example.com', planType: 'plus' },
  requiresOpenaiAuth: true,
}));
const startChatgptDirectAuthMock = mock(async () => ({
  loginId: 'direct-login-123',
  expiresAt: Date.now() + 10 * 60_000,
}));
const pollChatgptDirectLoginMock = mock(
  (): { status: 'pending' } | { status: 'success'; record: Record<string, unknown> } => ({
    status: 'pending',
  }),
);
const hasChatgptDirectPlanUsageMock = mock(() => true);
const releaseChatgptDirectLoginMock = mock(() => {});
const disconnectChatgptDirectMock = mock(async () => ({ revoked: true }));

mock.module('../../../providers/copilot', () => ({
  CopilotProvider: class {
    readonly name = 'copilot';
    readonly config: Record<string, unknown>;
    constructor(config: Record<string, unknown>) {
      this.config = config;
    }
    isAvailable() {
      return !!this.config && !this.config.disabled;
    }
    listModels() {
      // Return [] by default to match the real CopilotProvider behavior
      // (no bundled model list before authenticated discovery). The mock is
      // process-wide in Bun, so returning discoveredCopilotModels here would
      // leak into copilot-models.test.ts and break it.
      return [];
    }
    async *streamResponse() {}
  },
  exchangeGitHubTokenForCopilotAsync: async () => 'gho_device_token',
  startCopilotDeviceAuth: startCopilotDeviceAuthMock,
  pollCopilotDeviceAuth: pollCopilotDeviceAuthMock,
}));

mock.module('../../../providers/kimicode-auth', () => ({
  startKimiCodeDeviceAuth: startKimiCodeDeviceAuthMock,
  pollKimiCodeDeviceAuth: pollKimiCodeDeviceAuthMock,
  clearKimiCodeAuthState: clearKimiCodeAuthStateMock,
  saveKimiCodeAuthState: saveKimiCodeAuthStateMock,
  createKimiCodeAuthMarker: createKimiCodeAuthMarkerMock,
  isKimiCodeAuthMarker: (value: string | null | undefined) =>
    typeof value === 'string' && value.startsWith('oauth:kimicode:'),
  createKimiCodeCliMarker: (profileDir: string) =>
    `cli:kimicode:${Buffer.from(profileDir).toString('base64url')}`,
  isKimiCodeCliMarker: (value: string | null | undefined) =>
    typeof value === 'string' && value.startsWith('cli:kimicode:'),
  isKimiCodeMarker: (value: string | null | undefined) =>
    typeof value === 'string' &&
    (value.startsWith('oauth:kimicode:') || value.startsWith('cli:kimicode:')),
  kimiCodeMarkerProfileDir: (value: string) => {
    if (typeof value !== 'string') return null;
    if (value.startsWith('oauth:kimicode:')) return '/tmp/kory-kimi-home';
    if (value.startsWith('cli:kimicode:')) {
      try {
        return (
          Buffer.from(value.slice('cli:kimicode:'.length), 'base64url').toString('utf-8') || null
        );
      } catch {
        return null;
      }
    }
    return null;
  },
  loadKimiCodeAuthState: () => null,
  resolveKimiCodeAccessToken: async (value: string | null | undefined) => value ?? null,
}));

mock.module('../../../providers/codex', () => ({
  CodexProvider: class {
    readonly name = 'codex';
    readonly config: Record<string, unknown>;
    constructor(config: Record<string, unknown>) {
      this.config = config;
    }
    isAvailable() {
      return !!this.config && !this.config.disabled;
    }
    listModels() {
      return discoveredCodexModels;
    }
    async *streamResponse() {}
  },
  resetCodexDeviceAuthSessions: resetCodexDeviceAuthSessionsMock,
}));

mock.module('../../../providers/codex-app-server', () => ({
  getManagedCodexAppServer: () => ({
    startChatgptDeviceCodeLogin: startCodexChatgptDeviceCodeLoginMock,
    waitForLoginCompletion: waitForCodexLoginCompletionMock,
    account: codexAccountMock,
    logout: logoutCodexAppServerMock,
  }),
}));

mock.module('../../../providers/chatgpt-direct-auth', () => ({
  CHATGPT_API_BASE: 'https://api.openai.com/v1',
  CHATGPT_DIRECT_AUTH_MARKER: 'chatgpt-direct',
  ChatgptDirectAuthError: class ChatgptDirectAuthError extends Error {
    readonly transient = false;
    readonly code = 'test';
  },
  describeChatgptDirectFailure: (code: string, message: string) => `${code}: ${message}`,
  describeChatgptDirectHttpFailure: (status: number) => `HTTP ${status}`,
  fetchChatgptDirectModels: mock(async () => []),
  getChatgptDirectAccessToken: mock(async () => ({ accessToken: 'test-token' })),
  hasChatgptDirectConnection: () => true,
  hasChatgptDirectPlanUsage: hasChatgptDirectPlanUsageMock,
  isChatgptDirectLoginAttempt: (id: string) => id === 'direct-login-123',
  pollChatgptDirectLogin: pollChatgptDirectLoginMock,
  releaseChatgptDirectLogin: releaseChatgptDirectLoginMock,
  startChatgptDirectAuth: startChatgptDirectAuthMock,
  disconnectChatgptDirect: disconnectChatgptDirectMock,
}));

mock.module('../../../providers/auth-utils', () => ({
  isCodexCLIAuthMarker: (value: string | null | undefined) =>
    typeof value === 'string' && value.startsWith('cli:codex:'),
  createCodexCLIAuthMarker: () => `cli:codex:${Date.now()}`,
  createCodexCLIProfileMarker: (profileDir: string) =>
    `cli:codex:${Buffer.from(profileDir).toString('base64url')}`,
  detectClaudeCodeLogin: () => true,
  detectClaudeCodeToken: () => ({ token: null }),
  createClaudeCLIAuthMarker: () => `cli:claude:${Date.now()}`,
  isClaudeCLIAuthMarker: (value: string | null | undefined) =>
    typeof value === 'string' && value.startsWith('cli:claude:'),
  detectGrokCLILogin: () => true,
  createGrokCLIAuthMarker: () => `cli:grok:${Date.now()}`,
  isGrokCLIAuthMarker: (value: string | null | undefined) =>
    typeof value === 'string' && value.startsWith('cli:grok:'),
  detectGrokXaiKey: () => null,
  detectCodeBuddyCLILogin: () => false,
  createCodeBuddyCLIAuthMarker: () => 'cli:codebuddy:test',
  isCodeBuddyCLIAuthMarker: (value: string | null | undefined) =>
    typeof value === 'string' && value.startsWith('cli:codebuddy:'),
  createWorkBuddyDesktopAuthMarker: () => 'workbuddy-desktop:installed:test',
  isWorkBuddyDesktopAuthMarker: (value: string | null | undefined) =>
    typeof value === 'string' && value.startsWith('workbuddy-desktop:installed:'),
  detectOmnirushCLILogin: () => false,
  createOmnirushCLIAuthMarker: () => 'cli:omnirush:test',
  isOmnirushCLIAuthMarker: (value: string | null | undefined) =>
    typeof value === 'string' && value.startsWith('cli:omnirush:'),
  detectOpenCodeCLILogin: () => true,
  createOpenCodeCLIAuthMarker: () => `cli:opencode:${Date.now()}`,
  isOpenCodeCLIAuthMarker: (value: string | null | undefined) =>
    typeof value === 'string' && value.startsWith('cli:opencode:'),
  omnirushStateDirectory: () => join(providerRouteDataDir, '.omnirush'),
  detectAntigravityCLILogin: () => true,
  createAntigravityCLIAuthMarker: () => `cli:antigravity:${Date.now()}`,
  isAntigravityCLIAuthMarker: (value: string | null | undefined) =>
    typeof value === 'string' && value.startsWith('cli:antigravity:'),
  detectAntigravityApiKey: () => null,
  detectCodexCLILogin: () => false,
  detectCursorCLILogin: () => false,
  createCursorCLIAuthMarker: () => 'cursor-cli-session',
  isCursorCLIAuthMarker: (value: string | null | undefined) => value === 'cursor-cli-session',
  detectDevinCLILogin: () => false,
  createDevinCLIAuthMarker: () => 'devin-cli-session',
  isDevinCLIAuthMarker: (value: string | null | undefined) => value === 'devin-cli-session',
  detectFreebuffCLILogin: () => false,
  createFreebuffCLIAuthMarker: () => 'cli:freebuff:test',
  isFreebuffCLIAuthMarker: (value: string | null | undefined) => value === 'cli:freebuff:test',
  readFreebuffAuthToken: () => null,
  readFreebuffCredentials: () => null,
  freebuffConfigDir: () => join(providerRouteDataDir, '.config', 'manicode'),
  detectKimiCodeCLILogin: () => false,
  detectKiloCLILogin: () => false,
  createKiloCLIAuthMarker: () => 'cli:kilo:test',
  isKiloCLIAuthMarker: (value: string | null | undefined) => value === 'cli:kilo:test',
  discoverFreebuffAccounts: () => [],
  readFreebuffCredentialsFrom: () => null,
  clearCachedToken: () => {},
  clearTokenCache: () => {},
  getKoryCodexHome: () => '/tmp/codex-home',
  // Markers added after this mock was written; cli-detection imports them
  // unconditionally, so a missing export fails module load before any test.
  createDeepAiCodeAuthMarker: () => 'deepai-code:installed:test',
  isDeepAiCodeAuthMarker: (value: string | null | undefined) =>
    typeof value === 'string' && value.startsWith('deepai-code:installed:'),
  detectQoderCliLogin: () => false,
  createQoderCLIAuthMarker: () => 'qoder-cli-session',
  isQoderCLIAuthMarker: (value: string | null | undefined) => value === 'qoder-cli-session',
  detectHermesCliLogin: () => false,
  createHermesCLIAuthMarker: () => 'hermes-cli-session',
  isHermesCLIAuthMarker: (value: string | null | undefined) => value === 'hermes-cli-session',
}));

const { initDb } = await import('../../../db');
const { providerRoutes } = await import('../providers');
const { getContext, setContext } = await import('../../../context');
const { localAuth } = await import('../../../auth/local-auth');
const { buildLocalBearerToken } = await import('../../../auth/local-route-auth');
const { loadProviderSecrets, upsertProviderSecrets } =
  await import('../../../security/secret-store');

type ProviderStatus = {
  name: string;
  enabled: boolean;
  authenticated: boolean;
  models: string[];
  allAvailableModels: string[];
  selectedModels: string[];
  hideModelSelector: boolean;
  authMode: string;
  supportsApiKey: boolean;
  supportsAuthToken: boolean;
  requiresBaseUrl: boolean;
  circuitOpen: boolean;
};

let providerStatus: ProviderStatus[];
let lastSetCredentials: { name: string; body: Record<string, unknown> } | null;
let customProviderConfigs: Record<string, any>;

function authHeader(): Record<string, string> {
  return {
    Authorization: buildLocalBearerToken(localAuth.createSession(['*'])),
  };
}

async function request(
  path: string,
  init: RequestInit = {},
): Promise<{ response: Response; body: any }> {
  const response = await providerRoutes.handle(
    new Request(`http://localhost${path}`, {
      ...init,
      headers: {
        ...authHeader(),
        ...(init.headers ?? {}),
      },
    }),
  );
  const text = await response.text();
  return {
    response,
    body: text.trim() ? JSON.parse(text) : null,
  };
}

beforeAll(async () => {
  await initDb(dbPath);

  providerStatus = [
    {
      name: 'openai',
      enabled: false,
      authenticated: false,
      models: [],
      allAvailableModels: ['gpt-4.1', 'gpt-4.1-mini'],
      selectedModels: [],
      hideModelSelector: false,
      authMode: 'api_key',
      supportsApiKey: true,
      supportsAuthToken: false,
      requiresBaseUrl: false,
      circuitOpen: false,
    },
  ];
  lastSetCredentials = null;
  customProviderConfigs = {};

  const providers = {
    getStatus: () => providerStatus,
    getAvailableProviderTypes: () => [
      { name: 'openai', authMode: 'api_key' },
      ...Object.keys(customProviderConfigs).map((name) => ({ name, authMode: 'api_key' })),
    ],
    async setCredentials(name: string, body: Record<string, unknown>) {
      lastSetCredentials = { name, body };
      providerStatus = providerStatus.map((status) =>
        status.name === name
          ? {
              ...status,
              authenticated: true,
              enabled: true,
              selectedModels: Array.isArray(body.selectedModels)
                ? (body.selectedModels as string[])
                : status.selectedModels,
              hideModelSelector:
                typeof body.hideModelSelector === 'boolean'
                  ? body.hideModelSelector
                  : status.hideModelSelector,
            }
          : status,
      );
      return { success: true };
    },
    get: () => ({ refreshModels: async () => {} }),
    getConfigs: () => customProviderConfigs,
    registerCustomProvider(definition: Record<string, any>) {
      customProviderConfigs[definition.id] = {
        name: definition.id,
        custom: true,
        disabled: false,
        selectedModels: definition.models ?? [],
        ...definition,
      };
      return { success: true };
    },
    setCustomProviderIcon(name: string, customIcon: Record<string, unknown> | undefined) {
      const existing = customProviderConfigs[name];
      if (!existing) return { success: false, error: 'Custom provider not found' };
      existing.customIcon = customIcon;
      return { success: true };
    },
    removeCustomProvider(name: string) {
      delete customProviderConfigs[name];
    },
    async autoConnectCliProviders() {},
    removeApiKey(name: string) {
      providerStatus = providerStatus.map((status) =>
        status.name === name ? { ...status, authenticated: false, enabled: false } : status,
      );
    },
  };

  setContext({
    config: {} as any,
    providers: providers as any,
    tools: {} as any,
    mcpManager: undefined as any,
    sessions: {} as any,
    messages: {} as any,
    tasks: {} as any,
    kory: {} as any,
    wsManager: {} as any,
  });
});

afterAll(() => {
  if (existsSync(dbPath)) rmSync(dbPath, { force: true });
  rmSync(providerRouteDataDir, { recursive: true, force: true });
  if (previousDataDir === undefined) delete process.env.KORYPHAIOS_DATA_DIR;
  else process.env.KORYPHAIOS_DATA_DIR = previousDataDir;
  if (previousKmsPassphrase === undefined) delete process.env.KORYPHAIOS_KMS_PASSPHRASE;
  else process.env.KORYPHAIOS_KMS_PASSPHRASE = previousKmsPassphrase;
  // Undo the process-wide module mocks so other test files (copilot-models,
  // provider-conformance) see the REAL codex/copilot/auth-utils modules.
  mock.restore();
});

describe('provider routes', () => {
  test('GET /api/providers returns provider status payload', async () => {
    const { response, body } = await request('/api/providers');

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.data).toEqual(providerStatus);
  });

  test('status reads return during slow verification while explicit refresh awaits it', async () => {
    const original = getContext();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const verify = mock(async () => {
      await gate;
    });
    const catalogs = mock(async () => {});
    setContext({
      ...original,
      providers: {
        ...original.providers,
        getStatus: () => providerStatus,
        autoConnectCliProviders: verify,
        refreshModelCatalogs: catalogs,
      } as any,
    });
    try {
      for (const path of ['/api/providers', '/api/providers/status']) {
        const result = await Promise.race([
          request(path),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Status read waited for verification')), 500),
          ),
        ]);
        expect(result.response.status).toBe(200);
        expect(result.body.data).toEqual(providerStatus);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(verify).toHaveBeenCalledTimes(1);
      let refreshed = false;
      const manual = request('/api/providers?refreshModels=1').then((result) => {
        refreshed = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(refreshed).toBe(false);
      release();
      expect((await manual).response.status).toBe(200);
      expect(verify).toHaveBeenCalledTimes(2);
      expect(verify.mock.calls[1]).toEqual([true]);
      expect(catalogs).toHaveBeenCalledTimes(1);
    } finally {
      release();
      setContext(original);
    }
  });

  test('GET /api/providers/catalog-refresh-status reports the adaptive refresh state', async () => {
    const { response, body } = await request('/api/providers/catalog-refresh-status');

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    // The scheduler is not started in this harness, so the route must report
    // that honestly rather than inventing per-provider cadence data.
    expect(body.data).toMatchObject({ running: false, providers: [] });
  });

  test('custom-provider creation rejects an invalid key without persisting it', async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('{"error":"Invalid token"}', { status: 401 })) as typeof fetch;
    try {
      const { response, body } = await request('/api/providers/custom', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'Rejected Gateway',
          kind: 'openai',
          baseUrl: 'https://gateway.example/v1',
          apiKey: 'bad-key',
        }),
      });

      expect(response.status).toBe(422);
      expect(body).toMatchObject({ ok: false, canSaveUnverified: false });
      expect(body.error).toContain('Nothing was saved');
      expect(customProviderConfigs['custom:rejected-gateway']).toBeUndefined();
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  test('custom-provider creation detects catalog access, normalizes, and persists models', async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [{ id: 'gateway-chat' }] }), {
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    try {
      const { response, body } = await request('/api/providers/custom', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'Verified Gateway',
          kind: 'openai',
          baseUrl: 'https://gateway.example/v1/chat/completions',
          apiKey: 'valid-key',
        }),
      });

      expect(response.status).toBe(200);
      expect(body.data).toMatchObject({
        id: 'custom:verified-gateway',
        catalogDetected: true,
        normalizedBaseUrl: 'https://gateway.example/v1',
        models: ['gateway-chat'],
      });
      expect(customProviderConfigs['custom:verified-gateway']).toMatchObject({
        baseUrl: 'https://gateway.example/v1',
        models: ['gateway-chat'],
        catalogDetected: true,
      });
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  test('catalog-less endpoints require explicit models before saving unverified', async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response('{}', { status: 404 })) as typeof fetch;
    try {
      const missingModels = await request('/api/providers/custom', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'Manual Gateway',
          baseUrl: 'https://manual.example/v1',
          allowUnverified: true,
        }),
      });
      expect(missingModels.response.status).toBe(422);
      expect(missingModels.body).toMatchObject({
        ok: false,
        canSaveUnverified: true,
        requiresManualModels: true,
      });

      const saved = await request('/api/providers/custom', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'Manual Gateway',
          baseUrl: 'https://manual.example/v1',
          models: ['manual-chat'],
          allowUnverified: true,
        }),
      });
      expect(saved.response.status).toBe(200);
      expect(saved.body.data).toMatchObject({ catalogDetected: false, models: ['manual-chat'] });
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  test('Gemini-compatible custom providers fail closed without an API key', async () => {
    const { response, body } = await request('/api/providers/custom', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: 'Keyless Gemini',
        kind: 'gemini',
        baseUrl: 'https://gemini.example/v1beta',
        models: ['gemini-custom'],
        allowUnverified: true,
      }),
    });

    expect(response.status).toBe(422);
    expect(body).toMatchObject({ ok: false, canSaveUnverified: false });
    expect(body.error).toContain('require an API key');
    expect(customProviderConfigs['custom:keyless-gemini']).toBeUndefined();
  });

  test('custom-provider deletion cannot target a built-in provider id', async () => {
    customProviderConfigs.openai = {
      name: 'openai',
      custom: false,
      disabled: false,
    };
    try {
      const { response, body } = await request('/api/providers/custom/openai', {
        method: 'DELETE',
      });

      expect(response.status).toBe(404);
      expect(body).toEqual({ ok: false, error: 'Custom provider not found' });
      expect(customProviderConfigs.openai).toBeDefined();
    } finally {
      delete customProviderConfigs.openai;
    }
  });

  test('PUT /api/providers/:name accepts model selection fields', async () => {
    const { response, body } = await request('/api/providers/openai', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiKey: 'sk-live',
        selectedModels: ['gpt-4.1-mini'],
        hideModelSelector: true,
      }),
    });

    expect(response.status).toBe(200);
    expect(body).toEqual({ ok: true });
    expect(lastSetCredentials).toEqual({
      name: 'openai',
      body: {
        apiKey: 'sk-live',
        selectedModels: ['gpt-4.1-mini'],
        hideModelSelector: true,
      },
    });
  });

  test('saved provider accounts can be created, listed, activated, and deleted', async () => {
    const create = await request('/api/providers/openai/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: 'Backup OpenAI',
        apiKey: 'sk-backup',
        baseUrl: 'https://api.openai.com/v1',
      }),
    });

    expect(create.response.status).toBe(200);
    expect(create.body.ok).toBe(true);
    expect(create.body.data.account.label).toBe('Backup OpenAI');
    expect(create.body.data.account.hasApiKey).toBe(true);
    expect(create.body.data.account.hasBaseUrl).toBe(true);

    const accountId = create.body.data.account.id as string;

    const list = await request('/api/providers/openai/accounts');
    expect(list.response.status).toBe(200);
    expect(list.body.ok).toBe(true);
    expect(list.body.data.some((account: any) => account.id === accountId)).toBe(true);

    // Knowing another provider's account ID must not make its key reusable.
    const beforeWrongProvider = lastSetCredentials;
    for (const other of ['anthropic', 'custom:other']) {
      const wrongList = await request(`/api/providers/${other}/accounts`);
      expect(wrongList.body.data.some((account: any) => account.id === accountId)).toBe(false);
      const wrongActivate = await request(
        `/api/providers/${other}/accounts/${accountId}/activate`,
        {
          method: 'POST',
        },
      );
      expect(wrongActivate.response.status).toBe(404);
      expect(lastSetCredentials).toEqual(beforeWrongProvider);
      const wrongDelete = await request(`/api/providers/${other}/accounts/${accountId}`, {
        method: 'DELETE',
      });
      expect(wrongDelete.response.status).toBe(404);
    }

    const activate = await request(`/api/providers/openai/accounts/${accountId}/activate`, {
      method: 'POST',
    });
    expect(activate.response.status).toBe(200);
    expect(activate.body.ok).toBe(true);
    expect(lastSetCredentials).toEqual({
      name: 'openai',
      body: {
        apiKey: 'sk-backup',
        baseUrl: 'https://api.openai.com/v1',
      },
    });

    const remove = await request(`/api/providers/openai/accounts/${accountId}`, {
      method: 'DELETE',
    });
    expect(remove.response.status).toBe(200);
    expect(remove.body).toEqual({ ok: true });

    const finalList = await request('/api/providers/openai/accounts');
    expect(finalList.body.data.some((account: any) => account.id === accountId)).toBe(false);
  });

  test('Grok Build auth auto-detects the local grok CLI without a manual token', async () => {
    const start = await request('/api/providers/grok/auth/start', {
      method: 'POST',
    });

    expect(start.response.status).toBe(200);
    expect(start.body.ok).toBe(true);
    expect(start.body.data.status).toBe('detected');
    expect(lastSetCredentials).toEqual({
      name: 'grok',
      body: {
        authToken: expect.stringMatching(/^cli:grok:\d+$/),
      },
    });
  });

  test('Antigravity auth auto-detects the local agy CLI without a manual token', async () => {
    const start = await request('/api/providers/antigravity/auth/start', {
      method: 'POST',
    });

    expect(start.response.status).toBe(200);
    expect(start.body.ok).toBe(true);
    expect(start.body.data.status).toBe('detected');
    expect(lastSetCredentials).toEqual({
      name: 'antigravity',
      body: {
        authToken: expect.stringMatching(/^cli:antigravity:\d+$/),
      },
    });
  });

  test('browser auth is only exposed for providers Koryphaios manages directly', async () => {
    const start = await request('/api/providers/anthropic/auth/start', {
      method: 'POST',
    });

    expect(start.response.status).toBe(404);
    expect(start.body.ok).toBe(false);

    // API-key providers do not expose a browser/OAuth flow. Google AI Studio
    // uses a Gemini API key; Google Cloud is separately represented by Vertex AI.
    const complete = await request('/api/providers/openai/auth/complete', {
      method: 'POST',
    });

    expect(complete.response.status).toBe(404);
    expect(complete.body.ok).toBe(false);

    const google = await request('/api/providers/google/auth/start', { method: 'POST' });
    expect(google.response.status).toBe(404);
    expect(google.body.ok).toBe(false);

    const codexStart = await request('/api/providers/codex/auth/start', {
      method: 'POST',
    });

    expect(codexStart.response.status).toBe(404);
    expect(codexStart.body.ok).toBe(false);

    const codexComplete = await request('/api/providers/codex/auth/complete', {
      method: 'POST',
    });

    expect(codexComplete.response.status).toBe(404);
    expect(codexComplete.body.ok).toBe(false);
  });

  test('an unapproved browser sign-in is reported as pending, not as a bad request', async () => {
    // The app-server has no ChatGPT account yet, so the user has not finished
    // approving in the browser. That is a waiting state, so the route must not
    // answer 400: a non-2xx here made the browser log a console error on every
    // "I Finished Sign-In" click made before approval landed.
    codexAccountMock.mockResolvedValueOnce({
      account: { type: 'api_key' },
      requiresOpenaiAuth: true,
    } as Awaited<ReturnType<typeof codexAccountMock>>);

    const complete = await request('/api/providers/codex-auth/auth/complete', { method: 'POST' });

    expect(complete.response.status).toBe(200);
    expect(complete.body.ok).toBe(false);
    expect(complete.body.pending).toBe(true);
    expect(complete.body.error).toBe('ChatGPT sign-in is not complete yet.');
  });

  test('device-flow providers report their automatic completion as pending', async () => {
    // Copilot and Kimi Code finish on their own poll, so their complete()
    // handler can never succeed. It previously answered 400 unconditionally.
    for (const provider of ['copilot', 'kimicode']) {
      const complete = await request(`/api/providers/${provider}/auth/complete`, {
        method: 'POST',
      });

      expect(complete.response.status).toBe(200);
      expect(complete.body.ok).toBe(false);
      expect(complete.body.pending).toBe(true);
      expect(complete.body.error).toContain('completes automatically');
    }
  });

  test('OpenAI Codex uses Koryphaios direct ChatGPT sign-in without a device code', async () => {
    const start = await request('/api/providers/codex-auth/auth/start', { method: 'POST' });
    expect(start.response.status).toBe(200);
    expect(start.body.ok).toBe(true);
    expect(start.body.data.loginId).toBe('direct-login-123');
    expect(start.body.data.verificationUri).toBeUndefined();
    expect(start.body.data.userCode).toBeUndefined();
    expect(startChatgptDirectAuthMock).toHaveBeenCalledTimes(1);
    expect(startCodexChatgptDeviceCodeLoginMock).not.toHaveBeenCalled();

    pollChatgptDirectLoginMock.mockReturnValueOnce({
      status: 'success',
      record: { email: 'user@example.com', scopes: ['chatgpt.tokens.use.direct'] },
    });
    const complete = await request('/api/providers/codex-auth/auth/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginId: 'direct-login-123' }),
    });
    expect(complete.response.status).toBe(200);
    expect(complete.body.ok).toBe(true);
    expect(hasChatgptDirectPlanUsageMock).toHaveBeenCalled();
    expect(lastSetCredentials).toEqual({
      name: 'codex-auth',
      body: { authToken: 'chatgpt-direct' },
    });
  });

  test('OpenAI Codex sign-in stays pending until the browser approval completes', async () => {
    const complete = await request('/api/providers/codex-auth/auth/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginId: 'direct-login-123' }),
    });
    expect(complete.response.status).toBe(200);
    expect(complete.body.ok).toBe(false);
    expect(complete.body.pending).toBe(true);
  });

  test('disconnecting OpenAI Codex revokes and clears the direct ChatGPT credentials', async () => {
    const result = await request('/api/providers/codex-auth', { method: 'DELETE' });

    expect(result.response.status).toBe(200);
    expect(result.body).toEqual({ ok: true });
    expect(disconnectChatgptDirectMock).toHaveBeenCalledTimes(1);
    expect(logoutCodexAppServerMock).not.toHaveBeenCalled();
  });

  test('disconnect deletes the direct secret on disk even without config or registry state', async () => {
    const isolatedDataDir = mkdtempSync(join(tmpdir(), 'kory-provider-disconnect-'));
    const previousDataDir = process.env.KORYPHAIOS_DATA_DIR;
    process.env.KORYPHAIOS_DATA_DIR = isolatedDataDir;
    try {
      expect(existsSync(join(isolatedDataDir, 'koryphaios.json'))).toBe(false);
      upsertProviderSecrets(isolatedDataDir, 'openai', { apiKey: 'synthetic-route-secret' });
      upsertProviderSecrets(isolatedDataDir, 'anthropic', {
        apiKey: 'synthetic-preserved-secret',
      });

      const result = await request('/api/providers/openai', { method: 'DELETE' });

      expect(result.response.status).toBe(200);
      expect(result.body).toEqual({ ok: true });
      const stored = loadProviderSecrets(isolatedDataDir);
      expect(stored.openai).toBeUndefined();
      expect(stored.anthropic).toBeDefined();
    } finally {
      if (previousDataDir === undefined) delete process.env.KORYPHAIOS_DATA_DIR;
      else process.env.KORYPHAIOS_DATA_DIR = previousDataDir;
      rmSync(isolatedDataDir, { recursive: true, force: true });
    }
  });

  test('Copilot browser auth returns device flow details and activates on poll', async () => {
    const start = await request('/api/providers/copilot/auth/start', {
      method: 'POST',
    });

    expect(start.response.status).toBe(200);
    expect(start.body.ok).toBe(true);
    expect(start.body.data.userCode).toBe('ABCD-EFGH');
    expect(start.body.data.verificationUriComplete).toContain('github.com/login/device');

    const poll = await request('/api/providers/copilot/auth/poll', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceCode: 'device-code-123' }),
    });

    expect(poll.response.status).toBe(200);
    expect(poll.body.ok).toBe(true);
    expect(poll.body.data.status).toBe('connected');
    expect(lastSetCredentials).toEqual({
      name: 'copilot',
      body: {
        authToken: 'gho_device_token',
      },
    });
  });

  test('Kimi Code browser auth uses the official device flow and activates on poll', async () => {
    const start = await request('/api/providers/kimicode/auth/start', {
      method: 'POST',
    });

    expect(start.response.status).toBe(200);
    expect(start.body.ok).toBe(true);
    expect(start.body.data.deviceCode).toBe('kimi-device-code-123');
    expect(start.body.data.userCode).toBe('KIMI-5678');
    expect(start.body.data.verificationUriComplete).toContain('auth.kimi.com');

    const poll = await request('/api/providers/kimicode/auth/poll', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceCode: 'kimi-device-code-123' }),
    });

    expect(poll.response.status).toBe(200);
    expect(poll.body.ok).toBe(true);
    expect(poll.body.data.status).toBe('connected');
    expect(saveKimiCodeAuthStateMock).toHaveBeenCalled();
    expect(lastSetCredentials).toEqual({
      name: 'kimicode',
      body: {
        authToken: 'oauth:kimicode:test-marker',
      },
    });
  });
});
