import { Elysia } from 'elysia';
import type { SessionRunSnapshot } from '@koryphaios/shared';
import { requireLocalRouteAuth } from '../../auth/local-route-auth';
import { getContext } from '../../context';
import { summarizeActiveWork } from '../../runs/active-work';
import { stopChatRun } from '../../services/chat-run-control';

export interface ActiveRunSource {
  listActive(): SessionRunSnapshot[];
}

/**
 * Local routes the desktop shell uses around Quit: count running work to decide
 * whether to ask, then stop it if the user quits. They live behind the same local
 * bearer auth as every other local route, so a random local process can neither
 * probe nor stop agent activity.
 */
export function createRunRoutes(
  source: () => ActiveRunSource,
  stop: (sessionId: string) => Promise<void> = stopChatRun,
) {
  return new Elysia({ prefix: '/api/runs' })
    .get('/active-count', ({ request, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      return { ok: true, data: summarizeActiveWork(source().listActive()) };
    })
    .post('/stop-active', async ({ request, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      // The same hard stop as each chat's Stop button. Without it a run cut off
      // by Quit looks like a crash and is resumed on the next launch.
      const results = await Promise.allSettled(
        source()
          .listActive()
          .map((run) => stop(run.sessionId)),
      );
      const failed = results.filter((result) => result.status === 'rejected').length;
      return { ok: failed === 0, data: { stopped: results.length - failed, failed } };
    });
}

export const runRoutes = createRunRoutes(() => getContext().runs);
