import { Elysia, t } from 'elysia';
import { randomUUID } from 'node:crypto';
import { requireLocalRouteAuth } from '../../auth/local-route-auth';
import {
  deleteImageHistoryEntry,
  getImageHistoryEntry,
  listImageHistory,
} from '../../images/image-history';
import { AuthenticationError, ValidationError } from '../../errors/types';
import {
  cancelStudioImageJob,
  getStudioImageJobStatus,
  listImageGenerationProviders,
  runStudioImageJob,
} from '../../services/image-jobs';

// Preserve existing route-layer consumers while shared job logic is now neutral.
export {
  IMAGE_PROVIDERS,
  listImageGenerationProviders,
  resolveImageModelSelection,
  runImageJob,
} from '../../services/image-jobs';
export type { ImageJobBody, ImageJobRuntime, SourceImage } from '../../services/image-jobs';

const ImageRequest = t.Object({
  /** Stable client request id so a deliberate cancel can target this job. */
  jobId: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
  prompt: t.String({ minLength: 1, maxLength: 32000 }),
  provider: t.Optional(t.String()),
  model: t.Optional(t.String()),
  accountId: t.Optional(t.String()),
  declarationRevision: t.Optional(t.String({ maxLength: 80 })),
  effect: t.Optional(
    t.Union([
      t.Literal('none'),
      t.Literal('cinematic'),
      t.Literal('illustration'),
      t.Literal('neon'),
      t.Literal('miniature'),
      t.Literal('watercolor'),
    ]),
  ),
  size: t.Optional(
    t.Union([
      t.Literal('auto'),
      t.Literal('1024x1024'),
      t.Literal('1536x1024'),
      t.Literal('1024x1536'),
      t.Literal('1792x1024'),
      t.Literal('1024x1792'),
    ]),
  ),
  quality: t.Optional(
    t.Union([
      t.Literal('auto'),
      t.Literal('low'),
      t.Literal('medium'),
      t.Literal('high'),
      t.Literal('standard'),
      t.Literal('hd'),
    ]),
  ),
  background: t.Optional(
    t.Union([t.Literal('auto'), t.Literal('opaque'), t.Literal('transparent')]),
  ),
  outputFormat: t.Optional(t.Union([t.Literal('png'), t.Literal('jpeg'), t.Literal('webp')])),
});

const ImageEditRequest = t.Composite([
  ImageRequest,
  t.Object({ imageBase64: t.String({ minLength: 1 }) }),
]);

export const imageRoutes = new Elysia({ prefix: '/api/images' })
  .onBeforeHandle(({ request }) => {
    if (!requireLocalRouteAuth(request)) throw new AuthenticationError('Unauthorized');
  })
  .get('/providers', () => {
    const data = listImageGenerationProviders();
    return {
      ok: true,
      data,
      unconnected: data.filter((entry) => !entry.configured).map((entry) => entry.id),
    };
  })
  .post(
    '/generate',
    async ({ body, request }) => runStudioImageJob(body.jobId ?? randomUUID(), body, request),
    {
      body: ImageRequest,
    },
  )
  .post(
    '/edit',
    async ({ body, request }) =>
      runStudioImageJob(body.jobId ?? randomUUID(), body, request, {
        base64: body.imageBase64,
        mimeType: 'image/png',
      }),
    { body: ImageEditRequest },
  )
  .post(
    '/jobs/:id/cancel',
    ({ params }) => ({ ok: true, data: { cancelled: cancelStudioImageJob(params.id) } }),
    { params: t.Object({ id: t.String({ minLength: 1, maxLength: 128 }) }) },
  )
  .get('/jobs/:id', ({ params }) => ({ ok: true, data: getStudioImageJobStatus(params.id) }), {
    params: t.Object({ id: t.String({ minLength: 1, maxLength: 128 }) }),
  })
  .get('/history', async ({ request }) => {
    const rawLimit = new URL(request.url).searchParams.get('limit');
    const limit = Number.isFinite(Number(rawLimit)) ? Number(rawLimit) : 24;
    return { ok: true, data: await listImageHistory(limit) };
  })
  .get('/history/:id', async ({ params }) => {
    const entry = await getImageHistoryEntry(params.id);
    if (!entry) throw new ValidationError('Image not found in history.');
    return { ok: true, data: entry };
  })
  .delete('/history/:id', async ({ params }) => {
    const deleted = await deleteImageHistoryEntry(params.id);
    if (!deleted) throw new ValidationError('Image not found in history.');
    return { ok: true };
  });
