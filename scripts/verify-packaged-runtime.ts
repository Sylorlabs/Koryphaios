#!/usr/bin/env bun
/**
 * Packaged-runtime smoke verification for a RUNNING Koryphaios service.
 *
 * Targets the real desktop service (default http://127.0.0.1:27631) and checks
 * the payload that is actually serving — not a dev backend started from this
 * repo. It is evidence collection only: no provider calls, no writes, no
 * restarts. The single mutating call is minting (and revoking) one local auth
 * session, which the API is designed to issue to loopback clients.
 *
 * Checks (one JSONL record each on stdout):
 *   health           /api/health shape: version, pid, compat.bundleHash
 *   backend_identity pid -> executable path; packaged vs dev classification
 *   auth_session     POST /api/auth/session mint + /api/auth/status + revoke
 *   frontend_static  / serves the adapter-static payload (immutable _app
 *                    assets, SPA fallback, _app/version.json, app.config.json)
 *   discover_health  /api/cli-chat-import/discover?force=1 in flight while
 *                    /api/health is sampled repeatedly; fails if health goes
 *                    unavailable or exceeds KORY_VERIFY_HEALTH_MAX_MS
 *   websocket        /ws upgrade with the minted bearer (Authorization header
 *                    under Bun, ?auth= fallback); unauthenticated probe must
 *                    be rejected
 *   summary          totals; process exit is nonzero when any check fails
 *
 * Env overrides:
 *   KORY_VERIFY_BASE_URL               default http://127.0.0.1:27631
 *   KORY_VERIFY_WS_URL                 default <base>/ws with ws(s) scheme
 *   KORY_VERIFY_TIMEOUT_MS             per-request timeout, default 10000
 *   KORY_VERIFY_HEALTH_MAX_MS          max allowed health latency during
 *                                      discovery, default 3000
 *   KORY_VERIFY_SAMPLE_INTERVAL_MS     default 250
 *   KORY_VERIFY_BASELINE_SAMPLES       pre-discovery baseline count, default 3
 *   KORY_VERIFY_MIN_INFLIGHT_SAMPLES   default 2 (below -> warn windowTooShort)
 *   KORY_VERIFY_DISCOVER_TIMEOUT_MS    default 185000 (matches scan timeout)
 *   KORY_VERIFY_SKIP_DISCOVER=1        skip the discovery starvation check
 *   KORY_VERIFY_EXPECT_VERSION         fail if /api/health version differs
 *   KORY_VERIFY_EXPECT_BUNDLE_HASH     fail if compat.bundleHash differs
 *   KORY_VERIFY_EXPECT_FRONTEND_VERSION fail if _app/version.json differs
 *   KORY_VERIFY_EXPECT_PID             fail if /api/health pid differs
 *   KORY_VERIFY_EXPECT_PACKAGED=1      fail if exe is not classified packaged
 *   KORY_VERIFY_STRICT=1               warnings also fail the run
 *
 * Flags: --base-url=..., --ws-url=..., --pretty, --no-discover, --strict
 * Usage: bun run scripts/verify-packaged-runtime.ts [--pretty]
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { SERVER } from '../backend/src/constants';

const execFileAsync = promisify(execFile);

// ─── Types ──────────────────────────────────────────────────────────────────

export type CheckStatus = 'pass' | 'fail' | 'warn' | 'skip';

export interface CheckResult {
  check: string;
  status: CheckStatus;
  durationMs: number;
  detail: Record<string, unknown>;
}

export interface VerifyConfig {
  baseUrl: string;
  wsUrl: string;
  timeoutMs: number;
  healthMaxMs: number;
  sampleIntervalMs: number;
  baselineSamples: number;
  minInflightSamples: number;
  discoverTimeoutMs: number;
  skipDiscover: boolean;
  strict: boolean;
  pretty: boolean;
  expectedVersion?: string;
  expectedBundleHash?: string;
  expectedFrontendVersion?: string;
  expectedPid?: number;
  expectPackaged: boolean;
}

export interface VerifyReport {
  status: 'pass' | 'fail';
  durationMs: number;
  checks: CheckResult[];
}

interface FetchJsonResult {
  ok: boolean;
  httpStatus: number;
  latencyMs: number;
  json: Record<string, unknown> | null;
  error?: string;
}

interface HealthSample {
  at: number;
  ok: boolean;
  httpStatus: number;
  latencyMs: number;
  error?: string;
}

// ─── Config ────────────────────────────────────────────────────────────────

function numEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function strEnv(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  return raw ? raw : undefined;
}

function boolEnv(name: string): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

export function configFromEnv(argv: string[] = process.argv.slice(2)): VerifyConfig {
  const arg = (name: string): string | undefined => {
    const prefix = `--${name}=`;
    return argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
  };
  const baseUrl = (
    arg('base-url') ??
    strEnv('KORY_VERIFY_BASE_URL') ??
    `http://127.0.0.1:${SERVER.PACKAGED_PORT}`
  ).replace(/\/+$/, '');
  const wsDefault = `${baseUrl.replace(/^http/, 'ws')}/ws`;
  return {
    baseUrl,
    wsUrl: arg('ws-url') ?? strEnv('KORY_VERIFY_WS_URL') ?? wsDefault,
    timeoutMs: numEnv('KORY_VERIFY_TIMEOUT_MS', 10_000),
    healthMaxMs: numEnv('KORY_VERIFY_HEALTH_MAX_MS', 3_000),
    sampleIntervalMs: numEnv('KORY_VERIFY_SAMPLE_INTERVAL_MS', 250),
    baselineSamples: Math.max(1, numEnv('KORY_VERIFY_BASELINE_SAMPLES', 3)),
    minInflightSamples: Math.max(1, numEnv('KORY_VERIFY_MIN_INFLIGHT_SAMPLES', 2)),
    discoverTimeoutMs: numEnv('KORY_VERIFY_DISCOVER_TIMEOUT_MS', 185_000),
    skipDiscover: argv.includes('--no-discover') || boolEnv('KORY_VERIFY_SKIP_DISCOVER'),
    strict: argv.includes('--strict') || boolEnv('KORY_VERIFY_STRICT'),
    pretty: argv.includes('--pretty'),
    expectedVersion: strEnv('KORY_VERIFY_EXPECT_VERSION'),
    expectedBundleHash: strEnv('KORY_VERIFY_EXPECT_BUNDLE_HASH'),
    expectedFrontendVersion: strEnv('KORY_VERIFY_EXPECT_FRONTEND_VERSION'),
    expectedPid: strEnv('KORY_VERIFY_EXPECT_PID')
      ? Number(strEnv('KORY_VERIFY_EXPECT_PID'))
      : undefined,
    expectPackaged: boolEnv('KORY_VERIFY_EXPECT_PACKAGED'),
  };
}

// ─── HTTP helpers ───────────────────────────────────────────────────────────

async function fetchJson(
  url: string,
  options: { timeoutMs: number; method?: string; headers?: Record<string, string>; body?: string },
): Promise<FetchJsonResult> {
  const started = performance.now();
  try {
    const res = await fetch(url, {
      method: options.method ?? 'GET',
      headers: options.headers,
      body: options.body,
      signal: AbortSignal.timeout(options.timeoutMs),
      redirect: 'manual',
    });
    const latencyMs = performance.now() - started;
    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = null;
    }
    return { ok: res.ok, httpStatus: res.status, latencyMs, json };
  } catch (err: unknown) {
    return {
      ok: false,
      httpStatus: 0,
      latencyMs: performance.now() - started,
      json: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function fetchText(
  url: string,
  options: { timeoutMs: number },
): Promise<{ ok: boolean; httpStatus: number; latencyMs: number; body: string; error?: string }> {
  const started = performance.now();
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(options.timeoutMs),
      redirect: 'manual',
    });
    return {
      ok: res.ok,
      httpStatus: res.status,
      latencyMs: performance.now() - started,
      body: await res.text(),
    };
  } catch (err: unknown) {
    return {
      ok: false,
      httpStatus: 0,
      latencyMs: performance.now() - started,
      body: '',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ─── Pure evaluators (unit-tested) ─────────────────────────────────────────

export interface HealthEvaluation {
  problems: string[];
  version?: string;
  pid?: number;
  bundleHash?: string | null;
  bundleHashEnforced?: boolean;
  id?: string;
}

/** Shape contract for GET /api/health: { ok, data: { version, pid, compat? } }. */
export function evaluateHealth(json: Record<string, unknown> | null): HealthEvaluation {
  const problems: string[] = [];
  if (!json) return { problems: ['response is not JSON'] };
  if (json.ok !== true) problems.push('ok is not true');
  const data = json.data as Record<string, unknown> | undefined;
  if (!data || typeof data !== 'object') {
    problems.push('missing data object');
    return { problems };
  }
  const version = typeof data.version === 'string' ? data.version : undefined;
  if (!version) problems.push('missing data.version');
  const pid =
    typeof data.pid === 'number' && Number.isInteger(data.pid) && data.pid > 0
      ? data.pid
      : undefined;
  if (pid === undefined) problems.push('missing/invalid data.pid');
  const compat = data.compat as Record<string, unknown> | undefined;
  const bundleHash =
    compat && (typeof compat.bundleHash === 'string' || compat.bundleHash === null)
      ? (compat.bundleHash as string | null)
      : undefined;
  const bundleHashEnforced =
    compat && typeof compat.bundleHashEnforced === 'boolean'
      ? compat.bundleHashEnforced
      : undefined;
  const id = typeof data.id === 'string' ? data.id : undefined;
  return { problems, version, pid, bundleHash, bundleHashEnforced, id };
}

export type ExecutableClass = 'packaged' | 'dev' | 'unknown';

/**
 * Heuristic for "is this the packaged payload". Packaged services are named
 * koryphaios-service-* and live under the app's runtime dir or inside the .app
 * bundle; dev backends run under bun/node executables.
 */
export function classifyExecutable(exePath: string | null, args: string | null): ExecutableClass {
  const hay = `${exePath ?? ''}\n${args ?? ''}`.toLowerCase();
  if (!hay.trim()) return 'unknown';
  if (
    /koryphaios-service-|koryphaios-backend|com\.sylorlabs\.koryphaios|\.app[\\/]contents[\\/]/i.test(
      hay,
    )
  ) {
    return 'packaged';
  }
  const base = (exePath ?? '').split(/[\\/]/).pop() ?? '';
  if (/^(bun|node|bun\.exe|node\.exe)$/i.test(base)) return 'dev';
  if (/\b(server\.ts|packaged-entry|src[\\/]index|bun run|node .*server)/i.test(hay)) return 'dev';
  return 'unknown';
}

export interface SampleSummary {
  count: number;
  failures: number;
  overThreshold: number;
  maxLatencyMs: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
}

export function summarizeSamples(samples: HealthSample[], maxLatencyMs: number): SampleSummary {
  const latencies = samples.map((s) => s.latencyMs).sort((a, b) => a - b);
  const failures = samples.filter((s) => !s.ok).length;
  const overThreshold = samples.filter((s) => s.latencyMs > maxLatencyMs).length;
  const sum = latencies.reduce((a, b) => a + b, 0);
  const p95 =
    latencies.length > 0
      ? latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * 0.95) - 1)]!
      : 0;
  return {
    count: samples.length,
    failures,
    overThreshold,
    maxLatencyMs: latencies.length ? Math.round(latencies[latencies.length - 1]!) : 0,
    avgLatencyMs: latencies.length ? Math.round(sum / latencies.length) : 0,
    p95LatencyMs: Math.round(p95),
  };
}

// ─── Process identity ───────────────────────────────────────────────────────

async function processIdentity(
  pid: number,
): Promise<{ exe: string | null; args: string | null; error?: string }> {
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync(
        'powershell',
        ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).Path`],
        { timeout: 8_000 },
      );
      const exe = stdout.trim() || null;
      return { exe, args: exe };
    } catch (err: unknown) {
      return { exe: null, args: null, error: err instanceof Error ? err.message : String(err) };
    }
  }
  let args: string | null = null;
  let exe: string | null = null;
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'args='], {
      timeout: 8_000,
    });
    args = stdout.trim() || null;
  } catch (err: unknown) {
    return { exe: null, args: null, error: err instanceof Error ? err.message : String(err) };
  }
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'comm='], {
      timeout: 8_000,
    });
    exe = stdout.trim() || null;
  } catch {
    // comm may be unavailable; args still identifies the process.
  }
  // `comm` truncates on some platforms; the first lsof txt node is the exact
  // executable image and survives paths containing spaces.
  if (!exe || exe.length < (args?.length ?? 0)) {
    try {
      const { stdout } = await execFileAsync(
        'lsof',
        ['-a', '-p', String(pid), '-d', 'txt', '-Fn'],
        { timeout: 8_000 },
      );
      const first = stdout.split('\n').find((l) => l.startsWith('n/'));
      if (first) exe = first.slice(1);
    } catch {
      // lsof is a best-effort hint only.
    }
  }
  return { exe, args };
}

// ─── WebSocket probes ───────────────────────────────────────────────────────

interface WsProbeResult {
  opened: boolean;
  rejected: boolean;
  timedOut: boolean;
  via: 'authorization-header' | 'auth-query' | 'none';
  firstMessageType: string | null;
  error?: string;
}

function connectWs(
  url: string,
  token: string | null,
  viaHeader: boolean,
  timeoutMs: number,
): Promise<WsProbeResult> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const done = (r: WsProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // already closed
      }
      resolvePromise(r);
    };
    const timer = setTimeout(
      () =>
        done({
          opened: false,
          rejected: false,
          timedOut: true,
          via: viaHeader ? 'authorization-header' : token ? 'auth-query' : 'none',
          firstMessageType: null,
          error: 'timed out waiting for open/close',
        }),
      timeoutMs,
    );
    let ws: WebSocket;
    const via: WsProbeResult['via'] = viaHeader
      ? 'authorization-header'
      : token
        ? 'auth-query'
        : 'none';
    try {
      let target = url;
      const init: unknown[] = [];
      if (token && viaHeader) {
        // Bun-specific: headers option on the WebSocket constructor. Mirrors
        // the desktop webview path (Authorization header on the upgrade).
        init.push({ headers: { authorization: token } });
      } else if (token) {
        const u = new URL(url);
        u.searchParams.set('auth', token);
        target = u.toString();
      }
      ws = new (WebSocket as unknown as new (u: string, ...rest: unknown[]) => WebSocket)(
        target,
        ...init,
      );
    } catch (err: unknown) {
      clearTimeout(timer);
      resolvePromise({
        opened: false,
        rejected: false,
        timedOut: false,
        via,
        firstMessageType: null,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    let firstMessageType: string | null = null;
    ws.onmessage = (ev: MessageEvent) => {
      if (firstMessageType) return;
      try {
        const parsed = JSON.parse(String(ev.data)) as { type?: string };
        firstMessageType = typeof parsed.type === 'string' ? parsed.type : 'untyped';
      } catch {
        firstMessageType = 'unparseable';
      }
    };
    ws.onopen = () => {
      // Give the server a moment to push its initial provider.status frame so
      // the report carries evidence the socket is genuinely live.
      setTimeout(
        () =>
          done({
            opened: true,
            rejected: false,
            timedOut: false,
            via,
            firstMessageType,
          }),
        1_500,
      );
    };
    ws.onerror = () =>
      done({
        opened: false,
        rejected: true,
        timedOut: false,
        via,
        firstMessageType: null,
        error: 'websocket error (handshake rejected or transport failure)',
      });
    ws.onclose = (ev: CloseEvent) => {
      if (!ev.wasClean || !ev.code || ev.code !== 1000) {
        done({
          opened: false,
          rejected: true,
          timedOut: false,
          via,
          firstMessageType: null,
          error: `closed during handshake (code=${ev.code})`,
        });
      }
    };
  });
}

async function probeWebSocket(
  wsUrl: string,
  token: string,
  timeoutMs: number,
): Promise<WsProbeResult> {
  // Prefer the Authorization header (desktop webview path) when the runtime
  // supports it; browsers and Node's undici WebSocket cannot set headers, so
  // fall back to the ?auth= query the frontend itself uses.
  if (typeof Bun !== 'undefined') {
    const headerAttempt = await connectWs(wsUrl, token, true, timeoutMs);
    if (headerAttempt.opened) return headerAttempt;
    // An unexpected header failure is still worth reporting, but try the
    // documented query path before declaring failure.
    const queryAttempt = await connectWs(wsUrl, token, false, timeoutMs);
    if (queryAttempt.opened) return queryAttempt;
    return {
      ...queryAttempt,
      error: `header: ${headerAttempt.error ?? 'rejected'}; query: ${queryAttempt.error ?? 'rejected'}`,
    };
  }
  return connectWs(wsUrl, token, false, timeoutMs);
}

// ─── Individual checks ──────────────────────────────────────────────────────

async function checkHealth(cfg: VerifyConfig): Promise<{ result: CheckResult; pid?: number }> {
  const started = performance.now();
  const res = await fetchJson(`${cfg.baseUrl}/api/health`, { timeoutMs: cfg.timeoutMs });
  const detail: Record<string, unknown> = {
    httpStatus: res.httpStatus,
    latencyMs: Math.round(res.latencyMs),
  };
  let status: CheckStatus = 'pass';
  if (res.error || !res.ok) {
    detail.error = res.error ?? `HTTP ${res.httpStatus}`;
    return {
      result: {
        check: 'health',
        status: 'fail',
        durationMs: Math.round(performance.now() - started),
        detail,
      },
    };
  }
  const evaln = evaluateHealth(res.json);
  if (evaln.problems.length) {
    status = 'fail';
    detail.problems = evaln.problems;
  }
  detail.version = evaln.version ?? null;
  detail.pid = evaln.pid ?? null;
  detail.id = evaln.id ?? null;
  detail.bundleHash = evaln.bundleHash ?? null;
  detail.bundleHashEnforced = evaln.bundleHashEnforced ?? null;
  if (evaln.bundleHashEnforced !== true) {
    // A pinned hash is the proof the service is a stamped packaged payload.
    if (status === 'pass') status = 'warn';
    detail.note = 'compat.bundleHashEnforced is not true (dev or unstamped backend?)';
  }
  if (cfg.expectedVersion && evaln.version !== cfg.expectedVersion) {
    status = 'fail';
    detail.expectedVersion = cfg.expectedVersion;
  }
  if (cfg.expectedBundleHash && evaln.bundleHash !== cfg.expectedBundleHash) {
    status = 'fail';
    detail.expectedBundleHash = cfg.expectedBundleHash;
  }
  if (cfg.expectedPid !== undefined && evaln.pid !== cfg.expectedPid) {
    status = 'fail';
    detail.expectedPid = cfg.expectedPid;
  }
  return {
    result: {
      check: 'health',
      status,
      durationMs: Math.round(performance.now() - started),
      detail,
    },
    pid: evaln.pid,
  };
}

async function checkBackendIdentity(
  pid: number | undefined,
  cfg: VerifyConfig,
): Promise<CheckResult> {
  const started = performance.now();
  const detail: Record<string, unknown> = { pid: pid ?? null };
  if (pid === undefined) {
    return {
      check: 'backend_identity',
      status: 'skip',
      durationMs: Math.round(performance.now() - started),
      detail: { ...detail, error: 'no pid reported by /api/health' },
    };
  }
  const ident = await processIdentity(pid);
  detail.executable = ident.exe;
  detail.args = ident.args;
  if (ident.error) detail.lookupError = ident.error;
  const classification = classifyExecutable(ident.exe, ident.args);
  detail.classification = classification;
  let status: CheckStatus = ident.exe || ident.args ? 'pass' : 'warn';
  if (!ident.exe && !ident.args) {
    detail.note = 'pid not visible to this host (remote service or ps/lsof unavailable)';
  }
  if (cfg.expectPackaged && classification !== 'packaged') {
    status = 'fail';
    detail.note = 'expected a packaged payload; classification is not "packaged"';
  }
  return {
    check: 'backend_identity',
    status,
    durationMs: Math.round(performance.now() - started),
    detail,
  };
}

async function checkAuthSession(
  cfg: VerifyConfig,
): Promise<{ result: CheckResult; token: string | null }> {
  const started = performance.now();
  const detail: Record<string, unknown> = {};
  const mint = await fetchJson(`${cfg.baseUrl}/api/auth/session`, {
    timeoutMs: cfg.timeoutMs,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  detail.mintHttpStatus = mint.httpStatus;
  const token =
    mint.json?.data && typeof (mint.json.data as Record<string, unknown>).bearerToken === 'string'
      ? ((mint.json.data as Record<string, unknown>).bearerToken as string)
      : null;
  if (!mint.ok || !token || !/^Bearer\s+\S+:\S+$/.test(token)) {
    detail.error = mint.error ?? `mint failed (HTTP ${mint.httpStatus}) or bad bearerToken shape`;
    return {
      result: {
        check: 'auth_session',
        status: 'fail',
        durationMs: Math.round(performance.now() - started),
        detail,
      },
      token: null,
    };
  }
  const status = await fetchJson(`${cfg.baseUrl}/api/auth/status`, {
    timeoutMs: cfg.timeoutMs,
    headers: { authorization: token },
  });
  const authenticated =
    (status.json?.data as Record<string, unknown> | undefined)?.authenticated === true;
  detail.statusEndpointAuthenticated = authenticated;
  // Guard probe: the discover route must reject a request with no session.
  const unauth = await fetchJson(`${cfg.baseUrl}/api/cli-chat-import/discover`, {
    timeoutMs: cfg.timeoutMs,
  });
  detail.unauthenticatedDiscoverHttpStatus = unauth.httpStatus;
  const guardOk = unauth.httpStatus === 401 || unauth.httpStatus === 403;
  detail.authGuardRejects = guardOk;
  let checkStatus: CheckStatus = 'pass';
  if (!authenticated) {
    checkStatus = 'fail';
    detail.error = 'minted token not accepted by /api/auth/status';
  } else if (!guardOk) {
    checkStatus = 'warn';
    detail.error = 'unauthenticated discover request was not rejected';
  }
  return {
    result: {
      check: 'auth_session',
      status: checkStatus,
      durationMs: Math.round(performance.now() - started),
      detail,
    },
    token,
  };
}

async function checkFrontendStatic(
  cfg: VerifyConfig,
  backendBundleHash?: unknown,
): Promise<CheckResult> {
  const started = performance.now();
  const detail: Record<string, unknown> = {};
  const problems: string[] = [];
  let status: CheckStatus = 'pass';

  const root = await fetchText(`${cfg.baseUrl}/`, { timeoutMs: cfg.timeoutMs });
  detail.rootHttpStatus = root.httpStatus;
  detail.rootLatencyMs = Math.round(root.latencyMs);
  if (!root.ok) {
    problems.push(`GET / failed (${root.error ?? `HTTP ${root.httpStatus}`})`);
  } else {
    const html = root.body;
    const title = html.match(/<title>([^<]*)<\/title>/i)?.[1] ?? null;
    detail.title = title;
    if (!title || !/koryphaios/i.test(title)) problems.push('index.html title is not Koryphaios');
    const immutable = html.match(/_app\/immutable\//g)?.length ?? 0;
    detail.immutableAssetRefs = immutable;
    if (immutable === 0)
      problems.push('no _app/immutable asset references (adapter-static marker)');
  }

  // SPA fallback: an arbitrary route must return index.html, not 404.
  const probe = await fetchText(`${cfg.baseUrl}/kory-verify-spa-probe-${Date.now()}`, {
    timeoutMs: cfg.timeoutMs,
  });
  detail.spaFallbackHttpStatus = probe.httpStatus;
  detail.spaFallback = probe.ok && /<title>/i.test(probe.body);
  if (root.ok && !detail.spaFallback) problems.push('SPA fallback missing (route probe not HTML)');

  const version = await fetchJson(`${cfg.baseUrl}/_app/version.json`, {
    timeoutMs: cfg.timeoutMs,
  });
  const versionStamp =
    version.json && typeof version.json.version === 'string' ? version.json.version : null;
  detail.frontendVersionStamp = versionStamp;
  if (!versionStamp) {
    detail.versionJson = 'absent';
    if (status === 'pass') status = 'warn';
  }
  if (cfg.expectedFrontendVersion && versionStamp !== cfg.expectedFrontendVersion) {
    problems.push(`frontend version ${versionStamp} != expected ${cfg.expectedFrontendVersion}`);
  }

  const bundleManifest = await fetchJson(`${cfg.baseUrl}/kory-bundle.json`, {
    timeoutMs: cfg.timeoutMs,
  });
  const frontendBundleHash =
    bundleManifest.json && typeof bundleManifest.json.bundleHash === 'string'
      ? bundleManifest.json.bundleHash
      : null;
  detail.frontendBundleHash = frontendBundleHash;
  if (!bundleManifest.ok || !frontendBundleHash) {
    problems.push('frontend bundle manifest kory-bundle.json missing or invalid');
  } else if (
    typeof backendBundleHash === 'string' &&
    backendBundleHash !== 'dev' &&
    frontendBundleHash !== backendBundleHash
  ) {
    problems.push(
      `frontend bundle hash ${frontendBundleHash} != backend bundle hash ${backendBundleHash}`,
    );
  }

  const appConfig = await fetchJson(`${cfg.baseUrl}/app.config.json`, {
    timeoutMs: cfg.timeoutMs,
  });
  const identifier =
    appConfig.json &&
    typeof (appConfig.json.app as Record<string, unknown> | undefined)?.identifier === 'string'
      ? ((appConfig.json.app as Record<string, unknown>).identifier as string)
      : null;
  detail.appIdentifier = identifier;
  if (appConfig.ok && identifier !== 'com.sylorlabs.koryphaios') {
    detail.appIdentifierNote = 'unexpected app identifier';
    if (status === 'pass') status = 'warn';
  }

  if (problems.length) {
    status = 'fail';
    detail.problems = problems;
  }
  return {
    check: 'frontend_static',
    status,
    durationMs: Math.round(performance.now() - started),
    detail,
  };
}

async function checkDiscoverHealth(cfg: VerifyConfig, token: string | null): Promise<CheckResult> {
  const started = performance.now();
  const detail: Record<string, unknown> = {};
  if (!token) {
    return {
      check: 'discover_health',
      status: 'skip',
      durationMs: Math.round(performance.now() - started),
      detail: { error: 'no auth session; discovery requires a bearer token' },
    };
  }
  const healthUrl = `${cfg.baseUrl}/api/health`;
  const sample = async (): Promise<HealthSample> => {
    const s = await fetchJson(healthUrl, { timeoutMs: cfg.healthMaxMs });
    return {
      at: Date.now(),
      ok: s.ok,
      httpStatus: s.httpStatus,
      latencyMs: Math.round(s.latencyMs),
      error: s.error,
    };
  };

  // Baseline so the report can show discovery was the stressor, not a slow box.
  const baseline: HealthSample[] = [];
  for (let i = 0; i < cfg.baselineSamples; i++) {
    baseline.push(await sample());
    if (i < cfg.baselineSamples - 1) await sleep(cfg.sampleIntervalMs);
  }
  detail.baseline = summarizeSamples(baseline, cfg.healthMaxMs);

  // Kick discovery off without awaiting; sample health for its whole flight.
  const discoverUrl = `${cfg.baseUrl}/api/cli-chat-import/discover?force=1`;
  let inflight = true;
  const discoverPromise = fetchJson(discoverUrl, {
    timeoutMs: cfg.discoverTimeoutMs,
    headers: { authorization: token },
  }).finally(() => {
    inflight = false;
  });
  const inflightSamples: HealthSample[] = [];
  const capMs = cfg.discoverTimeoutMs + 10_000;
  const discoverStart = Date.now();
  while (inflight && Date.now() - discoverStart < capMs) {
    const t0 = performance.now();
    const s = await sample();
    inflightSamples.push(s);
    await sleep(Math.max(0, cfg.sampleIntervalMs - (performance.now() - t0)));
  }
  const discover = await discoverPromise;
  detail.discover = {
    httpStatus: discover.httpStatus,
    durationMs: Math.round(discover.latencyMs),
    error: discover.error,
    okField: discover.json?.ok === true,
  };
  const providers = (discover.json?.data as Record<string, unknown> | undefined)?.providers as
    Array<Record<string, unknown>> | undefined;
  if (Array.isArray(providers)) {
    detail.providers = providers.length;
    detail.chats = providers.reduce(
      (a, p) => a + (typeof p.chatCount === 'number' ? p.chatCount : 0),
      0,
    );
    detail.storageFound = providers.filter((p) => p.storageFound === true).length;
  }
  const summary = summarizeSamples(inflightSamples, cfg.healthMaxMs);
  detail.inflight = summary;

  let status: CheckStatus = 'pass';
  const problems: string[] = [];
  if (summary.failures > 0) {
    problems.push(`${summary.failures} health sample(s) unavailable during discovery`);
  }
  if (summary.overThreshold > 0) {
    problems.push(
      `${summary.overThreshold} health sample(s) exceeded ${cfg.healthMaxMs}ms (max ${summary.maxLatencyMs}ms)`,
    );
  }
  if (problems.length) {
    status = 'fail';
    detail.problems = problems;
  } else if (inflightSamples.length < cfg.minInflightSamples) {
    status = 'warn';
    detail.note = `discovery window too short for ${cfg.minInflightSamples} samples (${inflightSamples.length} captured)`;
  } else if (discover.error || !discover.ok || discover.json?.ok !== true) {
    // Discovery itself failed but never starved health — a packaged-worker
    // finding (e.g. scanner entrypoint missing), reported distinctly.
    status = 'warn';
    detail.note = 'discovery did not return ok; health stayed responsive';
  }
  return {
    check: 'discover_health',
    status,
    durationMs: Math.round(performance.now() - started),
    detail,
  };
}

async function checkWebsocket(cfg: VerifyConfig, token: string | null): Promise<CheckResult> {
  const started = performance.now();
  const detail: Record<string, unknown> = { wsUrl: cfg.wsUrl };
  if (!token) {
    return {
      check: 'websocket',
      status: 'skip',
      durationMs: Math.round(performance.now() - started),
      detail: { ...detail, error: 'no auth session' },
    };
  }
  // Negative probe first: an unauthenticated upgrade must be refused.
  const unauth = await connectWs(cfg.wsUrl, null, false, Math.min(cfg.timeoutMs, 8_000));
  detail.unauthenticatedRejected = !unauth.opened;
  const authed = await probeWebSocket(cfg.wsUrl, token, cfg.timeoutMs);
  detail.via = authed.via;
  detail.opened = authed.opened;
  detail.firstMessage = authed.firstMessageType;
  if (authed.error) detail.error = authed.error;
  let status: CheckStatus = authed.opened ? 'pass' : 'fail';
  if (status === 'pass' && unauth.opened) {
    status = 'warn';
    detail.note = 'unauthenticated websocket upgrade was accepted';
  }
  if (status === 'fail' && !detail.error) {
    detail.error = 'authenticated websocket upgrade failed';
  }
  return {
    check: 'websocket',
    status,
    durationMs: Math.round(performance.now() - started),
    detail,
  };
}

// ─── Runner ────────────────────────────────────────────────────────────────

export async function runVerification(
  cfg: VerifyConfig,
  onResult?: (r: CheckResult) => void,
): Promise<VerifyReport> {
  const started = performance.now();
  const checks: CheckResult[] = [];
  const emit = (r: CheckResult) => {
    checks.push(r);
    onResult?.(r);
  };

  const health = await checkHealth(cfg);
  emit(health.result);
  emit(await checkBackendIdentity(health.pid, cfg));
  const auth = await checkAuthSession(cfg);
  emit(auth.result);
  emit(await checkFrontendStatic(cfg, health.result.detail.bundleHash));
  emit(
    cfg.skipDiscover
      ? { check: 'discover_health', status: 'skip', durationMs: 0, detail: { reason: 'skipped' } }
      : await checkDiscoverHealth(cfg, auth.token),
  );
  emit(await checkWebsocket(cfg, auth.token));

  // Revoke the minted session so repeated runs do not accumulate sessions.
  if (auth.token) {
    await fetchJson(`${cfg.baseUrl}/api/auth/session`, {
      timeoutMs: cfg.timeoutMs,
      method: 'DELETE',
      headers: { authorization: auth.token },
    });
  }

  const failed = checks.filter((c) => c.status === 'fail' || (cfg.strict && c.status === 'warn'));
  return {
    status: failed.length ? 'fail' : 'pass',
    durationMs: Math.round(performance.now() - started),
    checks,
  };
}

// ─── Output + main ──────────────────────────────────────────────────────────

function printResult(r: CheckResult, pretty: boolean): void {
  if (pretty) {
    const label = r.status.toUpperCase().padEnd(4);
    const kv = Object.entries(r.detail)
      .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
      .join(' ');
    console.log(`${label} ${r.check} (${r.durationMs}ms)${kv ? ' ' + kv : ''}`);
    return;
  }
  console.log(JSON.stringify(r));
}

async function main(): Promise<number> {
  const cfg = configFromEnv();
  const report = await runVerification(cfg, (r) => printResult(r, cfg.pretty));
  const summary: CheckResult = {
    check: 'summary',
    status: report.status,
    durationMs: report.durationMs,
    detail: {
      baseUrl: cfg.baseUrl,
      passed: report.checks.filter((c) => c.status === 'pass').length,
      warned: report.checks.filter((c) => c.status === 'warn').length,
      failed: report.checks.filter((c) => c.status === 'fail').length,
      skipped: report.checks.filter((c) => c.status === 'skip').length,
    },
  };
  printResult(summary, cfg.pretty);
  return report.status === 'pass' ? 0 : 1;
}

if (import.meta.main) {
  const cfg = configFromEnv();
  // Hard ceiling: a wedged service must not hang CI forever.
  const watchdog = setTimeout(() => {
    printResult(
      {
        check: 'summary',
        status: 'fail',
        durationMs: cfg.discoverTimeoutMs + 120_000,
        detail: { error: 'verification exceeded overall time budget' },
      },
      cfg.pretty,
    );
    process.exit(2);
  }, cfg.discoverTimeoutMs + 120_000);
  watchdog.unref?.();
  main()
    .then((code) => {
      clearTimeout(watchdog);
      process.exit(code);
    })
    .catch((err: unknown) => {
      clearTimeout(watchdog);
      printResult(
        {
          check: 'summary',
          status: 'fail',
          durationMs: 0,
          detail: { error: err instanceof Error ? err.message : String(err) },
        },
        cfg.pretty,
      );
      process.exit(1);
    });
}
