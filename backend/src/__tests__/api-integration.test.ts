// Integration tests for API endpoints
import { describe, test, expect, beforeAll, afterAll, setDefaultTimeout } from 'bun:test';
import { dirname, join } from 'path';
import { existsSync } from 'fs';
import { canBindLoopback } from './runtime-capabilities';

const TEST_PORT = 3301;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;
const LOOPBACK_AVAILABLE = canBindLoopback();
let serverProc: Bun.Subprocess | null = null;
let authToken = '';
setDefaultTimeout(90000);

type ReqOpts = {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT' | 'OPTIONS';
  headers?: Record<string, string>;
  body?: unknown;
};

function request(path: string, opts: ReqOpts = {}) {
  const args = [
    '-sS',
    '--path-as-is',
    '-X',
    opts.method ?? 'GET',
    '-o',
    '-',
    '-w',
    '\n%{http_code}',
    `${BASE_URL}${path}`,
  ];
  const headers = opts.headers ?? {};
  for (const [k, v] of Object.entries(headers)) {
    args.push('-H', `${k}: ${v}`);
  }
  if (opts.body !== undefined) {
    args.push(
      '--data-binary',
      typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body),
    );
  }

  const proc = Bun.spawnSync(['curl', ...args], { stdout: 'pipe', stderr: 'pipe' });
  if (proc.exitCode !== 0) {
    const stderr = proc.stderr ? new TextDecoder().decode(proc.stderr) : '';
    throw new Error(stderr || `curl exited ${proc.exitCode}`);
  }

  const output = proc.stdout ? new TextDecoder().decode(proc.stdout) : '';
  const idx = output.lastIndexOf('\n');
  const bodyText = idx >= 0 ? output.slice(0, idx) : '';
  const status = Number(idx >= 0 ? output.slice(idx + 1).trim() : '0');
  let json: any = null;
  try {
    json = bodyText ? JSON.parse(bodyText) : null;
  } catch {
    json = null;
  }

  return { status, bodyText, json };
}

async function waitForServerReady(timeoutMs = 60000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = request('/api/health');
      if (res.status === 200) return;
    } catch {
      // Retry until timeout
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  let stderr = '';
  if (serverProc?.stderr) {
    const stderrText = await new Response(serverProc.stderr).text();
    stderr = stderrText.trim();
  }

  throw new Error(
    `Backend did not become ready on ${BASE_URL} within ${timeoutMs}ms${stderr ? `\n${stderr}` : ''}`,
  );
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return authToken ? { Authorization: authToken, ...extra } : extra;
}

beforeAll(async () => {
  if (!LOOPBACK_AVAILABLE) return;
  const backendDir = join(dirname(import.meta.dir), '..');
  const serverPath = join(backendDir, 'src', 'server.ts');
  if (!existsSync(serverPath)) {
    throw new Error(`Server entry not found at ${serverPath}`);
  }
  serverProc = Bun.spawn(['bun', 'run', serverPath], {
    cwd: backendDir,
    env: {
      ...process.env,
      KORYPHAIOS_PORT: String(TEST_PORT),
      SESSION_TOKEN_SECRET:
        process.env.SESSION_TOKEN_SECRET ?? 'test_only_not_for_production_aaaaaaaaaa',
      JWT_SECRET:
        process.env.JWT_SECRET ??
        'test_secret_for_testing_only_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    stdout: 'ignore',
    stderr: 'pipe', // Capture stderr to debug startup issues
  });
  await waitForServerReady();

  const sessionRes = request('/api/auth/session', { method: 'POST' });
  if (sessionRes.status !== 200 || !sessionRes.json?.data?.bearerToken) {
    throw new Error(`Failed to initialize test auth: ${sessionRes.bodyText}`);
  }
  authToken = sessionRes.json.data.bearerToken;
});

afterAll(async () => {
  if (!LOOPBACK_AVAILABLE) return;
  if (serverProc) {
    serverProc.kill();
    await serverProc.exited;
    serverProc = null;
  }
});

describe.skipIf(!LOOPBACK_AVAILABLE)('API Integration Tests', () => {
  describe('GET /api/health', () => {
    test('returns health status', async () => {
      const res = request('/api/health');

      expect(res.status).toBe(200);
      expect(res.json?.ok).toBe(true);
      expect(res.json?.data).toHaveProperty('version');
    });
  });

  describe('Host and Origin guards', () => {
    test('rejects a foreign Host header (DNS rebinding)', () => {
      const res = request('/api/auth/session', {
        method: 'POST',
        headers: { Host: 'rebind.attacker.test' },
      });

      expect(res.status).toBe(403);
      expect(res.json?.ok).toBe(false);
    });

    test('rejects a foreign Host on a data route before auth', () => {
      const res = request('/api/sessions', { headers: { Host: 'rebind.attacker.test' } });

      expect(res.status).toBe(403);
    });

    test('rejects a cross-origin bootstrap', () => {
      const res = request('/api/auth/session', {
        method: 'POST',
        headers: { Origin: 'https://attacker.example' },
      });

      expect(res.status).toBe(403);
      expect(res.json?.ok).toBe(false);
    });

    test('still bootstraps for a loopback client', () => {
      const res = request('/api/auth/session', {
        method: 'POST',
        headers: { Origin: 'http://localhost:5173' },
      });

      expect(res.status).toBe(200);
      expect(res.json?.data?.bearerToken).toBeDefined();
    });
  });

  describe('Sessions API', () => {
    let sessionId: string;

    test('POST /api/sessions creates a new session', async () => {
      const res = request('/api/sessions', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: { title: 'Test Session' },
      });

      expect(res.status).toBe(200);
      expect(res.json?.ok).toBe(true);
      expect(res.json?.data).toHaveProperty('id');
      expect(res.json?.data?.title).toBe('Test Session');

      sessionId = res.json.data.id;
    });

    test('GET /api/sessions lists all sessions', async () => {
      const res = request('/api/sessions', { headers: authHeaders() });

      expect(res.status).toBe(200);
      expect(res.json?.ok).toBe(true);
      expect(Array.isArray(res.json?.data)).toBe(true);
      expect(res.json.data.length).toBeGreaterThan(0);
    });

    test('GET /api/sessions/:id returns session details', async () => {
      const res = request(`/api/sessions/${sessionId}`, { headers: authHeaders() });

      expect(res.status).toBe(200);
      expect(res.json?.ok).toBe(true);
      expect(res.json?.data?.id).toBe(sessionId);
    });

    test('PATCH /api/sessions/:id updates session title', async () => {
      const newTitle = 'Updated Test Session';
      const res = request(`/api/sessions/${sessionId}`, {
        method: 'PATCH',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: { title: newTitle },
      });

      expect(res.status).toBe(200);
      expect(res.json?.ok).toBe(true);
      expect(res.json?.data?.title).toBe(newTitle);
    });

    test('GET /api/messages/:sessionId returns message projection object', async () => {
      const res = request(`/api/messages/${sessionId}`, { headers: authHeaders() });

      expect(res.status).toBe(200);
      expect(res.json?.ok).toBe(true);
      const data = res.json?.data;
      expect(data).toBeDefined();
      expect(Array.isArray(data?.messages)).toBe(true);
      expect(data?.activeMessageId === null || typeof data?.activeMessageId === 'string').toBe(
        true,
      );
      expect(typeof data?.conversationRevision).toBe('number');
      expect(typeof data?.providerConversationRevision).toBe('number');
    });

    test('DELETE /api/sessions/:id deletes session', async () => {
      // Create a fresh session for this test so it is self-contained and
      // does not depend on sessionId from a prior test that may have been
      // deleted or left in a bad state by a previous run.
      const createRes = request('/api/sessions', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: { title: 'Delete Test Session' },
      });
      expect(createRes.status).toBe(200);
      expect(createRes.json?.data?.id).toBeTruthy();
      const deleteSessionId = createRes.json.data.id;

      const res = request(`/api/sessions/${deleteSessionId}`, {
        method: 'DELETE',
        headers: authHeaders(),
      });
      expect(res.status).toBe(200);
      expect(res.json?.ok).toBe(true);

      const getRes = request(`/api/sessions/${deleteSessionId}`, { headers: authHeaders() });
      expect(getRes.status).toBe(404);
    });
  });

  describe('Providers API', () => {
    test('GET /api/providers returns provider status', async () => {
      const res = request('/api/providers', { headers: authHeaders() });

      expect(res.status).toBe(200);
      expect(res.json?.ok).toBe(true);
      expect(Array.isArray(res.json?.data)).toBe(true);
    });
  });

  describe('CORS Headers', () => {
    const nativeDevOrigins = ['http://127.0.0.1:3003', 'http://localhost:3003'];
    const packagedTauriOrigins = [
      'http://tauri.localhost',
      'https://tauri.localhost',
      'tauri://localhost',
    ];

    test.each(nativeDevOrigins)('allows native dev GET origin %s', async (origin) => {
      const res = await fetch(`${BASE_URL}/api/health`, { headers: { Origin: origin } });

      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBe(origin);
      expect(res.headers.get('vary')).toContain('Origin');
    });

    test.each(nativeDevOrigins)('allows native dev OPTIONS origin %s', async (origin) => {
      const res = await fetch(`${BASE_URL}/api/sessions`, {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'GET',
        },
      });

      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-origin')).toBe(origin);
      expect(res.headers.get('access-control-allow-methods')).toContain('GET');
    });

    test.each(packagedTauriOrigins)('allows packaged Tauri GET origin %s', async (origin) => {
      const res = await fetch(`${BASE_URL}/api/health`, { headers: { Origin: origin } });

      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBe(origin);
      expect(res.headers.get('vary')).toContain('Origin');
    });

    test.each(packagedTauriOrigins)('allows packaged Tauri OPTIONS origin %s', async (origin) => {
      const res = await fetch(`${BASE_URL}/api/sessions`, {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'GET',
        },
      });

      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-origin')).toBe(origin);
      expect(res.headers.get('access-control-allow-methods')).toContain('GET');
    });

    test.each(['GET', 'OPTIONS'] as const)(
      'does not allow a disallowed origin on %s',
      async (method) => {
        const res = await fetch(`${BASE_URL}/api/health`, {
          method,
          headers: {
            Origin: 'https://attacker.example',
            ...(method === 'OPTIONS' ? { 'Access-Control-Request-Method': 'GET' } : {}),
          },
        });

        expect(res.headers.get('access-control-allow-origin')).toBeNull();
      },
    );
  });
});
