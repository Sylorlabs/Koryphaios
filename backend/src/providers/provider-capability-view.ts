import {
  PROVIDER_MANIFEST,
  type ProviderConfig,
  type ProviderCapabilityView,
} from '@koryphaios/shared';
import { getContext } from '../context';
import { ConflictError, ValidationError } from '../errors/types';
import { capabilityScope, emptyCapabilityCatalog } from './model-capability-catalog';
import { dedicatedModelCatalog } from './dedicated-model-catalog';
import { getDeepgramCatalog } from './deepgram-model-catalog';
import { assemblyAiVoiceContract } from '../voice/voice-service';

function configured(config: ProviderConfig | undefined): boolean {
  if (!config || config.disabled) return false;
  return Boolean(
    config.apiKey?.trim() ||
    config.authToken?.trim() ||
    ((config.custom || ['local', 'ollama', 'llamacpp', 'lmstudio'].includes(config.name)) &&
      config.baseUrl?.trim()),
  );
}

/** Read-only metadata projection. No generation, verification probe, or
 * user credential is returned. Static contracts remain separate from
 * provider-published models and from paid model entitlement. */
export async function providerCapabilityView(
  provider: string,
  expectedAccountId?: string,
): Promise<ProviderCapabilityView> {
  const registry = getContext().providers;
  const config = registry.getConfigs()[provider];
  if (!config && !PROVIDER_MANIFEST.some((entry) => entry.name === provider))
    throw new ValidationError('Unknown provider.');
  if (expectedAccountId !== undefined && config?.activeAccountId !== expectedAccountId)
    throw new ConflictError('The provider account changed. Reopen model capabilities.');
  const identity = config ? capabilityScope(config) : undefined;
  const result: ProviderCapabilityView = {
    provider,
    ...(config?.activeAccountId ? { accountId: config.activeAccountId } : {}),
    configured: configured(config),
    entitlement: 'unverified',
    evidence: 'unknown',
    catalog: emptyCapabilityCatalog('not-integrated'),
    services: [],
  };
  if (provider === 'github-models') {
    result.catalog = emptyCapabilityCatalog('unavailable');
    return result;
  }
  const dedicated = dedicatedModelCatalog(provider);
  if (dedicated) {
    result.catalog = dedicated.catalog;
    result.services = dedicated.services;
    result.evidence = 'adapter-contract';
  } else if (provider === 'assemblyai') {
    result.catalog = assemblyAiVoiceContract();
    result.evidence = 'adapter-contract';
  } else if (provider === 'deepgram') {
    result.evidence = 'public-metadata';
    if (config && configured(config)) result.catalog = await getDeepgramCatalog(config);
    else result.catalog = emptyCapabilityCatalog('unavailable');
  } else if (config) {
    const adapter = registry.get(config.name);
    if (adapter?.getModelCapabilityCatalog) {
      try {
        result.catalog = adapter.getModelCapabilityCatalog(config);
        result.evidence =
          result.catalog.state === 'not-integrated' &&
          result.catalog.models.every(model => model.source === 'user-declared')
            ? 'unknown'
            : provider === 'openrouter' || provider === 'cline' ? 'public-metadata' : 'provider-metadata';
      } catch {
        result.catalog = emptyCapabilityCatalog('unavailable');
      }
    }
  }
  const current = registry.getConfigs()[provider];
  if ((current ? capabilityScope(current) : undefined) !== identity)
    throw new ConflictError('The provider account or endpoint changed. Reopen model capabilities.');
  return result;
}
