import type { ModelDef, ProviderConfig } from '@koryphaios/shared';
import { applyModelsDevMetadata, refreshModelsDevCache } from './models-dev';
import { enrichFromRemoteMetadata } from './model-list-cache';
import { resolveAdvertisedServiceTier } from './speed-tiers';
import type { Provider, ProviderEvent, StreamRequest } from './types';
import { providerLog } from '../logger';
import {
  ChatgptDirectAuthError,
  fetchChatgptDirectModels,
  getChatgptDirectAccessToken,
  hasChatgptDirectConnection,
  type ChatgptDirectModelRow,
} from './chatgpt-direct-auth';
import { streamChatgptDirectResponses } from './chatgpt-direct-responses';

const DIRECT_NOT_CONNECTED_MESSAGE =
  'Not signed in with a ChatGPT plan connection. Sign in from Settings.';

export function chatgptDirectModelDefinition(row: ChatgptDirectModelRow): ModelDef | null {
  const id = row.slug.trim();
  if (!id) return null;
  return enrichFromRemoteMetadata(row, {
    id,
    apiModelId: id,
    name: row.display_name?.trim() || id,
    provider: 'codex-auth',
    contextWindow: 0,
    contextVerified: false,
    maxOutputTokens: 0,
    costPerMInputTokens: 0,
    costPerMOutputTokens: 0,
    canReason: false,
    supportsAttachments: false,
    supportsStreaming: true,
  });
}

/**
 * Codex Auth — Koryphaios' own ChatGPT plan connection.
 *
 * Sign-in is Koryphaios' direct OAuth flow and turns go straight to OpenAI's
 * Responses API with Koryphaios' own tools. It never spawns the Codex CLI and
 * never talks to the Codex app-server; the separate `codex` provider is the
 * only one that uses Codex.
 */
export class CodexAuthProvider implements Provider {
  readonly imageInputTransport = 'native' as const;
  readonly name = 'codex-auth' as const;
  private models: ModelDef[] = [];
  private modelError: string | undefined;

  constructor(readonly config: ProviderConfig) {}

  isAvailable(): boolean {
    if (this.config.disabled) return false;
    return hasChatgptDirectConnection();
  }

  listModels(): ModelDef[] {
    return this.models;
  }

  getModelDiscoveryError(): string | undefined {
    return this.modelError;
  }

  async refreshModels(): Promise<void> {
    if (this.config.disabled) return;
    refreshModelsDevCache();
    try {
      const rows = await this.fetchDirectModels();
      const models = rows
        .map(chatgptDirectModelDefinition)
        .filter((model): model is ModelDef => !!model);
      this.models = applyModelsDevMetadata('codex-auth', models);
      this.modelError = undefined;
    } catch (error: unknown) {
      this.models = [];
      this.modelError =
        error instanceof Error ? error.message : 'Could not load ChatGPT plan models.';
      providerLog.warn(
        { provider: this.name, error: this.modelError.slice(0, 200) },
        'ChatGPT plan model list refresh failed',
      );
    }
  }

  /** Fetch the ChatGPT model list, force-refreshing the token once on a 401. */
  private async fetchDirectModels(): Promise<ChatgptDirectModelRow[]> {
    try {
      const { accessToken } = await getChatgptDirectAccessToken();
      return await fetchChatgptDirectModels(accessToken);
    } catch (error: unknown) {
      const unauthorized =
        error instanceof ChatgptDirectAuthError &&
        !error.transient &&
        /HTTP 401/.test(error.message);
      if (!unauthorized) throw error;
      const { accessToken } = await getChatgptDirectAccessToken({ forceRefresh: true });
      return await fetchChatgptDirectModels(accessToken);
    }
  }

  async *streamResponse(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    if (this.config.disabled) {
      yield { type: 'error', error: 'Codex Auth (ChatGPT plan) is disabled.' };
      return;
    }
    if (!hasChatgptDirectConnection()) {
      yield { type: 'error', error: DIRECT_NOT_CONNECTED_MESSAGE, errorTransient: false };
      return;
    }
    let accessToken: string;
    try {
      ({ accessToken } = await getChatgptDirectAccessToken());
    } catch (error: unknown) {
      yield {
        type: 'error',
        error:
          error instanceof Error
            ? error.message
            : 'The ChatGPT plan connection is not signed in. Sign in from Settings.',
        errorTransient: error instanceof ChatgptDirectAuthError ? error.transient : false,
      };
      return;
    }
    const model = this.models.find((item) => item.id === request.model || item.apiModelId === request.model);
    yield* streamChatgptDirectResponses(request, {
      accessToken,
      serviceTier: resolveAdvertisedServiceTier(model?.speedTiers, request.speedTier),
      reasoningLevels: model?.reasoningLevels,
      refreshAccessToken: async () => {
        const refreshed = await getChatgptDirectAccessToken({ forceRefresh: true });
        return refreshed.accessToken;
      },
    });
  }
}
