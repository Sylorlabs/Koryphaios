/**
 * The chat model catalog as the composer's model picker presents it. One
 * builder, used by the composer and by every other surface that lets the user
 * pick a chat model (the fallback-chain editor), so both show the same models
 * with the same names.
 */

import type { FusionCatalog, ProviderInfo } from '@koryphaios/shared';
import { hasVerifiedProviderAccount, needsModelReselection } from './model-config';
import { ACP_PROVIDER_PREFIX, acpAgentLabel } from './agent-registry';
import { agentRegistryStore } from '$lib/stores/agent-registry.svelte';
import { wsStore } from '$lib/stores/websocket.svelte';
import { providersStore } from '$lib/stores/providers.svelte';
import {
  isFreebuffCatalogModelId,
  resolveModelDisplayNameFromProviders,
  type ProviderModelCatalogLike,
} from './unresolved-model-label';

export { isFreebuffCatalogModelId, resolveModelDisplayNameFromProviders };

/**
 * Format a model ID for display anywhere in the UI (billing, sidebar, settings,
 * agent activity, chat badges). Resolves via the live provider catalog so
 * Freebuff models show their display name instead of `freebuff/catalog-*`.
 */
export function formatModelDisplayName(
  modelId: string | null | undefined,
  options?: { provider?: string; displayName?: string },
): string {
  if (!modelId) return '';
  const providers: ProviderModelCatalogLike[] = [
    ...(wsStore.providers as unknown as ProviderModelCatalogLike[]),
    ...(providersStore.statusList as unknown as ProviderModelCatalogLike[]),
  ];
  return resolveModelDisplayNameFromProviders(providers, modelId, options);
}

export interface ModelPickerOption {
  label: string;
  /** `provider:modelId` — the composer's selection value. */
  value: string;
  provider: string;
  /** Bare model id inside the provider. */
  model: string;
  name: string;
  contextWindow?: number;
  supportsAttachments?: boolean;
  vision?: boolean;
  accountId?: string;
  apiModelId?: string;
  freebuckCost?: number;
  reasoningLevels?: string[];
  maxOutputTokens?: number;
  fusion?: FusionCatalog;
  /** Catalog price fields, USD per 1M tokens (see utils/model-price.ts). */
  costPerMInputTokens?: number;
  costPerMOutputTokens?: number;
  costPerMInputCached?: number;
  isGeneric?: boolean;
}

export interface ModelPickerGroup {
  provider: string;
  label: string;
  models: ModelPickerOption[];
}

const PROVIDER_LABELS: Record<string, string> = {
  openai: 'OpenAI',
  codex: 'Codex CLI',
  'codex-auth': 'Codex Auth',
  anthropic: 'Anthropic',
  claude: 'Claude Code',
  antigravity: 'Antigravity',
  google: 'Google',
  aistudio: 'Google AI Studio',
  xai: 'SpaceXSI',
  openrouter: 'OpenRouter',
  unorouter: 'UnoRouter',
  hundredmillionseek: '100MillionSeek',
  numes: 'Numes',
  ccode: 'CCode',
  coarena: 'Coarena',
  crowllm: 'CrowLLM',
  radeon: 'AMD Radeon Cloud',
  runcrate: 'Runcrate',
  infron: 'Infron',
  hydralabs: 'HydraLabs',
  tokenharbor: 'Token Harbor',
  inferhub: 'InferHub',
  orcarouter: 'OrcaRouter',
  bob: 'IBM Bob',
  apinex: 'APInex',
  gwarden: 'Gwarden AI',
  respan: 'Respan',
  vertexai: 'Vertex AI',
  copilot: 'Copilot',
  deepseek: 'DeepSeek',
  kimicode: 'Kimi Code',
  grok: 'Grok Build',
  opencode: 'OpenCode',
  beam: 'Reflection AI',
};

/** Display name of a provider as the model picker shows it. A user-registered
 *  ACP agent (`acp:<id>`) is named by its own label once the agent listing is
 *  loaded. */
export function providerDisplayLabel(provider: string): string {
  if (provider.startsWith(ACP_PROVIDER_PREFIX))
    return acpAgentLabel(provider, agentRegistryStore.agents);
  return PROVIDER_LABELS[provider] ?? provider.charAt(0).toUpperCase() + provider.slice(1);
}

type CatalogEntry = {
  id: string;
  name: string;
  contextWindow?: number;
  contextVerified?: boolean;
  supportsAttachments?: boolean;
  vision?: boolean;
  accountId?: string;
  apiModelId?: string;
  freebuckCost?: number;
  reasoningLevels?: string[];
  maxOutputTokens?: number;
  fusion?: FusionCatalog;
  costPerMInputTokens?: number;
  costPerMOutputTokens?: number;
  costPerMInputCached?: number;
  isGeneric?: boolean;
};

function isCachedOfflineProvider(p: ProviderInfo): boolean {
  const catalog = (p as unknown as { allAvailableModels?: CatalogEntry[] }).allAvailableModels;
  return (
    p.enabled &&
    !(p.adapterAvailable ?? p.authenticated) &&
    p.connectionState !== 'unavailable' &&
    Boolean(p.offlineReason) &&
    ((catalog?.length ?? 0) > 0 || p.models.length > 0)
  );
}

/** Every chat model the user enabled on a connected provider, in provider order. */
export function buildModelPickerOptions(
  providers: readonly ProviderInfo[],
  providerLabel: (provider: string) => string = providerDisplayLabel,
): ModelPickerOption[] {
  const models: ModelPickerOption[] = [];
  for (const p of providers) {
    if (!p.enabled || needsModelReselection(p)) continue;
    if (p.name === 'codex' && !hasVerifiedProviderAccount(p)) continue;
    if (!(p.adapterAvailable ?? p.authenticated) && !isCachedOfflineProvider(p)) continue;
    const enabledIds = new Set(p.models);
    const catalog = (p as unknown as { allAvailableModels?: CatalogEntry[] }).allAvailableModels;
    if (catalog && catalog.length > 0) {
      for (const m of catalog) {
        // 'cli-default' is the CLI's managed-selection policy, not a model.
        // The backend keeps it valid for existing sessions; the picker hides it.
        if (p.name === 'freebuff' && m.id === 'freebuff/cli-default') continue;
        if (
          (enabledIds.size === 0 && p.modelCatalogAuthoritative !== true) ||
          enabledIds.has(m.id)
        ) {
          models.push({
            label: `(${providerLabel(p.name)}) ${m.name}`,
            value: `${p.name}:${m.id}`,
            provider: p.name,
            model: m.id,
            name: m.name,
            supportsAttachments: m.supportsAttachments,
            vision: m.vision,
            accountId: m.accountId,
            apiModelId: m.apiModelId,
            freebuckCost: m.freebuckCost,
            reasoningLevels: m.reasoningLevels,
            maxOutputTokens: m.maxOutputTokens,
            fusion: m.fusion,
            costPerMInputTokens: m.costPerMInputTokens,
            costPerMOutputTokens: m.costPerMOutputTokens,
            costPerMInputCached: m.costPerMInputCached,
            isGeneric: m.isGeneric,
            // Verified window size kept internally for the switch-overflow
            // guard — deliberately NOT shown in the picker.
            contextWindow: m.contextVerified ? m.contextWindow : undefined,
          });
        }
      }
    } else {
      for (const m of p.models) {
        // Same "(Provider) model" labeling as the rich-catalog branch —
        // bare-id providers shouldn't render as anonymous raw strings.
        models.push({
          label: `(${providerLabel(p.name)}) ${m}`,
          value: `${p.name}:${m}`,
          provider: p.name,
          model: m,
          name: m,
        });
      }
    }
  }
  return models;
}

/** Options whose name, provider or value contains the query (case-insensitive). */
export function filterModelPickerOptions(
  options: readonly ModelPickerOption[],
  query: string,
  providerLabel: (provider: string) => string = providerDisplayLabel,
): ModelPickerOption[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return options.slice();
  return options.filter((model) =>
    `${model.name} ${providerLabel(model.provider)} ${model.provider} ${model.value}`
      .toLowerCase()
      .includes(needle),
  );
}

/** Group options by provider, keeping first-seen provider order. */
export function groupModelPickerOptions(
  options: readonly ModelPickerOption[],
  providerLabel: (provider: string) => string = providerDisplayLabel,
): ModelPickerGroup[] {
  const map = new Map<string, ModelPickerOption[]>();
  for (const model of options) {
    const bucket = map.get(model.provider);
    if (bucket) bucket.push(model);
    else map.set(model.provider, [model]);
  }
  return [...map.entries()].map(([provider, models]) => ({
    provider,
    label: providerLabel(provider),
    models,
  }));
}
