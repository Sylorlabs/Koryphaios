// Koryphaios Backend Server — Bun HTTP + WebSocket server.
// Main entry point via ElysiaJS.

// Must stay the first import so the launch marker exists while the rest of the
// import graph evaluates.
import './runtime/startup-launch-marker';
// The fault net is installed before any other module can evaluate timers,
// promises, or subscribers: lane-scoped faults are absorbed with diagnostics,
// systemic failure exits fast for the OS supervisor to restart a clean backend.
import { installFaultNet } from './runtime/fault-net';
installFaultNet();
import 'reflect-metadata';
import { Elysia, t } from 'elysia';
import { cors } from '@elysiajs/cors';
import { nanoid } from 'nanoid';
import { readFileSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Server } from 'bun';

import { bootstrap } from './bootstrap';
import {
  killOwnerDisplayProcesses,
  killOwnerDisplayProcessesAsync,
} from './security/owner-display-guard';
import { setContext } from './context';
import { serverLog } from './logger';
import { VERSION, ID, RATE_LIMIT, SECURITY } from './constants';
import { RateLimiter } from './security/rate-limit';
import { addCorsOrigins } from './security';
import { PROJECT_ROOT } from './runtime/paths';
import { resumeInterruptedRunsEnabled } from './runs/resume-setting';
import { clearStartupStatus, markStartupReady, reportStartupPhase } from './runtime/startup-status';
import { createWebSocketHandlers } from './server/websocket-handler';
import { beginActivity, requestLabel } from './runtime/activity';
import { stopCatalogRefresh } from './providers/catalog-refresh';
import { disposeMonitors } from './kory/services/monitor-service';
import type { WSClientData } from './ws/ws-manager';
import { validateLocalBearerToken } from './auth/local-route-auth';
import { serveMcp } from './mcp/koryphaios-mcp-endpoint';
import { getDb } from './db';
import { shutdownAllBrokers } from './pubsub';
import { getRequestProjectRoot } from './runtime/request-project';
import { startRemoteInstanceHost, stopRemoteInstanceHost } from './remote-instance';
import { deviceService } from './devices/service';
import { setDeviceWorkbenchHandler } from './devices/workbench';
import { isContainedBy, isUnix } from './runtime/platform';
import { recordRequestPeer } from './auth/request-peer';
import { recordRequestTimeoutControl } from './runtime/request-idle-timeout';
import { isAllowedBootstrapOrigin, isAllowedRequestHost, type HostPolicy } from './auth/host-guard';
import { deviceRoutes } from './routes/v1/devices';
import { systemRoutes } from './routes/v1/system';
import {
  evaluateFrontendBundleCompatibility,
  incompatibleFrontendHtml,
} from './runtime/frontend-bundle';

// Routes
import { sessionRoutes } from './routes/v1/sessions';
import { scheduleRoutes } from './routes/v1/schedules';
import { messageRoutes } from './routes/v1/messages';
import { providerRoutes } from './routes/v1/providers';
import { agentRoutes } from './routes/v1/agents';
import { collaborationRoutes } from './routes/collaboration';
import { authRoutes } from './routes/v1/auth';
import { agentSettingsRoutes } from './routes/v1/agent-settings';
import { createComputerUseRoutes } from './routes/v1/computer-use';
import { computerBrowserRoutes } from './routes/v1/computer-browser';
import { gitRoutes } from './routes/v1/git';
import { sessionReviewRoutes } from './routes/v1/session-review';
import { memoryRoutes } from './routes/v1/memory';
import { spendRoutes } from './routes/v1/spend';
import { spendCapsRoutes } from './routes/v1/spend-caps';
import { billingRoutes } from './routes/v1/billing';
import { processRoutes } from './routes/v1/processes';
import { terminalRoutes } from './routes/v1/terminals';
import { notesRoutes } from './routes/v1/notes';
import { workspaceRoutes } from './routes/v1/workspace';
import { goalRoutes } from './routes/v1/goals';
import { checklistRoutes } from './routes/v1/checklists';
import { nativeCommandRoutes } from './routes/v1/native-commands';
import { mcpBridgeRoutes } from './routes/v1/mcp-bridge';
import { mcpServerRoutes } from './routes/v1/mcp-servers';
import { mcpRegistryRoutes } from './routes/v1/mcp-registry';
import { voiceRoutes } from './routes/v1/voice';
import { imageRoutes } from './routes/v1/images';
import { videoRoutes } from './routes/v1/video';
import { usageRoutes } from './routes/v1/usage';
import { feedRoutes } from './routes/v1/feed';
import { agentMessageRoutes } from './routes/v1/agent-messages';
import { appearanceRoutes } from './routes/v1/appearance';
import { desktopUiRoutes } from './routes/v1/desktop-ui';
import { computeNodeRoutes } from './compute-nodes/routes';
import { runRoutes } from './routes/v1/runs';
import { updateRoutes } from './routes/v1/updates';
import { cliChatImportRoutes } from './routes/v1/cli-chat-import';
import { errorHandlingMiddleware, errorHandler } from './middleware/error-handling';
import { laneInterval, laneRun } from './runtime/lanes';
import { startSelfWatchdog } from './runtime/self-watchdog';
import { startLoopLagMonitor } from './runtime/loop-lag';
import { startHostClock } from './runtime/host-clock';
import { bindWithPortFallback } from './runtime/port-binding';

// Define base Elysia App for export
const baseApp = new Elysia()
  .use(systemRoutes)
  .onError(errorHandler)
  .use(sessionRoutes)
  .use(scheduleRoutes)
  .use(feedRoutes)
  .use(messageRoutes)
  .use(providerRoutes)
  .use(agentRoutes)
  .use(collaborationRoutes)
  .use(deviceRoutes)
  .use(authRoutes)
  .use(agentSettingsRoutes)
  .use(createComputerUseRoutes())
  .use(computerBrowserRoutes)
  .use(gitRoutes)
  .use(sessionReviewRoutes)
  .use(memoryRoutes)
  .use(spendRoutes)
  .use(spendCapsRoutes)
  .use(billingRoutes)
  .use(processRoutes)
  .use(terminalRoutes)
  .use(notesRoutes)
  .use(workspaceRoutes)
  .use(goalRoutes)
  .use(checklistRoutes)
  .use(nativeCommandRoutes)
  .use(mcpBridgeRoutes)
  .use(mcpServerRoutes)
  .use(mcpRegistryRoutes)
  .use(voiceRoutes)
  .use(imageRoutes)
  .use(videoRoutes)
  .use(usageRoutes)
  .use(agentMessageRoutes)
  .use(appearanceRoutes)
  .use(desktopUiRoutes)
  .use(runRoutes)
  .use(updateRoutes)
  .use(computeNodeRoutes)
  .use(cliChatImportRoutes);

export type App = typeof baseApp;

// ─── Rate-limit helper functions ───────────────────────────────────────

/** True when the IP is a loopback address (127.0.0.0/8 or ::1). */
function isLoopbackIp(ip: string): boolean {
  if (ip === '::1') return true;
  if (ip.startsWith('127.')) return true;
  // IPv4-mapped IPv6 loopback.
  if (ip === '::ffff:127.0.0.1') return true;
  return false;
}

/**
 * Check whether a peer IP is in the trusted-proxy list. Supports exact IP
 * matches and CIDR notation (e.g. "10.0.0.0/24"). When the list is empty,
 * no IP is trusted — X-Forwarded-For is never honored.
 */
function isIpInTrustedProxies(ip: string, proxies: string[]): boolean {
  if (proxies.length === 0) return false;
  for (const entry of proxies) {
    if (entry === ip) return true;
    if (entry.includes('/')) {
      if (isIpInCidr(ip, entry)) return true;
    }
  }
  return false;
}

/** Minimal CIDR check for IPv4. Returns false for IPv6 (not needed for the
 *  common proxy case; operators can list exact IPv6 proxies). */
function isIpInCidr(ip: string, cidr: string): boolean {
  const [base, prefixStr] = cidr.split('/');
  if (!base || !prefixStr) return false;
  const prefix = Number(prefixStr);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const ipParts = ip.split('.').map(Number);
  const baseParts = base.split('.').map(Number);
  if (ipParts.length !== 4 || baseParts.length !== 4) return false;
  if (ipParts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return false;
  if (baseParts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return false;
  const ipNum = ((ipParts[0] << 24) | (ipParts[1] << 16) | (ipParts[2] << 8) | ipParts[3]) >>> 0;
  const baseNum =
    ((baseParts[0] << 24) | (baseParts[1] << 16) | (baseParts[2] << 8) | baseParts[3]) >>> 0;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  // The network portions (ip & mask and base & mask) must match.
  return (ipNum & mask) === (baseNum & mask);
}

/** Paths whose data is only safe to hand to a client that named this server. */
function isGuardedPath(pathname: string): boolean {
  return pathname === '/ws' || pathname === '/mcp' || pathname.startsWith('/api');
}

/** JSON refusal emitted at the transport boundary, before any route runs. */
function refuseRequest(status: number, error: string): Response {
  return new Response(JSON.stringify({ ok: false, error }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function main() {
  serverLog.info('═══════════════════════════════════════');
  serverLog.info(`       KORYPHAIOS v${VERSION}`);
  serverLog.info('  AI Agent Orchestration Dashboard');
  serverLog.info('═══════════════════════════════════════');

  // A window that announces Koryphaios operations work belongs on the isolated evaluation machine.
  // Anything of that shape already running on this Mac is stopped, and the reason is recorded so the
  // stop is never mistaken for a crash. The guard reads a POSIX `ps` listing, so the whole duty only
  // exists where that process table exists; on Windows there is nothing to sweep.
  if (isUnix()) {
    const stoppedOwnerDisplay = killOwnerDisplayProcesses();
    if (stoppedOwnerDisplay.length) {
      serverLog.warn(
        { stopped: stoppedOwnerDisplay },
        'Stopped Kory operations processes on the owner desktop',
      );
    }
    // A window can also appear after startup, from a helper or an older build, so the rule is
    // enforced for as long as this server runs rather than only once at boot. The repeating pass
    // runs in a lane on the asynchronous variant: a synchronous `ps` spawn every few seconds
    // would stall the event loop for the life of the process, and the lane contains and reports
    // any sweep failure instead of letting it reach the process.
    laneInterval('owner-display-sweep', 5_000, async () => {
      const stopped = await killOwnerDisplayProcessesAsync();
      if (stopped.length) {
        serverLog.warn({ stopped }, 'Stopped Kory operations processes on the owner desktop');
      }
    });
  }

  // Bootstrap dependencies
  const ctx = await bootstrap();
  setContext(ctx);
  const { config, kory, providers, sessions, messages, wsManager, runs } = ctx;

  // The VPS mode is explicit and fail-closed: a headless instance must never
  // appear healthy while its relay host was not actually established.
  await startRemoteInstanceHost();
  void deviceService
    .initialize()
    .catch((error) => serverLog.error({ error }, 'Device linking initialization failed'));

  // Default to 127.0.0.1 for local-only security. A network-exposed server
  // keeps the normal per-client rate limit below; a desktop loopback server
  // must not throttle its own UI, health sentinel, or auxiliary windows as
  // though they were unrelated public clients.
  const requestedPort = Number(process.env.KORYPHAIOS_PORT);
  const serverConfig = {
    // The desktop launcher owns the dev port contract. Respect its explicit
    // override so it can keep frontend, backend, and Tauri on the same
    // isolated stack when the default port is occupied.
    port:
      Number.isInteger(requestedPort) && requestedPort > 0 && requestedPort <= 65_535
        ? requestedPort
        : (config.server?.port ?? 3001),
    host: process.env.KORYPHAIOS_HOST || config.server?.host || '127.0.0.1',
  };
  const isLoopbackServer = ['127.0.0.1', '::1', 'localhost'].includes(serverConfig.host);

  // Names this server answers to. The API authenticates the peer, and a page
  // bounced onto 127.0.0.1 by DNS rebinding has the same peer as the desktop
  // app — the Host header is the signal that separates them.
  const hostPolicy: HostPolicy = {
    bindHost: serverConfig.host,
    allowedHosts: (process.env.KORYPHAIOS_ALLOWED_HOSTS ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  };

  const rateLimiter = new RateLimiter(RATE_LIMIT.MAX_REQUESTS, RATE_LIMIT.WINDOW_MS);

  // CORS origin policy. When the user has not configured any origins, fall
  // back to the loopback dev origins in SECURITY.ALLOWED_ORIGINS instead of
  // reflecting any origin (the old `origin: undefined` behavior). This keeps
  // the desktop app working while closing the cross-origin hole that opens
  // the moment someone binds the backend to 0.0.0.0.
  const corsOrigins = config.corsOrigins?.length
    ? config.corsOrigins
    : [...SECURITY.ALLOWED_ORIGINS];
  // Keep the low-level CORS helper used by OPTIONS/error paths in sync with
  // Elysia's configured allowlist. Packaged Tauri origins are included in
  // SECURITY.ALLOWED_ORIGINS; configured origins are merged here as well.
  addCorsOrigins(corsOrigins);

  // Trusted proxy CIDRs for X-Forwarded-For. When the backend is behind a
  // reverse proxy, the operator sets KORYPHAIOS_TRUSTED_PROXIES to the
  // proxy's CIDR(s). Only then is X-Forwarded-For honored for rate-limit
  // identity; otherwise the socket peer IP is used, preventing clients from
  // rotating the header to bypass rate limits.
  const trustedProxies = (process.env.KORYPHAIOS_TRUSTED_PROXIES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  // Setup actual running app with middleware
  const runningApp = new Elysia()
    .use(cors({ origin: corsOrigins }))
    .onRequest(({ request, set, server }) => {
      const url = new URL(request.url);

      // Never rate-limit the liveness endpoint. /api/health is used by the
      // Tauri supervisor (every 3s), the frontend sentinel (every 5s), and
      // the dev-mode launcher watchdog. Rate-limiting it would make those
      // monitoring loops unreliable — the whole point of the health endpoint
      // is to ALWAYS be reachable when the process is alive.
      if (url.pathname === '/api/health') return;

      // Determine the client IP. X-Forwarded-For is only honored when the
      // request came from a trusted proxy; otherwise the socket peer IP is
      // used. This prevents clients from rotating the header to get a fresh
      // rate-limit bucket.
      const peerInfo = server?.requestIP(request);
      const peerIp = peerInfo?.address ?? null;
      const forwardedFor = request.headers.get('x-forwarded-for');
      let clientIp: string;
      if (forwardedFor && peerIp && isIpInTrustedProxies(peerIp, trustedProxies)) {
        clientIp = forwardedFor.split(',')[0].trim();
      } else if (forwardedFor && isLoopbackServer && !peerIp) {
        // Legacy compat: loopback server with no peer info available through
        // the Fetch Request API. Keep the old behavior so the desktop UI's
        // own requests don't all bucket into 'local' and starve each other.
        clientIp = forwardedFor.split(',')[0].trim();
      } else {
        clientIp = peerIp ?? 'local';
      }

      // Loopback desktop backend: don't throttle the UI's own requests.
      if (isLoopbackServer && (clientIp === 'local' || isLoopbackIp(clientIp))) return;

      const rateCheck = rateLimiter.check(clientIp);
      if (!rateCheck.allowed) {
        set.status = 429;
        return { ok: false, error: 'Rate limit exceeded' };
      }
    })
    .use(baseApp)
    .all('/api/*', ({ set }) => {
      set.status = 404;
      return { ok: false, error: 'Not Found' };
    });
  setDeviceWorkbenchHandler((request) => runningApp.handle(request));

  // ─── Start Server ───────────────────────────────────────────────────

  // Capture the fetch handler so the server closure can use it.
  const fetchHandler = async (req: Request, srv: Server<WSClientData>): Promise<Response> => {
    const url = new URL(req.url);

    // 0. DNS-rebinding guard. The local API trusts the peer address, and a
    // rebound page arrives from 127.0.0.1 exactly like the desktop app does,
    // so the Host header is the discriminator: a real client asks for
    // localhost, an IP literal, or a configured name, while the rebinding
    // page keeps asking for the attacker's name. Refusing here happens
    // before routing, so no handler and no auth check ever runs.
    if (isGuardedPath(url.pathname) && !isAllowedRequestHost(req.headers.get('host'), hostPolicy)) {
      return refuseRequest(403, 'Host not allowed');
    }

    // 0b. The bootstrap route mints a `*` bearer, so it also refuses a
    // cross-origin browser. Non-browser clients (CLI, desktop shell) send no
    // Origin and are covered by the peer and Host checks.
    if (
      req.method === 'POST' &&
      url.pathname === '/api/auth/session' &&
      !isAllowedBootstrapOrigin(req.headers.get('origin'), req.url, corsOrigins)
    ) {
      return refuseRequest(403, 'Cross-origin session bootstrap rejected');
    }

    // 1. WebSocket upgrade
    if (url.pathname === '/ws') {
      // Auth token: prefer the Authorization header (not logged by
      // proxies). Fall back to the subprotocol header (legacy, but
      // browsers can't set WS headers — the Tauri webview can, so the
      // desktop app uses the header). The ?auth= query fallback is
      // deprecated because query strings appear in access logs.
      const authHeader = req.headers.get('authorization');
      const protocols =
        req.headers
          .get('sec-websocket-protocol')
          ?.split(',')
          .map((s) => s.trim()) || [];
      const authToken =
        authHeader ?? (protocols.length > 1 ? protocols[1] : null) ?? url.searchParams.get('auth');

      const authSession = validateLocalBearerToken(authToken);
      if (!authSession) {
        return new Response(
          JSON.stringify({ ok: false, error: 'Unauthorized WebSocket request' }),
          {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      }
      const upgraded = srv.upgrade(req, {
        data: { id: nanoid(ID.WS_CLIENT_ID_LENGTH), userId: authSession.id },
      });
      if (upgraded) return new Response(null, { status: 101 });
      return new Response(JSON.stringify({ ok: false, error: 'WebSocket upgrade failed' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // 1b. MCP endpoint — Koryphaios's own tools (notes/memory) for any
    // MCP-capable CLI harness (grok, claude-code, codex…).
    if (url.pathname === '/mcp') {
      try {
        return serveMcp(req, getRequestProjectRoot(req), (t) => !!validateLocalBearerToken(t));
      } catch (error) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: error instanceof Error ? error.message : 'Invalid project',
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
    }

    // 2. API Routes
    if (url.pathname.startsWith('/api')) {
      recordRequestPeer(req, srv.requestIP(req)?.address ?? null);
      recordRequestTimeoutControl(req, srv);
      const endActivity = beginActivity(requestLabel(req.method, url.pathname));
      return Promise.resolve(runningApp.handle(req)).finally(endActivity);
    }

    // 3. Static Frontend Files — packaged app ships the build as a Tauri
    // resource and points KORYPHAIOS_FRONTEND_DIST at it; dev serves the
    // repo's build output. Same server either way: one app, one origin.
    const frontendBuildDir = resolve(
      process.env.KORYPHAIOS_FRONTEND_DIST?.trim() ||
        join(PROJECT_ROOT, 'frontend', 'build', 'client'),
    );
    const frontendCompatibility = evaluateFrontendBundleCompatibility(frontendBuildDir);
    if (!frontendCompatibility.compatible) {
      return new Response(incompatibleFrontendHtml(), {
        status: 503,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Koryphaios-Frontend-Incompatible': frontendCompatibility.reason,
        },
      });
    }
    let filePath = resolve(join(frontendBuildDir, url.pathname));

    if (url.pathname === '/' || url.pathname.endsWith('/')) {
      filePath = join(frontendBuildDir, 'index.html');
    }

    // Containment check via realpath, not resolve. resolve() doesn't
    // resolve symlinks, so a symlink inside the build dir pointing
    // outside would walk past this check. realpathSync resolves the
    // full symlink chain before we compare against the build dir.
    let resolvedFilePath: string;
    try {
      resolvedFilePath = realpathSync(filePath);
    } catch (err: unknown) {
      // ENOENT is expected for SPA routes that should fall back to
      // index.html. Other errors (EACCES, ELOOP, EIO) are suspicious —
      // fail closed instead of using the unresolved path, which could
      // bypass the containment check.
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        resolvedFilePath = filePath;
      } else {
        return new Response('Forbidden', { status: 403 });
      }
    }
    let resolvedBuildDir: string;
    try {
      resolvedBuildDir = realpathSync(frontendBuildDir);
    } catch {
      resolvedBuildDir = frontendBuildDir;
    }
    if (!isContainedBy(resolvedBuildDir, resolvedFilePath)) {
      return new Response('Forbidden', { status: 403 });
    }

    let file = Bun.file(resolvedFilePath);
    if (await file.exists()) {
      return new Response(file);
    }

    // 4. SPA Fallback (Routing handled by frontend)
    const indexHtml = Bun.file(join(resolvedBuildDir, 'index.html'));
    if (await indexHtml.exists()) {
      return new Response(indexHtml);
    }

    // 5. Final Fallback
    return new Response('Not Found', { status: 404 });
  };

  const REQUEST_IDLE_TIMEOUT_S = 60;

  const startServer = (port: number): Server<WSClientData> =>
    Bun.serve<WSClientData>({
      port,
      hostname: serverConfig.host,
      idleTimeout: REQUEST_IDLE_TIMEOUT_S,
      websocket: createWebSocketHandlers({ wsManager, sessions, kory, providers, runs, messages }),
      async fetch(req, srv) {
        return fetchHandler(req, srv);
      },
    });

  // Bind directly (no probe first, so nothing can take the port in between)
  // and walk forward over a short range when it is already in use.
  const activePortPath = join(PROJECT_ROOT, '.koryphaios', '.active-port.json');
  const { server, port: actualPort } = await bindWithPortFallback(serverConfig.port, startServer, {
    activePortPath,
  });
  if (actualPort !== serverConfig.port) {
    serverLog.warn(
      { requestedPort: serverConfig.port, actualPort },
      'Requested port in use, using the next free port',
    );
  }

  // Keep the env in sync with the bound port: CLI bridges and hooks build
  // their backend URL from KORYPHAIOS_PORT, so a fallback bind must publish
  // the port it actually took.
  process.env.KORYPHAIOS_PORT = String(actualPort);

  const clientHost = serverConfig.host === '0.0.0.0' ? '127.0.0.1' : serverConfig.host;

  try {
    writeFileSync(
      activePortPath,
      JSON.stringify(
        {
          port: actualPort,
          host: clientHost,
          url: `http://${clientHost}:${actualPort}`,
          wsUrl: `ws://${clientHost}:${actualPort}/ws`,
          timestamp: Date.now(),
          pid: process.pid,
        },
        null,
        2,
      ),
    );
  } catch (err) {
    serverLog.warn({ err }, 'Failed to write active port file');
  }

  // The port is bound: health checks take over from the startup marker.
  markStartupReady();

  // Event-loop lag evidence. Started with the watchdog: both measure the same
  // resource, and starting at ready-time keeps migration/startup cost out of
  // the steady-state windows (the watchdog has its own grace window for that).
  startLoopLagMonitor();
  // Host stall evidence. The 1 s heartbeat is the only measurement that says
  // "this process did not run", and it is what turn deadlines subtract so a
  // frozen Mac cannot spend a turn's budget. Started with the lane monitor.
  startHostClock();

  // The wedged-backend escape hatch: an external watchdog child now owns
  // kill-on-sustained-unresponsiveness. It is deliberately started only after
  // the bind — startup silence is the shell's readiness-wait lane, and the
  // watchdog's own grace window covers migrations.
  startSelfWatchdog(serverConfig.host === '0.0.0.0' ? '127.0.0.1' : serverConfig.host, actualPort);

  serverLog.info(
    { host: serverConfig.host, port: actualPort, startupMs: Math.round(process.uptime() * 1000) },
    'Server running',
  );

  // File-backed notes compaction (migration 0059): background, resumable, and
  // a no-op on databases that predate the schema. Started only after the port
  // is bound so its batches can never block /api/health. Routed through the
  // lane runtime so a compaction failure is contained to its lane rather than
  // surfacing as a process-level unhandled rejection.
  laneRun('notes-compaction', async () => {
    const { startNotesCompaction } = await import('./notes/notes-compaction');
    startNotesCompaction();
  });

  function clearActivePortFile() {
    try {
      const active = JSON.parse(readFileSync(activePortPath, 'utf-8')) as { pid?: number };
      // Never remove a marker written by a replacement backend.
      if (active.pid === process.pid) rmSync(activePortPath, { force: true });
    } catch (err: unknown) {
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed to clear active port file on shutdown',
      );
    }
    clearStartupStatus();
  }

  // ─── Graceful Shutdown ──────────────────────────────────────────────
  // A shutdown that never completes is worse than a fast kill: the process
  // holds the port but serves nothing. kory.shutdown() waits on provider and
  // agent stacks whose consume loops can park on a child process that never
  // exits, so the whole sequence races a hard deadline. 20s is generous —
  // normal shutdown finishes in low seconds — and stays well under the
  // external watchdog's ~60s+10s kill window, which remains the last resort
  // for a wedged process rather than the only bound on a slow one.
  const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 20_000;
  let shutdownPromise: Promise<void> | null = null;
  async function gracefulShutdown(signal: string) {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      serverLog.info({ signal }, 'Graceful shutdown');
      // The step being awaited when the deadline fires is recorded so the
      // fatal log names the work that parked instead of a bare timeout.
      let step = 'initiate';
      const deadline = setTimeout(() => {
        serverLog.fatal(
          { signal, step, timeoutMs: GRACEFUL_SHUTDOWN_TIMEOUT_MS },
          'Graceful shutdown exceeded its deadline — forcing exit',
        );
        // Abnormal exit: a bounded shutdown must never hang, and supervisors
        // must treat a forced exit differently from a clean one.
        process.exit(1);
      }, GRACEFUL_SHUTDOWN_TIMEOUT_MS);
      try {
        step = 'stop http server';
        server.stop(true);
        step = 'clear active port file';
        clearActivePortFile();
        // Stop the adaptive catalog poller so a shutdown never leaves a timer or
        // a half-finished provider refresh behind.
        step = 'stop catalog refresh';
        stopCatalogRefresh();
        // Stop monitor timers before sessions are frozen; definitions persist for
        // the next startup to re-arm.
        step = 'dispose monitors';
        disposeMonitors();
        // Freeze local lifecycle writers first. Durable user/process waits survive
        // restart; only provider/compaction work that cannot survive is failed.
        step = 'kory shutdown';
        await kory.shutdown();
        step = 'recover interrupted runs';
        await runs.recoverInterruptedRuns({
          resumeInterruptedRuns: resumeInterruptedRunsEnabled(PROJECT_ROOT),
        });
        step = 'drain outbox';
        await runs.drainOutbox();
        runs.stopOutboxPump();
        step = 'stop remote instance host';
        await stopRemoteInstanceHost();
        deviceService.stop();
        shutdownAllBrokers();
        // Dispose the local auth manager so its session-cleanup interval is
        // cleared and the master key buffer is zeroed before exit.
        step = 'dispose local auth';
        try {
          const { localAuth } = await import('./auth/local-auth');
          localAuth.dispose();
        } catch {
          /* ignore — auth module may not be loaded */
        }
        step = 'close database';
        try {
          getDb().close();
        } catch (e) {
          /* ignore */
        }
      } catch (error) {
        // A step that throws can no longer reach exit(0) below; failing fast
        // here keeps the shutdown bounded instead of leaving the process
        // alive on a rejected shutdownPromise.
        serverLog.fatal(
          { signal, step, err: error instanceof Error ? error.message : String(error) },
          'Graceful shutdown step failed — forcing exit',
        );
        process.exit(1);
      } finally {
        clearTimeout(deadline);
      }
      process.exit(0);
    })();
    return shutdownPromise;
  }

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

main().catch((err) => {
  serverLog.fatal(err, 'Server startup failed');
  // The desktop reads this marker to surface the real failure instead of a
  // generic readiness timeout.
  reportStartupPhase('failed', err instanceof Error ? err.message : String(err));
  // Bootstrap may have started timers before Bun attempts its socket bind. A
  // failed bind must still terminate the process so the desktop launcher can
  // tear down the frontend instead of waiting for a backend that can never
  // become healthy.
  process.exit(1);
});
