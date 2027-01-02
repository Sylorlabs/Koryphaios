import { Elysia, t } from 'elysia';
import { randomUUID } from 'node:crypto';
import { requireLocalRouteAuth } from '../../auth/local-route-auth';
import { AuthenticationError, ValidationError } from '../../errors/types';
import {
  deleteVideoHistoryEntry,
  getVideoHistoryEntry,
  listVideoHistory,
} from '../../images/video-history';
import { getCapabilityAdapter } from '../../providers/capabilities';
import {
  cancelVideoJob,
  getVideoJobStatus,
  resetVideoJobsForTests,
  listVideoGenerationProviders,
  runTrackedVideoJob,
} from '../../services/video-jobs';

export { resetVideoJobsForTests };

/**
 * Video generation routes.
 *
 * Every video provider Koryphaios supports is asynchronous: the request is
 * submitted, the upstream job is polled to a terminal state, and the finished
 * clip is downloaded immediately. Provider URLs expire (Kling clears generated
 * media after 30 days), so bytes are always persisted rather than linked.
 *
 * Generation is owned by the backend rather than the browser request: closing
 * the settings view must not abort a job that has already been billed, so a
 * submitted job is tracked in-process and the completed clip lands in the
 * gallery even if the client has gone away. The job machinery lives in
 * services/video-jobs.ts.
 */
const VideoRequest = t.Object({
  /** Stable client request id so a deliberate cancel can target this job. */
  jobId: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
  prompt: t.String({ minLength: 1, maxLength: 8000 }),
  provider: t.Optional(t.String()),
  model: t.Optional(t.String()),
  accountId: t.Optional(t.String()),
  duration: t.Optional(t.String({ maxLength: 16 })),
  aspectRatio: t.Optional(t.String({ maxLength: 16 })),
  resolution: t.Optional(t.String({ maxLength: 16 })),
  sound: t.Optional(t.Boolean()),
  seed: t.Optional(t.Integer()),
  negativePrompt: t.Optional(t.String({ maxLength: 2500 })),
});

/** Request options this provider's adapter actually forwards upstream. */
export interface VideoProviderCapabilities {
  audio: boolean;
  resolution: boolean;
  negativePrompt: boolean;
  /** True when the request path takes a bare seconds value ("5", not "5s"). */
  durationSeconds: boolean;
}

/**
 * Which controls the picker may show for a provider.
 *
 * Read from the adapter's declared `requestOptions` rather than a provider-name
 * list, so the picker cannot offer a toggle the request path silently drops.
 */
function videoProviderCapabilities(provider: string): VideoProviderCapabilities {
  const declared = getCapabilityAdapter(provider)?.requestOptions;
  return {
    audio: declared?.audio ?? false,
    resolution: declared?.resolution ?? false,
    negativePrompt: declared?.negativePrompt ?? false,
    durationSeconds: declared?.durationSeconds ?? false,
  };
}

export const videoRoutes = new Elysia({ prefix: '/api/video' })
  .onBeforeHandle(({ request }) => {
    if (!requireLocalRouteAuth(request)) throw new AuthenticationError('Unauthorized');
  })
  .get('/providers', () => {
    const data = listVideoGenerationProviders().map((entry) => ({
      ...entry,
      detected: false,
      capabilities: videoProviderCapabilities(entry.provider),
      models: entry.models.map((model) => ({
        id: model.id,
        label: model.label,
        durations: model.durations,
        aspectRatios: model.aspectRatios,
        evidence: model.evidence,
      })),
    }));
    return {
      ok: true,
      data,
      unconnected: data.filter((entry) => !entry.configured).map((entry) => entry.provider),
    };
  })
  .post('/generate', async ({ body }) => runTrackedVideoJob(body.jobId ?? randomUUID(), body), {
    body: VideoRequest,
  })
  .post(
    '/jobs/:id/cancel',
    ({ params }) => ({ ok: true, data: { cancelled: cancelVideoJob(params.id) } }),
    { params: t.Object({ id: t.String({ minLength: 1, maxLength: 128 }) }) },
  )
  .get('/jobs/:id', ({ params }) => ({ ok: true, data: getVideoJobStatus(params.id) }), {
    params: t.Object({ id: t.String({ minLength: 1, maxLength: 128 }) }),
  })
  .get('/history', async ({ request }) => {
    const rawLimit = new URL(request.url).searchParams.get('limit');
    const limit = Number.isFinite(Number(rawLimit)) ? Number(rawLimit) : 24;
    return { ok: true, data: await listVideoHistory(limit) };
  })
  .get(
    '/history/:id',
    async ({ params }) => {
      const entry = await getVideoHistoryEntry(params.id);
      if (!entry) throw new ValidationError('Video not found in history.');
      return { ok: true, data: entry };
    },
    { params: t.Object({ id: t.String({ minLength: 1, maxLength: 128 }) }) },
  )
  .delete(
    '/history/:id',
    async ({ params }) => {
      const deleted = await deleteVideoHistoryEntry(params.id);
      if (!deleted) throw new ValidationError('Video not found in history.');
      return { ok: true };
    },
    { params: t.Object({ id: t.String({ minLength: 1, maxLength: 128 }) }) },
  );
