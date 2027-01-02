import { Elysia, t } from 'elysia';
import {
  getEnforcedCaps,
  setEnforcedCaps,
  checkAndEnforceCaps,
  isSessionPaused,
  getSessionPauseRecord,
  getAllPausedSessions,
  resumeSession,
  getPauseHistory,
  type EnforcedSpendCap,
} from '../../security/spend-caps-enforced';
import { getSessionUsage, getGlobalSpendStats } from '../../security/spend-caps';
import { serverLog } from '../../logger';
import { requireLocalRouteAuth } from '../../auth/local-route-auth';
import { AuthenticationError, ValidationError, InternalError } from '../../errors/types';
import {
  managedRuntimeDataUsage,
  pruneManagedRuntimeData,
  type ManagedRuntimeRetentionOptions,
} from '../../runtime/data-retention';

/** Storage overrides are server-side fixture seams; callers cannot supply a deletion path. */
export function createSpendCapsRoutes(storageOptions: ManagedRuntimeRetentionOptions = {}) {
  return new Elysia({ prefix: '/api/spend-caps' })
    .get('/config', async ({ request, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      const config = await getEnforcedCaps();
      return { ok: true, config };
    })
    .put(
      '/config',
      async ({ request, body, set }) => {
        if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
        const updated = await setEnforcedCaps(body as Partial<EnforcedSpendCap>);
        serverLog.info({ updates: body }, 'Spend caps updated via API');
        return { ok: true, config: updated };
      },
      {
        body: t.Object({
          enabled: t.Optional(t.Boolean()),
          sessionHourlyCents: t.Optional(t.Integer({ minimum: 0, maximum: 100_000_000 })),
          sessionDailyCents: t.Optional(t.Integer({ minimum: 0, maximum: 100_000_000 })),
          globalHourlyCents: t.Optional(t.Integer({ minimum: 0, maximum: 100_000_000 })),
          globalDailyCents: t.Optional(t.Integer({ minimum: 0, maximum: 100_000_000 })),
          perRequestCents: t.Optional(t.Integer({ minimum: 0, maximum: 100_000_000 })),
          action: t.Optional(
            t.Enum({ pause: 'pause', warn: 'warn', block: 'block', continue: 'continue' }),
          ),
          notifyAtPercent: t.Optional(
            t.Array(t.Integer({ minimum: 1, maximum: 100 }), { maxItems: 5 }),
          ),
        }),
      },
    )
    .get('/storage', async ({ request, set, query }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      const force = (query as { force?: string } | undefined)?.force === '1';
      const storage = await managedRuntimeDataUsage({
        dataRoot: storageOptions.dataRoot,
        retentionDays: storageOptions.retentionDays,
        force,
      });
      return { ok: true, storage };
    })
    .post('/storage/prune', async ({ request, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      const pruned = await pruneManagedRuntimeData(storageOptions);
      const storage = await managedRuntimeDataUsage({
        dataRoot: storageOptions.dataRoot,
        retentionDays: storageOptions.retentionDays,
        force: true,
      });
      return { ok: true, pruned, storage };
    })
    .get('/status', async ({ request, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      const caps = await getEnforcedCaps();
      const globalStats = {
        hour: await getGlobalSpendStats('hour'),
        day: await getGlobalSpendStats('day'),
        month: await getGlobalSpendStats('month'),
      };
      const pausedSessions = getAllPausedSessions();

      return {
        ok: true,
        caps,
        globalStats,
        pausedSessions,
        isEnforcing: caps.enabled,
      };
    })
    .get('/sessions/:id', async ({ request, params: { id }, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      const usage = await getSessionUsage(id);
      const isPaused = isSessionPaused(id);
      const pauseRecord = isPaused ? getSessionPauseRecord(id) : null;

      return {
        ok: true,
        sessionId: id,
        usage,
        isPaused,
        pauseRecord,
      };
    })
    .post('/sessions/:id/resume', async ({ request, params: { id }, set }) => {
      if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
      if (!isSessionPaused(id)) {
        throw new ValidationError('Session is not paused');
      }

      const success = await resumeSession(id);
      if (success) {
        return { ok: true, message: 'Session resumed successfully', sessionId: id };
      }
      throw new InternalError('Failed to resume session');
    })
    .get(
      '/history',
      async ({ request, query, set }) => {
        if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
        const history = await getPauseHistory(query.sessionId, query.limit || 100);
        return {
          ok: true,
          history,
          count: history.length,
        };
      },
      {
        query: t.Object({
          sessionId: t.Optional(t.String()),
          limit: t.Optional(t.Numeric()),
        }),
      },
    )
    .post(
      '/check',
      async ({ request, body, set }) => {
        if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
        const result = await checkAndEnforceCaps(body.sessionId, body.estimatedCostCents || 0);
        return {
          ok: true,
          canProceed: result.canProceed,
          reason: result.reason,
          isPaused: result.paused,
        };
      },
      {
        body: t.Object({
          sessionId: t.String(),
          estimatedCostCents: t.Optional(t.Integer({ minimum: 0, maximum: 100_000_000 })),
        }),
      },
    );
}

export const spendCapsRoutes = createSpendCapsRoutes();
