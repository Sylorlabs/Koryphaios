// Google provider — direct API access only.
// Uses Google's GenAI SDK for direct API access.
// Model list is refreshed from the Gemini API when available; static list is fallback only.

import type { ModelParameterKey, ProviderConfig, ProviderName, ModelDef } from '@koryphaios/shared';
import { buildModelParameters, sanitizeModelParameterValues } from '@koryphaios/shared';
import { type Provider, type ProviderEvent, type StreamRequest, resolveModel } from './types';
import { GEMINI_V1BETA_BASE } from './api-endpoints';
import { googleToolExchange } from './google-tools';
import { mediaInputAdmissionError } from './media-input';
import { withRetry } from './utils';
import { isModelListCacheFresh, mergeModelLists, modelFromRemoteId } from './model-list-cache';
import { applyModelsDevMetadata, warmModelsDevCache, modelsDevKeysFor } from './models-dev';
import { providerLog } from '../logger';
import { NativeCatalogSnapshot, readGoogleModel } from './native-model-catalog';
import {
  capabilityScope,
  catalogDisallowsChat,
  emptyCapabilityCatalog,
  mergeCapabilityRows,
  type ModelCapabilityCatalog,
  type ModelCapabilityRecord,
} from './model-capability-catalog';
import {
  providerStreamFailure,
  safeProviderDiagnostic,
  safeProviderFailureMessage,
} from './provider-diagnostics';

// ============================================================================
// Error classification helpers
//
// Gemini's API surfaces a few specific error shapes that the streaming path
// needs to recognize so it can retry with a degraded config (drop thinking,
// drop temperature) instead of failing the whole turn. These predicates are
// exported so tests can pin the matching behavior independently of the SDK.
// ============================================================================

/** True when the error indicates the model rejects thinking-budget configuration. */
export function rejectsThinkingConfiguration(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /thinking budget is not supported/i.test(msg);
}

/** True when the error indicates the model rejects temperature configuration. */
export function rejectsTemperatureConfiguration(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /temperature is deprecated/i.test(msg);
}

/**
 * Turn a raw Gemini API error into a single actionable user-facing message.
 *
 * Gemini quota errors arrive as a JSON-encoded string inside the Error
 * message. We parse it, classify by provider (AI Studio vs Vertex), and
 * return a concise instruction. Raw status codes (RESOURCE_EXHAUSTED etc.)
 * are stripped so the user never sees the raw API status enum.
 */
export function formatGoogleProviderError(err: unknown, modelId: string, provider: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  let status = '';
  let message = raw;
  try {
    const parsed = JSON.parse(raw);
    status = parsed?.error?.status ?? '';
    message = parsed?.error?.message ?? raw;
  } catch (err: unknown) {
    // Not JSON — use the raw message. Expected for non-JSON error strings.
    providerLog.debug(
      { err: err instanceof Error ? err.message : String(err), modelId },
      'Google error string is not JSON, using raw message',
    );
  }

  const isVertex = provider === 'vertexai';
  const isQuota = status === 'RESOURCE_EXHAUSTED' || /quota exceeded/i.test(message);

  if (isQuota) {
    if (isVertex) {
      return `Vertex AI has no available quota for ${modelId}. Request quota increase in the Google Cloud Console (IAM & Admin → Quotas).`;
    }
    return `Google AI Studio has no available quota for ${modelId}. Go to https://aistudio.google.com, open Settings, and enable billing on your Google Cloud project to raise rate limits.`;
  }

  const diagnostic = safeProviderDiagnostic(provider, 'sdk', err);
  return safeProviderFailureMessage(provider, diagnostic);
}

export class GoogleProvider implements Provider {
  readonly imageInputTransport = 'native' as const;
  readonly mediaInputKinds = ['audio', 'video'] as const;
  // 'aistudio' is the AI Studio brand of the same Gemini (generativelanguage)
  // API — behaves exactly like 'google', just a distinct, unambiguous
  // API-key-only provider entry so users never hit the gcloud OAuth path.
  readonly name: ProviderName;

  constructor(readonly config: ProviderConfig) {
    this.name = config.custom
      ? config.name
      : config.name === 'vertexai'
        ? 'vertexai'
        : config.name === 'aistudio'
          ? 'aistudio'
          : 'google';
  }

  /** True for the Gemini AI Studio API (generativelanguage), false for Vertex. */
  private get isAiStudio(): boolean {
    return this.name !== 'vertexai';
  }

  isAvailable(): boolean {
    const customCredential = this.config.apiKey || this.config.authToken;
    const available =
      !this.config.disabled &&
      !!(this.config.custom ? this.config.baseUrl && customCredential : this.config.apiKey);
    if (available && this.isAiStudio && !isModelListCacheFresh(this.lastFetch)) {
      this.refreshModelsInBackground([]);
    }
    return available;
  }

  private cachedModels: ModelDef[] | null = null;
  private lastFetch = 0;
  private refreshInProgress: Promise<void> | null = null;
  private readonly nativeCatalog = new NativeCatalogSnapshot();

  getModelCapabilityCatalog(expectedConfig: ProviderConfig): ModelCapabilityCatalog {
    if (!this.isAiStudio) return emptyCapabilityCatalog('not-integrated');
    if (
      capabilityScope(expectedConfig) !== capabilityScope(this.config) ||
      (!this.config.custom &&
        this.config.baseUrl &&
        this.config.baseUrl.replace(/\/+$/, '').replace(/\/v1beta$/, '') !==
          GEMINI_V1BETA_BASE.replace(/\/v1beta$/, ''))
    )
      return emptyCapabilityCatalog('stale');
    if (!this.isAvailable()) return emptyCapabilityCatalog('unavailable');
    return this.nativeCatalog.read(this.config, expectedConfig);
  }

  listModels(): ModelDef[] {
    const fallback: ModelDef[] = [];
    if (!this.isAiStudio) return [];
    if (!this.isAvailable()) return [];
    if (this.cachedModels && isModelListCacheFresh(this.lastFetch)) return this.cachedModels;
    this.refreshModelsInBackground(fallback);
    return this.cachedModels ?? [];
  }

  /** generationConfig takes temperature/topP/topK/maxOutputTokens/seed and the
   * two penalties — mapped in streamResponse. */
  forwardedModelParameters(): ReadonlySet<ModelParameterKey> {
    return new Set([
      'temperature',
      'top_p',
      'top_k',
      'max_tokens',
      'seed',
      'presence_penalty',
      'frequency_penalty',
    ]);
  }

  private refreshModelsInBackground(fallback: ModelDef[]) {
    if (this.refreshInProgress) return;
    void this.refreshModels(false, fallback).catch(() => {
      // refreshModels already logs at debug level; swallow to avoid unhandled rejection
    });
  }

  refreshModels(_force?: boolean, fallback: ModelDef[] = []): Promise<void> {
    if (this.refreshInProgress) return this.refreshInProgress;
    if (this.config.disabled) return Promise.resolve();
    this.refreshInProgress = this.refreshCatalog(fallback).finally(() => {
      this.refreshInProgress = null;
    });
    return this.refreshInProgress;
  }

  private async refreshCatalog(fallback: ModelDef[]): Promise<void> {
    const apiKey = this.config.apiKey || (this.config.custom ? this.config.authToken : undefined);
    if (!apiKey && !this.config.custom) return;

    // Vertex AI express mode exposes no model-list surface, and its credentials
    // are a different provider contract from the consumer Gemini API. Probing
    // generativelanguage with a Vertex key would send it to the wrong backend
    // and cannot succeed, so keep the curated catalog instead of guessing.
    if (this.name === 'vertexai') {
      if (fallback.length > 0) {
        this.cachedModels = applyModelsDevMetadata(
          this.name,
          mergeModelLists(fallback, this.cachedModels ?? []),
          modelsDevKeysFor(this.name, this.config.kind),
        );
      }
      this.lastFetch = Date.now();
      return;
    }

    const scope = this.nativeCatalog.begin(this.config);
    const customBase = this.config.custom ? this.config.baseUrl?.replace(/\/+$/, '') : undefined;
    const url = customBase
      ? `${customBase}/models`
      : `${GEMINI_V1BETA_BASE}/models?key=${encodeURIComponent(apiKey!)}`;
    const headers = new Headers(this.config.headers ?? {});
    if (customBase && apiKey) headers.set('x-goog-api-key', apiKey);

    try {
      // Await models.dev so enrichment data is available when discovery completes.
      await warmModelsDevCache();
      type ModelPage = {
        models?: Array<{
          name?: string;
          displayName?: string;
          inputTokenLimit?: number;
          outputTokenLimit?: number;
          supportedGenerationMethods?: string[];
          thinking?: boolean;
          supportedThinkingLevels?: string[];
          temperature?: number;
          maxTemperature?: number;
        }>;
      };
      const raw: NonNullable<ModelPage['models']> = [];
      let token: string | undefined;
      const seen = new Set<string>();
      for (let page = 0; page < 16; page++) {
        if (scope !== capabilityScope(this.config)) throw new Error('Catalog scope changed');
        const pageUrl = new URL(url);
        if (token) pageUrl.searchParams.set('pageToken', token);
        const body = (await withRetry(() =>
          fetch(pageUrl.toString(), { headers, redirect: 'error' }).then((r) =>
            r.ok ? r.json() : Promise.reject(new Error(r.statusText)),
          ),
        )) as ModelPage & { nextPageToken?: unknown };
        if (!Array.isArray(body.models)) throw new Error('Invalid model catalog page');
        raw.push(...body.models);
        if (raw.length > 10000) throw new Error('Model catalog row limit exceeded');
        if (!body.nextPageToken) {
          token = undefined;
          break;
        }
        if (
          typeof body.nextPageToken !== 'string' ||
          body.nextPageToken.length > 4096 ||
          seen.has(body.nextPageToken)
        )
          throw new Error('Invalid model catalog cursor');
        token = body.nextPageToken;
        seen.add(token);
      }
      if (token) throw new Error('Model catalog pagination limit exceeded');
      const byId = new Map<string, ModelCapabilityRecord>();
      for (const row of raw) {
        const model = readGoogleModel(row);
        if (model) {
          const previous = byId.get(model.id);
          byId.set(model.id, previous ? mergeCapabilityRows(previous, model) : model);
        }
      }
      if (scope !== capabilityScope(this.config)) throw new Error('Catalog scope changed');
      this.nativeCatalog.commit(scope, this.config, [...byId.values()]);
      const discovered: ModelDef[] = [];
      for (const m of raw) {
        const name = m.name;
        if (typeof name !== 'string' || !name.startsWith('models/')) continue;
        // Filter out non-chat models (embedders, etc.)
        const methods = m.supportedGenerationMethods ?? [];
        if (!Array.isArray(methods) || !methods.includes('generateContent')) continue;
        const capability = byId.get(name.slice(7));
        if (!capability || catalogDisallowsChat(capability, 'generate-content')) continue;
        const id = name.replace(/^models\//, '');
        const base = modelFromRemoteId(id, this.name, fallback);
        const parameters =
          typeof m.temperature === 'number' && Number.isFinite(m.temperature)
            ? buildModelParameters(['temperature'], { temperature: m.temperature }).map(
                (parameter) =>
                  typeof m.maxTemperature === 'number' &&
                  Number.isFinite(m.maxTemperature) &&
                  m.maxTemperature > 0
                    ? { ...parameter, max: m.maxTemperature }
                    : parameter,
              )
            : undefined;
        const enriched: ModelDef = {
          ...base,
          ...(m.displayName ? { name: m.displayName } : {}),
          ...(m.inputTokenLimit ? { contextWindow: m.inputTokenLimit, contextVerified: true } : {}),
          ...(m.outputTokenLimit ? { maxOutputTokens: m.outputTokenLimit } : {}),
          ...(m.thinking ? { canReason: true } : {}),
          ...(m.supportedThinkingLevels?.length
            ? { reasoningLevels: m.supportedThinkingLevels }
            : {}),
          ...(typeof m.temperature === 'number' ? { temperature: m.temperature } : {}),
          ...(typeof m.maxTemperature === 'number' ? { maxTemperature: m.maxTemperature } : {}),
          ...(parameters && {
            parameters: [
              ...(base.parameters ?? []).filter(({ key }) => key !== 'temperature'),
              ...parameters,
            ],
          }),
        };
        discovered.push(enriched);
      }
      this.cachedModels = [];
      if (discovered.length > 0) {
        this.cachedModels = applyModelsDevMetadata(
          this.name,
          mergeModelLists(fallback, discovered),
          modelsDevKeysFor(this.name, this.config.kind),
        );
        providerLog.debug(
          { provider: this.name, count: this.cachedModels.length },
          'Model list refreshed from Gemini API',
        );
      }
      this.lastFetch = Date.now();
    } catch (err) {
      this.nativeCatalog.fail(scope);
      this.lastFetch = Date.now();
      providerLog.debug(
        { provider: this.name, err: err instanceof Error ? err.message : String(err) },
        'Model list refresh failed; leaving catalog empty rather than exposing a fallback list',
      );
    }
  }

  async *streamResponse(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    request.signal?.throwIfAborted();
    const { GoogleGenAI } = await import('@google/genai');
    request.signal?.throwIfAborted();

    const apiKey = this.config.apiKey || (this.config.custom ? this.config.authToken : undefined);
    if (!apiKey) {
      yield {
        type: 'error',
        error:
          this.name === 'vertexai'
            ? 'Vertex AI requires an explicit API key (set GOOGLE_VERTEX_AI_API_KEY)'
            : this.config.custom
              ? 'Gemini-compatible custom providers require an API key'
              : 'No API key available',
      };
      return;
    }

    // Vertex AI is a DIFFERENT backend from the consumer Gemini API: it routes to
    // {location}-aiplatform.googleapis.com under a GCP project, not generativelanguage.
    // The official SDK builds that wire shape when vertexai:true. Project/location come
    // from the standard GCP env vars; an API key enables Vertex express mode.
    // SDK constructor accepts a broad options shape; we build the two known
    // variants (Vertex vs AI Studio) and let the SDK validate at runtime.
    const clientOptions: Record<string, unknown> =
      this.name === 'vertexai'
        ? {
            vertexai: true,
            apiKey,
            project: process.env.GOOGLE_CLOUD_PROJECT || process.env.GOOGLE_VERTEX_PROJECT,
            location:
              process.env.GOOGLE_CLOUD_LOCATION || process.env.GOOGLE_VERTEX_LOCATION || undefined,
          }
        : { apiKey };

    if (this.config.baseUrl) {
      clientOptions.httpOptions = {
        baseUrl: this.config.baseUrl,
        headers: { ...(this.config.headers ?? {}) },
      };
    }

    const client = new GoogleGenAI(clientOptions as ConstructorParameters<typeof GoogleGenAI>[0]);

    const mediaError = mediaInputAdmissionError(this, request.messages);
    if (mediaError) throw new Error(mediaError);

    const exchange = googleToolExchange(this.name, request);
    const { contents, declarations } = exchange;

    // SDK generateContent config accepts a broad shape; we populate the known
    // fields and conditionally add thinkingConfig below.
    const modelDef = resolveModel(request.model);
    const liveDef = this.listModels().find(
      (m) => m.id === request.model || m.apiModelId === request.model,
    );
    // Composer "Model settings" overrides, sanitized against the model's own
    // declared parameter list.
    const modelParams = sanitizeModelParameterValues(
      liveDef?.parameters ?? modelDef?.parameters,
      request.modelParameters,
    );
    const generationConfig: Record<string, unknown> = {
      systemInstruction: request.systemPrompt,
      ...(request.signal && { abortSignal: request.signal }),
      ...(declarations.length && {
        tools: [{ functionDeclarations: declarations }],
        automaticFunctionCalling: { disable: true },
      }),
      maxOutputTokens:
        (typeof modelParams.max_tokens === 'number' ? modelParams.max_tokens : undefined) ??
        request.maxTokens ??
        65_536,
      temperature:
        (typeof modelParams.temperature === 'number' ? modelParams.temperature : undefined) ??
        request.temperature,
      ...(typeof modelParams.top_p === 'number' && { topP: modelParams.top_p }),
      ...(typeof modelParams.top_k === 'number' && { topK: modelParams.top_k }),
      ...(typeof modelParams.seed === 'number' && { seed: modelParams.seed }),
      ...(typeof modelParams.presence_penalty === 'number' && {
        presencePenalty: modelParams.presence_penalty,
      }),
      ...(typeof modelParams.frequency_penalty === 'number' && {
        frequencyPenalty: modelParams.frequency_penalty,
      }),
    };

    const apiModel = modelDef?.apiModelId || request.model;
    const isGemini3 = /gemini-3/i.test(request.model) || /gemini-3/i.test(apiModel ?? '');
    const wantsThoughtSummaries = liveDef?.canReason ?? modelDef?.canReason ?? false;

    if (request.reasoningLevel !== undefined && request.reasoningLevel !== '') {
      const level = String(request.reasoningLevel).trim();
      if (isGemini3) {
        // Pass the provider-reported level through verbatim (uppercased per the
        // API shape) instead of coercing unknown tiers to MEDIUM, so new
        // provider tiers keep working.
        generationConfig.thinkingConfig = {
          thinkingLevel: level.toUpperCase(),
          ...(wantsThoughtSummaries &&
            !['0', 'off', 'none'].includes(level.toLowerCase()) && { includeThoughts: true }),
        };
      } else {
        const budget =
          level === '0' || level.toLowerCase() === 'off'
            ? 0
            : Math.max(0, parseInt(level, 10) || 8192);
        generationConfig.thinkingConfig = {
          thinkingBudget: budget,
          ...(wantsThoughtSummaries && budget > 0 && { includeThoughts: true }),
        };
      }
    } else if (wantsThoughtSummaries) {
      generationConfig.thinkingConfig = { includeThoughts: true };
    }

    try {
      // A failed media/tool request must reach the caller. Never make
      // another generation with silently dropped attachments or functions.
      const response = await client.models.generateContentStream({
        model: apiModel,
        contents,
        config: generationConfig,
      });
      const toolEvents: ProviderEvent[] = [];
      let finished = false;
      let summaryOpen = false;
      for await (const chunk of response) {
        request.signal?.throwIfAborted();
        // Gemini reports usage per chunk; promptTokenCount already includes any
        // cached content, so no separate tokensCache is emitted.
        const meta = chunk.usageMetadata;
        if (meta?.promptTokenCount || meta?.candidatesTokenCount || meta?.thoughtsTokenCount) {
          yield {
            type: 'usage_update',
            tokensIn: meta.promptTokenCount ?? 0,
            tokensOut: (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0),
            // Gemini includes cache hits inside promptTokenCount.
            tokensCacheRead: meta.cachedContentTokenCount,
            ...(meta.thoughtsTokenCount !== undefined && {
              thinkingTokens: meta.thoughtsTokenCount,
            }),
          };
        }
        const candidate = chunk.candidates?.[0];
        if (!candidate) continue;
        for (const part of candidate.content?.parts ?? []) {
          if (part.functionCall) {
            toolEvents.push(...exchange.events(part));
            continue;
          }
          if (!part.text) continue;
          const isThought = (part as { thought?: boolean }).thought === true;
          if (isThought) {
            summaryOpen = true;
            yield { type: 'thinking_delta', thinking: part.text, reasoningKind: 'summary' };
          } else {
            if (summaryOpen) {
              summaryOpen = false;
              yield { type: 'thinking_stop' };
            }
            yield { type: 'content_delta', content: part.text };
          }
        }
        if (candidate.finishReason) {
          if (summaryOpen) {
            summaryOpen = false;
            yield { type: 'thinking_stop' };
          }
          const reason = String(candidate.finishReason).toUpperCase();
          if (reason !== 'STOP' && (reason !== 'MAX_TOKENS' || toolEvents.length)) {
            yield {
              type: 'error',
              error:
                'Gemini ended without a valid response or complete tool request. Check the tool arguments and model settings.',
              errorTransient: false,
            };
            return;
          }
          finished = true;
          yield* toolEvents;
          yield {
            type: 'complete',
            finishReason: toolEvents.length
              ? 'tool_use'
              : reason === 'MAX_TOKENS'
                ? 'max_tokens'
                : 'end_turn',
          };
          break;
        }
      }
      if (!finished)
        yield {
          type: 'error',
          error: 'Gemini closed the stream before confirming completion.',
          errorTransient: false,
        };
    } catch (err: unknown) {
      request.signal?.throwIfAborted();
      const failure = providerStreamFailure(this.name, 'sdk', err);
      providerLog.error(
        { ...failure.diagnostic, model: request.model },
        'Google provider stream error',
      );
      yield failure.event;
    }
  }
}
