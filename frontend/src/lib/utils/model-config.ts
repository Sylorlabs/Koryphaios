import { previewPreferenceStorage } from '$lib/utils/preview-preference-storage';
import type { ProviderInfo } from '@koryphaios/shared';

function formatProviderName(provider: string): string {
  if (provider === 'openai') return 'OpenAI';
  if (provider === 'codex') return 'Codex CLI';
  if (provider === 'codex-auth') return 'Codex Auth';
  if (provider === 'omnirush') return 'Omnirush';
  if (provider === 'opencode') return 'OpenCode';
  if (provider === 'anthropic') return 'Anthropic';
  if (provider === 'google') return 'Google';
  if (provider === 'aistudio') return 'Google AI Studio';
  if (provider === 'xai') return 'SpaceXSI';
  if (provider === 'openrouter') return 'OpenRouter';
  if (provider === 'unorouter') return 'UnoRouter';
  if (provider === 'hundredmillionseek') return '100MillionSeek';
  if (provider === 'numes') return 'Numes';
  if (provider === 'ccode') return 'CCode';
  if (provider === 'coarena') return 'Coarena';
  if (provider === 'crowllm') return 'CrowLLM';
  if (provider === 'radeon') return 'AMD Radeon Cloud';
  if (provider === 'runcrate') return 'Runcrate';
  if (provider === 'infron') return 'Infron';
  if (provider === 'hydralabs') return 'HydraLabs';
  if (provider === 'tokenharbor') return 'Token Harbor';
  if (provider === 'inferhub') return 'InferHub';
  if (provider === 'orcarouter') return 'OrcaRouter';
  if (provider === 'bob') return 'IBM Bob';
  if (provider === 'apinex') return 'APInex';
  if (provider === 'gwarden') return 'Gwarden AI';
  if (provider === 'respan') return 'Respan';
  if (provider === 'vertexai') return 'Vertex AI';
  if (provider === 'copilot') return 'Copilot';
  if (provider === 'kimicode') return 'Kimi Code';
  if (provider === 'moonshot') return 'Moonshot AI / Kimi API';
  if (provider === 'beam') return 'Reflection AI';
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

export function parseProviderModelSelection(
  value?: string,
  providerNames?: Iterable<string>,
): { provider?: string; model?: string } {
  if (!value || value === 'auto') return {};
  // Custom and ACP provider keys contain a namespace and slug. Prefer an
  // exact longest-prefix match against the known provider list when available.
  if (providerNames) {
    let best: string | undefined;
    for (const name of providerNames) {
      if (!name) continue;
      if (value === name || value.startsWith(`${name}:`)) {
        if (!best || name.length > best.length) best = name;
      }
    }
    if (best) {
      const rest = value.slice(best.length + 1);
      return rest ? { provider: best, model: rest } : {};
    }
  }
  // A registered provider's slug has no colons, so the model starts after
  // the second colon even before the provider list has loaded.
  const namespace = value.startsWith('custom:')
    ? 'custom:'
    : value.startsWith('acp:')
      ? 'acp:'
      : '';
  if (namespace) {
    const separator = value.indexOf(':', namespace.length);
    if (separator === -1) return {};
    const model = value.slice(separator + 1);
    return model ? { provider: value.slice(0, separator), model } : {};
  }
  const separator = value.indexOf(':');
  if (separator === -1) return {};
  return {
    provider: value.slice(0, separator),
    model: value.slice(separator + 1),
  };
}

export const ACCOUNT_STORAGE_KEY = 'koryphaios-selected-accounts';
export function loadStoredAccounts(): Record<string, string> {
  const storage = previewPreferenceStorage();
  if (!storage) return {};
  try {
    const parsed = JSON.parse(storage.getItem(ACCOUNT_STORAGE_KEY) || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.fromEntries(
        Object.entries(parsed).filter(
          (entry): entry is [string, string] =>
            typeof entry[0] === 'string' && typeof entry[1] === 'string' && entry[1].length > 0,
        ),
      );
    }
  } catch {
    /* ignore corrupt storage */
  }
  return {};
}

/** Keep a saved account pinned even if the backend now advertises another
 * account's catalog. A stale pin must be explicitly replaced in the picker. */
export function resolveComposerAccount(
  providers: ProviderInfo[],
  value?: string,
  picked?: string,
  chatOwned = false,
): { accountId?: string; warning: string | null } {
  const { provider } = parseProviderModelSelection(
    value,
    providers.map((item) => item.name),
  );
  if (!provider) return { warning: null };
  const status = providers.find((item) => item.name === provider);
  const accountId = picked ?? (chatOwned ? undefined : status?.activeAccountId);
  if (!accountId) {
    return { warning: status?.accounts?.length ? 'Choose an account in the model picker.' : null };
  }
  const account = status?.accounts?.find((entry) => entry.id === accountId);
  if (!account && (status?.accounts || accountId !== status?.activeAccountId)) {
    return {
      accountId,
      warning:
        'The selected provider account is unavailable. Choose another account in the model picker or reconnect it in Settings.',
    };
  }
  if (account?.health === 'expired') {
    return {
      accountId,
      warning: 'The selected provider account has expired. Reconnect it in Settings.',
    };
  }
  if (!chatOwned && accountId !== status?.activeAccountId) {
    return {
      accountId,
      warning: 'Select your account again in the model picker to load its available models.',
    };
  }
  return { accountId, warning: null };
}

export function canAttemptProvider(provider: ProviderInfo): boolean {
  return (
    provider.enabled &&
    (provider.adapterAvailable ?? provider.authenticated) &&
    provider.connectionState !== 'unavailable'
  );
}

/** Discovery alone does not prove the active account can serve its catalog. */
export function hasVerifiedProviderAccount(provider: ProviderInfo): boolean {
  const active = provider.accounts?.find((account) => account.id === provider.activeAccountId);
  return (
    active?.health !== 'expired' &&
    (provider.connectionState === 'verified' ||
      (provider.connectionState === undefined && provider.authenticated))
  );
}

/** An explicit list with no remaining matches must not be interpreted as
 * an unfiltered legacy projection, even on non-authoritative providers. */
export function needsModelReselection(provider: ProviderInfo): boolean {
  return (
    !!provider.selectedModels?.length &&
    !provider.models?.length &&
    !!provider.allAvailableModels?.length
  );
}

/**
 * A manual selection is valid only while the provider reports that exact model
 * as enabled.  Keep this separate from Auto: Auto is resolved by the backend,
 * while a manual choice must never silently point at a disabled model.
 */
export function isEnabledModelSelection(providers: ProviderInfo[], value?: string): boolean {
  const { provider, model } = parseProviderModelSelection(
    value,
    providers.map((item) => item.name),
  );
  if (!provider || !model) return false;
  const selectedProvider = providers.find((item) => item.name === provider);
  if (!selectedProvider || !canAttemptProvider(selectedProvider)) return false;
  if (selectedProvider.name === 'codex' && !hasVerifiedProviderAccount(selectedProvider))
    return false;
  if (needsModelReselection(selectedProvider)) return false;
  if (selectedProvider.models.includes(model)) return true;
  // Superseded ids stay selectable when the catalog records them as aliases:
  // a chat saved on a collapsed id (e.g. a legacy Devin `fusion-…` pairing
  // slug) resolves to the current model rather than "no longer available".
  const catalog = (
    selectedProvider as { allAvailableModels?: Array<{ id: string; aliases?: string[] }> }
  ).allAvailableModels;
  const resolved = catalog?.find((m) => m.id === model || m.aliases?.includes(model));
  if (!resolved) {
    // An unproven catalog is not a stale selection. A provider whose discovery
    // is still loading, or whose last read failed, cannot prove the model gone —
    // refusing here blocked every send over one transient account-catalog
    // failure. The backend re-probes at admission and owns the verdict.
    if (
      (selectedProvider.models?.length ?? 0) === 0 &&
      selectedProvider.modelCatalogAuthoritative !== true
    )
      return true;
    return false;
  }
  // Legacy unfiltered projections can omit enabled IDs.
  return (
    (selectedProvider.models.length === 0 && selectedProvider.modelCatalogAuthoritative !== true) ||
    selectedProvider.models.includes(resolved.id)
  );
}

export function getModelConfigurationWarning(
  providers: ProviderInfo[],
  preferredModel?: string,
): string | null {
  const configuredProviders = providers.filter(canAttemptProvider);
  if (configuredProviders.length === 0) {
    return 'No provider is configured. Open Settings → Providers and configure one before chatting.';
  }

  const { provider, model } = parseProviderModelSelection(
    preferredModel,
    providers.map((item) => item.name),
  );
  if (provider && model) {
    const selectedProvider = providers.find((item) => item.name === provider);
    if (selectedProvider?.enabled && selectedProvider.offlineReason) {
      return selectedProvider.offlineReason;
    }
    if (selectedProvider?.enabled && needsModelReselection(selectedProvider)) {
      return `Your selected ${formatProviderName(provider)} models are unavailable. Choose replacements in Settings → Providers → Manage Models.`;
    }
    // A provider whose catalog could not be read (or is still loading) has not
    // proven this selection stale, and counting its zero models as "none
    // enabled" would be equally untrue. Say nothing here; the backend re-probes
    // at admission and reports the real reason.
    if (
      selectedProvider &&
      canAttemptProvider(selectedProvider) &&
      (selectedProvider.models?.length ?? 0) === 0 &&
      selectedProvider.modelCatalogAuthoritative !== true
    )
      return null;
    if (
      provider === 'codex' &&
      selectedProvider?.enabled &&
      !hasVerifiedProviderAccount(selectedProvider)
    ) {
      return 'Verify the Codex CLI account to load its available models.';
    }
    if (!isEnabledModelSelection(providers, preferredModel)) {
      return `${model} is no longer available for ${formatProviderName(provider)}. Select another model in the composer.`;
    }
  }

  const enabledModelCount = configuredProviders.reduce(
    (count, current) => count + current.models.length,
    0,
  );
  if (enabledModelCount === 0) {
    return 'No models are enabled for your configured providers. Open Settings -> Manage Models and enable at least one model.';
  }

  return null;
}
