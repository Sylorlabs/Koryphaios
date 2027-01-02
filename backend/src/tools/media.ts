import { getContext } from '../context';
import { ConflictError, ValidationError } from '../errors/types';
import { currentProviderExecutionScope } from '../providers/execution-scope';
import type { Tool, ToolCallInput, ToolCallOutput, ToolContext } from './registry';
import { toolResultDisplayImages } from './tool-images';

export function mediaString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** This local media route must never borrow another machine's configured account. */
export function requireLocalMediaScope(): void {
  if (currentProviderExecutionScope()) {
    throw new ValidationError(
      'Local media generation is unavailable from a device-scoped provider turn.',
    );
  }
}

/** Pin the actual catalog account, not a model-supplied override of the chat account. */
export function agentMediaAccount(
  ctx: ToolContext,
  provider: string,
  requested?: string,
): string | undefined {
  requireLocalMediaScope();
  const config = getContext().providers.getConfigs()[provider];
  if (!config || config.disabled)
    throw new ValidationError('Connect and enable the media provider first.');
  const active = config.activeAccountId;
  const chatPinned = ctx.activeProvider === provider ? ctx.activeAccountId : undefined;
  if ((chatPinned && chatPinned !== active) || (requested && requested !== active)) {
    throw new ConflictError(
      'The selected media account is not the active provider account. No account was switched.',
    );
  }
  if (active && !requested && !chatPinned) {
    throw new ValidationError(
      'Choose the catalog accountId returned by list_media_models before generating.',
    );
  }
  return active;
}

export class ListMediaModelsTool implements Tool {
  readonly name = 'list_media_models';
  readonly role = 'manager' as const;
  readonly description =
    'Discover connected image and video output models with a supported generation route and their current account IDs. ' +
    'This lists catalog/request support, not verified account entitlement or output quality. Vision input alone is not generation. ' +
    'Use the returned exact provider, model and accountId, and confirm paid generation with the user.';
  readonly inputSchema = {
    type: 'object',
    properties: { modality: { type: 'string', enum: ['image', 'video'] } },
    additionalProperties: false,
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const started = Date.now();
    try {
      requireLocalMediaScope();
      const { listImageGenerationProviders } = await import('../services/image-jobs');
      const { listVideoGenerationProviders } = await import('../services/video-jobs');
      const modality = mediaString(call.input.modality);
      if (modality && modality !== 'image' && modality !== 'video') {
        throw new ValidationError('Choose image or video.');
      }
      const available = (provider: string, accountId?: string) =>
        !(
          ctx.activeProvider === provider &&
          ctx.activeAccountId &&
          ctx.activeAccountId !== accountId
        );
      const images =
        modality === 'video'
          ? []
          : listImageGenerationProviders()
              .filter((p) => p.configured && p.models.length > 0 && available(p.id, p.accountId))
              .map((p) => ({
                modality: 'image',
                provider: p.id,
                label: p.label,
                accountId: p.accountId,
                models: p.models.map((m) => ({
                  id: m.id,
                  label: m.label,
                  evidence: m.evidence,
                  entitlement: 'unverified',
                })),
              }));
      const videos =
        modality === 'image'
          ? []
          : listVideoGenerationProviders()
              .filter(
                (p) => p.configured && p.models.length > 0 && available(p.provider, p.accountId),
              )
              .map((p) => ({
                modality: 'video',
                provider: p.provider,
                label: p.label,
                accountId: p.accountId,
                models: p.models.map((m) => ({
                  id: m.id,
                  label: m.label,
                  evidence: m.evidence,
                  entitlement: 'unverified',
                })),
              }));
      const providers = [...images, ...videos];
      return {
        callId: call.id,
        name: this.name,
        isError: false,
        durationMs: Date.now() - started,
        output: JSON.stringify({
          providers,
          note: providers.length
            ? 'Provider-catalog rows and adapter-contract presets are compatible requests, not proof of entitlement. Confirm the selection and any cost before generation.'
            : 'No connected eligible generator for the requested modality. Do not claim generation or guess an endpoint.',
        }),
      };
    } catch (error) {
      return {
        callId: call.id,
        name: this.name,
        isError: true,
        durationMs: Date.now() - started,
        output: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

export class GenerateImageTool implements Tool {
  readonly name = 'generate_image';
  readonly role = 'manager' as const;
  readonly description =
    'Generate a still image using an exact connected model and account from list_media_models. ' +
    'Only use after the user requests generation and confirms the provider/model when ambiguous; generation may incur cost. ' +
    'The resulting image is attached to the current chat, not the shared Studio gallery.';
  readonly inputSchema = {
    type: 'object',
    properties: {
      prompt: { type: 'string', minLength: 1 },
      provider: { type: 'string', minLength: 1 },
      model: { type: 'string', minLength: 1 },
      accountId: {
        type: 'string',
        description: 'Exact active catalog account ID, when list_media_models supplies one.',
      },
    },
    required: ['prompt', 'provider', 'model'],
    additionalProperties: false,
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const started = Date.now();
    const failure = (message: string): ToolCallOutput => ({
      callId: call.id,
      name: this.name,
      isError: true,
      durationMs: Date.now() - started,
      output: message,
    });
    try {
      const prompt = mediaString(call.input.prompt);
      const provider = mediaString(call.input.provider);
      const model = mediaString(call.input.model);
      if (!prompt || !provider || !model)
        return failure('Choose an image provider, model and prompt from the available catalog.');
      const accountId = agentMediaAccount(ctx, provider, mediaString(call.input.accountId));
      const { runImageJob } = await import('../services/image-jobs');
      const response = await runImageJob({ prompt, provider, model, accountId }, undefined, {
        signal: ctx.signal,
        history: 'none',
        sessionId: ctx.sessionId,
      });
      const image = { mimeType: response.data.mimeType, data: response.data.imageBase64 };
      // The existing live/persisted image transport is bounded. Never report a
      // delivered image if the returned payload cannot be admitted by it.
      const images = toolResultDisplayImages({ images: [image], isError: false });
      if (!images.length)
        return failure(
          'The provider completed the request, but its image could not be attached within the chat image limits. The request may have incurred cost.',
        );
      return {
        callId: call.id,
        name: this.name,
        isError: false,
        durationMs: Date.now() - started,
        images,
        output: JSON.stringify({
          provider,
          model,
          accountId,
          mimeType: image.mimeType,
          note: 'Image generated and attached to the current chat.',
        }),
      };
    } catch (error) {
      return failure(
        'Image generation failed. ' + (error instanceof Error ? error.message : String(error)),
      );
    }
  }
}
