// The first-party GitHub Models service retired July 30, 2026.
// https://docs.github.com/en/github-models
// The identity is retained for historical settings and direct callers, but no
// discovery, SDK client, authentication or inference transport remains.
import { providerSupport, type ModelDef, type ProviderConfig } from '@koryphaios/shared';
import type { Provider, ProviderEvent, StreamRequest } from './types';
import { emptyCapabilityCatalog, type ModelCapabilityCatalog } from './model-capability-catalog';

// Historical endpoint constants retained for fixture and old receipt identity.
export const GITHUB_MODELS_INFERENCE_BASE = 'https://models.github.ai/inference';
export const GITHUB_MODELS_CATALOG_URL = 'https://models.github.ai/catalog/models';
export const GITHUB_MODELS_API_VERSION = '2022-11-28';

export class GitHubModelsProvider implements Provider {
  readonly name = 'github-models' as const;
  constructor(readonly config: ProviderConfig) {}
  isAvailable(): boolean { return false; }
  listModels(): ModelDef[] { return []; }
  refreshModels(): Promise<void> { return Promise.resolve(); }
  getModelCapabilityCatalog(_expected: ProviderConfig): ModelCapabilityCatalog {
    return emptyCapabilityCatalog('unavailable');
  }
  getModelDiscoveryError(): string { return providerSupport(this.name).note; }
  async *streamResponse(_request: StreamRequest): AsyncGenerator<ProviderEvent> {
    yield { type: 'error', error: providerSupport(this.name).note };
  }
}
