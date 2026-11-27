import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Server } from 'bun';
import {
  classifyExecutable,
  configFromEnv,
  evaluateHealth,
  runVerification,
  summarizeSamples,
  type VerifyConfig,
} from './verify-packaged-runtime';

// ─── Stub backend ───────────────────────────────────────────────────────────
// Mirrors the real contract: compat-shaped /api/health, session mint/revoke,
// guarded discover, adapter-static frontend, and a /ws upgrade that requires
// the bearer token (Authorization header or ?auth= query).

const BEARER = 'Bearer sid-1:sig-1';
const INDEX_HTML = `<!doctype html><html><head><title>Koryphaios</title></head>
<body><script type="module" src="/_app/immutable/entry/start.ABC.js"></script></body></html>`;

interface StubOptions {
  /** Delay /api/health by this much while discovery is in flight. */
  starveHealthDuringDiscover?: boolean;
  discoverDelayMs?: number;
  bundleHash?: string | null;
  bundleHashEnforced?: boolean;
}

function startStub(opts: StubOptions = {}): Server<{ id: string }> {
  let discoverInFlight = false;
  return Bun.serve<{ id: string }>({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req, server) {
      const url = new URL(req.url);
      if (url.pathname === '/ws') {
        const auth = req.headers.get('authorization') ?? url.searchParams.get('auth');
        if (auth !== BEARER) {
          return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), {
            status: 401,
          });
        }
        if (server.upgrade(req, { data: { id: 'c1' } })) return undefined;
        return new Response('upgrade failed', { status: 400 });
      }
      if (url.pathname === '/api/health') {
        if (discoverInFlight && opts.starveHealthDuringDiscover) {
          await Bun.sleep(6_000);
        }
        return Response.json({
          ok: true,
          data: {
            id: 'koryphaios',
            version: '0.5.0',
            uptime: 1,
            pid: process.pid,
            compat: {
              minFrontend: '0.5.0',
              currentFrontend: '0.5.0',
              bundleHash: 'bundleHash' in opts ? opts.bundleHash : 'stubhash',
              bundleHashEnforced: opts.bundleHashEnforced ?? true,
              serverStartedAt: 1,
            },
          },
        });
      }
      if (url.pathname === '/api/auth/session' && req.method === 'POST') {
        return Response.json({
          ok: true,
          data: { bearerToken: BEARER, sessionId: 'sid-1', expiresAt: Date.now() + 60_000 },
        });
      }
      if (url.pathname === '/api/auth/session' && req.method === 'DELETE') {
        return Response.json({ ok: true });
      }
      if (url.pathname === '/api/auth/status') {
        const authed = req.headers.get('authorization') === BEARER;
        return Response.json({ ok: true, data: { authenticated: authed, session: null } });
      }
      if (url.pathname === '/api/cli-chat-import/discover') {
        if (req.headers.get('authorization') !== BEARER) {
          return Response.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
        }
        discoverInFlight = true;
        await Bun.sleep(opts.discoverDelayMs ?? 600);
        discoverInFlight = false;
        return Response.json({
          ok: true,
          data: {
            providers: [
              { id: 'claude', storageFound: true, chatCount: 3, projectCount: 1 },
              { id: 'codex', storageFound: false, chatCount: 0, projectCount: 0 },
            ],
          },
        });
      }
      if (url.pathname === '/kory-bundle.json') {
        return Response.json({
          schemaVersion: 1,
          kind: 'koryphaios-frontend-bundle',
          version: '0.5.0',
          bundleHash: 'bundleHash' in opts ? opts.bundleHash : 'stubhash',
        });
      }
      if (url.pathname === '/_app/version.json') {
        return Response.json({ version: '1795636597020' });
      }
      if (url.pathname === '/app.config.json') {
        return Response.json({ app: { identifier: 'com.sylorlabs.koryphaios' } });
      }
      if (url.pathname.startsWith('/api')) {
        return Response.json({ ok: false, error: 'Not Found' }, { status: 404 });
      }
      // Adapter-static: index.html for / and SPA fallback for unknown routes.
      return new Response(INDEX_HTML, { headers: { 'content-type': 'text/html' } });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ type: 'provider.status', payload: {}, timestamp: Date.now() }));
      },
      message() {},
    },
  });
}

function cfgFor(server: Server<unknown>, extra: Partial<VerifyConfig> = {}): VerifyConfig {
  const baseUrl = `http://127.0.0.1:${server.port}`;
  return {
    ...configFromEnv([]),
    baseUrl,
    wsUrl: `ws://127.0.0.1:${server.port}/ws`,
    healthMaxMs: 2_500,
    sampleIntervalMs: 50,
    baselineSamples: 2,
    timeoutMs: 8_000,
    ...extra,
  };
}

let stub: Server<{ id: string }> | undefined;

describe('verify-packaged-runtime', () => {
  describe('pure evaluators', () => {
    test('evaluateHealth accepts the packaged compat shape', () => {
      const e = evaluateHealth({
        ok: true,
        data: {
          id: 'koryphaios',
          version: '0.5.0',
          pid: 4523,
          compat: { bundleHash: 'abc', bundleHashEnforced: true },
        },
      });
      expect(e.problems).toEqual([]);
      expect(e.version).toBe('0.5.0');
      expect(e.pid).toBe(4523);
      expect(e.bundleHash).toBe('abc');
      expect(e.bundleHashEnforced).toBe(true);
    });

    test('evaluateHealth flags missing fields and non-JSON', () => {
      expect(evaluateHealth(null).problems.length).toBeGreaterThan(0);
      const e = evaluateHealth({ ok: true, data: {} });
      expect(e.problems).toContain('missing data.version');
      expect(e.problems).toContain('missing/invalid data.pid');
    });

    test('classifyExecutable separates packaged, dev and unknown', () => {
      expect(
        classifyExecutable(
          '/Users/x/Library/Application Support/com.sylorlabs.koryphaios/runtime/koryphaios-service-0.5.0-abc',
          null,
        ),
      ).toBe('packaged');
      expect(classifyExecutable('/opt/homebrew/bin/bun', 'bun backend/src/index.ts')).toBe('dev');
      expect(classifyExecutable(null, null)).toBe('unknown');
      expect(classifyExecutable('/usr/bin/whateverd', null)).toBe('unknown');
    });

    test('summarizeSamples counts failures and over-threshold samples', () => {
      const s = summarizeSamples(
        [
          { at: 1, ok: true, httpStatus: 200, latencyMs: 5 },
          { at: 2, ok: true, httpStatus: 200, latencyMs: 9_999 },
          { at: 3, ok: false, httpStatus: 0, latencyMs: 3_000, error: 'timeout' },
        ],
        3_000,
      );
      expect(s.count).toBe(3);
      expect(s.failures).toBe(1);
      // overThreshold is strictly > max: only the 9999ms sample; the timed-out
      // sample lands exactly at 3000ms and is counted via `failures` instead.
      expect(s.overThreshold).toBe(1);
      expect(s.maxLatencyMs).toBe(9_999);
    });
  });

  describe('against a stub service', () => {
    beforeAll(() => {
      stub = startStub();
    });
    afterAll(() => {
      stub?.stop(true);
    });

    test('passes a well-behaved packaged service', async () => {
      const cfg = cfgFor(stub!);
      const report = await runVerification(cfg);
      const summary = Object.fromEntries(report.checks.map((c) => [c.check, c.status]));
      expect(summary.health).toBe('pass');
      expect(summary.backend_identity).toBeDefined();
      expect(summary.auth_session).toBe('pass');
      expect(summary.frontend_static).toBe('pass');
      expect(summary.discover_health).toBe('pass');
      expect(summary.websocket).toBe('pass');
      expect(report.status).toBe('pass');
    }, 30_000);

    test('websocket check reports a working auth path and first frame', async () => {
      const cfg = cfgFor(stub!);
      const report = await runVerification(cfg);
      const ws = report.checks.find((c) => c.check === 'websocket')!;
      expect(ws.status).toBe('pass');
      expect(ws.detail.opened).toBe(true);
      expect(ws.detail.unauthenticatedRejected).toBe(true);
      expect(ws.detail.firstMessage).toBe('provider.status');
    }, 30_000);

    test('expected-version mismatch fails the health check', async () => {
      const cfg = cfgFor(stub!, { expectedVersion: '9.9.9' });
      const report = await runVerification(cfg);
      expect(report.checks.find((c) => c.check === 'health')!.status).toBe('fail');
      expect(report.status).toBe('fail');
    }, 30_000);
  });

  describe('health starvation during discovery', () => {
    test('fails when /api/health stalls while discover is in flight', async () => {
      const starving = startStub({ starveHealthDuringDiscover: true, discoverDelayMs: 1_200 });
      try {
        const cfg = cfgFor(starving, { healthMaxMs: 400, timeoutMs: 15_000 });
        const report = await runVerification(cfg);
        const dh = report.checks.find((c) => c.check === 'discover_health')!;
        expect(dh.status).toBe('fail');
        expect((dh.detail.inflight as { failures: number }).failures).toBeGreaterThan(0);
        expect(report.status).toBe('fail');
      } finally {
        starving.stop(true);
      }
    }, 60_000);
  });
});
