import { t } from 'elysia';

/** Both chat targets accept the same generation and attachment options. */
export const turnOptions = {
  model: t.Optional(t.String()),
  accountId: t.Optional(t.String()),
  reasoningLevel: t.Optional(t.String()),
  contextWindow: t.Optional(t.Number()),
  fastMode: t.Optional(t.Boolean()),
  speedTier: t.Optional(t.String()),
  modelParameters: t.Optional(t.Record(t.String(), t.Union([t.Number(), t.String()]))),
  fusion: t.Optional(
    t.Object({
      lead: t.String(),
      leadEffort: t.String(),
      leadFast: t.Boolean(),
      sidekick: t.String(),
      sidekickEffort: t.Union([t.String(), t.Null()]),
    }),
  ),
  imageInputMode: t.Optional(t.Union([t.Literal('reject'), t.Literal('omit'), t.Literal('allow')])),
  attachments: t.Optional(
    t.Array(
      t.Object({
        type: t.Union([t.Literal('image'), t.Literal('file')]),
        data: t.String(),
        name: t.String(),
        mimeType: t.Optional(t.String()),
      }),
    ),
  ),
};
