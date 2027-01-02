import { Elysia } from 'elysia';
import { basename } from 'node:path';
import { VERSION, COMPAT } from '../../constants';
import { PROJECT_ROOT } from '../../runtime/paths';
import { resolveBundleHash, isBundleHashEnforced } from '../../config/compat';
import { getLaneSummary, getLaneReport } from '../../runtime/lanes';
import { getLoopLagReport } from '../../runtime/loop-lag';
import { getHostClockReport } from '../../runtime/host-clock';
import { getFaultNetStats } from '../../runtime/fault-net';

const SERVER_STARTED_AT = Date.now();
const BACKEND_SERVICE_ID = 'koryphaios';

/**
 * Unauthenticated system routes: liveness, project identity and the client
 * error sink. Mounted first in the server so they precede the error handler,
 * exactly as they did when they were inline in `server.ts`.
 */
export const systemRoutes = new Elysia()
  .get('/api/health', () => ({
    ok: true,
    data: {
      id: BACKEND_SERVICE_ID,
      version: VERSION,
      uptime: process.uptime(),
      // Lets the desktop supervisor reject a stale process already bound to
      // the configured port instead of mistaking it for the embedded service.
      pid: process.pid,
      // Frontend/backend compatibility contract. The frontend reads this and
      // halts normal operation when its own version/bundle-hash falls outside
      // the range the backend reports. Prevents a stale frontend from running
      // silently against a fresh backend (or vice versa).
      compat: {
        minFrontend: COMPAT.minFrontend,
        currentFrontend: COMPAT.currentFrontend,
        bundleHash: resolveBundleHash(),
        bundleHashEnforced: isBundleHashEnforced(),
        serverStartedAt: SERVER_STARTED_AT,
      },
      // Lane-runtime diagnostics. Purely additive: the compatibility gate
      // reads only the compat block, so degraded lanes never change the
      // health verdict — they are evidence for operators, not liveness input.
      // A lane failure must never make the backend report itself dead; the
      // point of lanes is that the rest of the process is fine.
      lanes: {
        summary: getLaneSummary(),
        degraded: getLaneReport().filter(
          (lane) => lane.state === 'degraded' || lane.state === 'cooling-down',
        ),
        // Cost visibility, separate from fault state: the lanes with the
        // slowest single invocations regardless of health. A healthy lane
        // whose ticks take seconds is exactly the degradation a fault report
        // cannot see — nothing failed, the work itself is the pressure.
        slowest: getLaneReport()
          .filter((lane) => lane.maxDurationMs !== null)
          .sort((a, b) => (b.maxDurationMs ?? 0) - (a.maxDurationMs ?? 0))
          .slice(0, 5)
          .map((lane) => ({
            name: lane.name,
            maxDurationMs: lane.maxDurationMs,
            lastDurationMs: lane.lastDurationMs,
            meanDurationMs:
              lane.successes + lane.totalFailures > 0
                ? Math.round((lane.totalDurationMs / (lane.successes + lane.totalFailures)) * 100) /
                  100
                : null,
            invocations: lane.successes + lane.totalFailures,
          })),
      },
      // Event-loop delay histogram — the direct measurement of the resource
      // every lane and request shares. `worst` survives the window it happened
      // in, so a one-off multi-second stall stays visible instead of being
      // averaged away. Additive diagnostics, never a liveness input.
      eventLoop: getLoopLagReport(),
      // Host stall evidence: time this backend did not run at all (a Mac under
      // memory pressure can freeze the process for minutes). Additive, and the
      // frontend uses it to explain an outage with the real cause instead of a
      // generic "backend unreachable".
      host: getHostClockReport(),
      faultNet: getFaultNetStats(),
    },
  }))
  .get('/api/project', () => {
    const projectName = basename(PROJECT_ROOT);
    return { ok: true, data: { projectName } };
  })
  .post('/api/debug/log-error', () => ({ ok: true }));
