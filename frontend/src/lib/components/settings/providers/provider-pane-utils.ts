/**
 * Pure and store-backed helpers shared by the Providers settings pane
 * components (search/category plumbing, deployment badges, credential field
 * rules, context-window tiers, and CLI-account helpers).
 *
 * These were extracted from `SettingsDrawer.svelte` so the provider feature
 * can decompose into focused components without duplicating logic.
 */

import {
  providerCapabilityKinds,
  type ProviderCapabilityKind,
  type ProviderInfo,
} from '@koryphaios/shared';
import { cliLoginProviders, providersStore } from '$lib/stores/providers.svelte';
import { CONTEXT_WINDOW_LADDER, formatContextWindowOption } from '$lib/utils/context-window';

/**
 * Where a non-chat provider is actually used. These providers have no
 * chat-completions endpoint, so the badge tells the user which surface the
 * credential will power instead of leaving them wondering why no models appear.
 */
export const CAPABILITY_SURFACE_LABELS: Partial<Record<ProviderCapabilityKind, string>> = {
  image: 'Images',
  video: 'Video',
  audio: 'Voice',
  embedding: 'Embeddings',
  rerank: 'Rerank',
  memory: 'Memory',
};

export function capabilityKinds(providerKey: string): ProviderCapabilityKind[] {
  return providerCapabilityKinds(providerKey);
}

// Roughly the height of a screenful of provider rows, so the placeholder
// block occupies about as much space as the catalog that replaces it.
export const PROVIDER_SKELETON_ROWS = Array.from({ length: 8 }, (_, index) => index);

export type ProviderCategory =
  'all' | 'ready' | 'off' | 'auth' | 'desktop' | 'subscriptions' | 'api' | 'local' | 'custom' | 'acp';

export const PROVIDER_CATEGORIES: Array<{ id: ProviderCategory; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'ready', label: 'Connected' },
  { id: 'off', label: 'Off' },
  { id: 'auth', label: 'Auth' },
  { id: 'desktop', label: 'Desktop' },
  { id: 'subscriptions', label: 'CLI subscriptions' },
  { id: 'api', label: 'API' },
  { id: 'local', label: 'Local' },
  { id: 'custom', label: 'Custom API' },
  { id: 'acp', label: 'ACP' },
];

const LOCAL_PROVIDER_KEYS = new Set(['local', 'ollama', 'lmstudio', 'llamacpp']);
const AUTH_PROVIDER_KEYS = new Set(['codex-auth']);
const DESKTOP_APP_PROVIDER_KEYS = new Set(['workbuddy-desktop', 'deepai-code']);
export const isDesktopAppProvider = (providerKey: string): boolean =>
  DESKTOP_APP_PROVIDER_KEYS.has(providerKey);
// Categorization is based on the provider being used, not incidental CLI
// detection. For example, installing `claude` must not reclassify the
// direct `anthropic` API provider as a subscription.
const CLI_SUBSCRIPTION_PROVIDER_KEYS = cliLoginProviders;
const LOCAL_ENDPOINT_PROVIDER_KEYS = new Set(['local', 'ollama', 'lmstudio', 'llamacpp']);
export const isCliExecutionProvider = (providerKey: string): boolean =>
  CLI_SUBSCRIPTION_PROVIDER_KEYS.has(providerKey) && !LOCAL_ENDPOINT_PROVIDER_KEYS.has(providerKey);
export const providerCategoryFor = (provider: {
  key: string;
}): Exclude<ProviderCategory, 'all' | 'ready' | 'off'> => {
  if (LOCAL_PROVIDER_KEYS.has(provider.key)) return 'local';
  if (provider.key.startsWith('acp:')) return 'acp';
  if (provider.key.startsWith('custom:')) return 'custom';
  if (AUTH_PROVIDER_KEYS.has(provider.key)) return 'auth';
  if (DESKTOP_APP_PROVIDER_KEYS.has(provider.key)) return 'desktop';
  if (CLI_SUBSCRIPTION_PROVIDER_KEYS.has(provider.key)) {
    return 'subscriptions';
  }
  return 'api';
};

export function deploymentLabel(
  deployment: 'cloud' | 'api' | 'local' | 'hybrid' | undefined | null,
  providerKey: string,
): string | null {
  if (providerKey.startsWith('acp:')) return 'ACP agent';
  if (AUTH_PROVIDER_KEYS.has(providerKey)) return 'Codex Auth';
  if (isDesktopAppProvider(providerKey)) return 'Desktop';
  if (deployment === 'cloud') return 'Cloud agent';
  if (deployment === 'hybrid') return 'Cloud + local';
  if (deployment === 'local') return isCliExecutionProvider(providerKey) ? 'CLI' : 'Local endpoint';
  return null;
}

export function deploymentDescription(
  deployment: 'cloud' | 'api' | 'local' | 'hybrid' | undefined | null,
  providerKey: string,
): string | null {
  if (providerKey.startsWith('acp:')) return 'Agent Client Protocol · managed in ACP agents';
  if (AUTH_PROVIDER_KEYS.has(providerKey)) return 'ChatGPT plan sign-in · direct Responses API';
  if (isDesktopAppProvider(providerKey)) return null;
  if (deployment === 'cloud') {
    return 'Cloud agent · sync via git pull / gh pr checkout';
  }
  if (deployment === 'hybrid') {
    return 'Cloud sandboxes or a local agent · chosen per thread';
  }
  if (deployment === 'local') {
    return isCliExecutionProvider(providerKey) ? null : 'Local endpoint';
  }
  return null;
}

export function showTokenInput(
  name: string,
  caps: ReturnType<typeof providersStore.getProviderCaps>,
): boolean {
  if (providersStore.usesLocalCliConnection(name) || providersStore.usesBrowserAuth(name))
    return false;
  return caps.supportsAuthToken;
}

export const isBedrock = (name: string): boolean => name === 'bedrock';
// Notion credentials are Personal Access Tokens (ntn_…), not API keys.
export const isNotion = (name: string): boolean => name === 'notion';

export function providerCredentialPlaceholder(
  name: string,
  label: string,
  kind: 'apiKey' | 'authToken',
): string {
  if (name === 'bedrock') {
    return kind === 'apiKey' ? 'e.g. AKIAIOSFODNN7EXAMPLE' : 'e.g. wJalrXUtnFEMI/K7MDENG/…';
  }
  if (name === 'notion') return 'e.g. ntn_a1b2c3d4…';
  if (kind === 'authToken') {
    return providersStore.tokenPlaceholders[name]
      ? `e.g. ${providersStore.tokenPlaceholders[name]}`
      : `e.g. a1b2c3d4e5f6… (${label} token)`;
  }
  return providersStore.apiKeyPlaceholders[name]
    ? `e.g. ${providersStore.apiKeyPlaceholders[name]}`
    : `e.g. a1b2c3d4e5f6… (${label} API key)`;
}

// ─── AWS system-credential banner (Bedrock) ─────────────────────────────
// The backend scans for credential *sources* on the machine (env vars,
// ~/.aws/credentials, ~/.aws/config) and reports only where they live.
// Users can Connect (use the machine's AWS login) or Ignore (dismiss).
export function awsBannerDismissed(name: string, ignoredScans: Record<string, string>): boolean {
  const scan = providersStore.awsCredentialScans[name];
  if (!scan?.detected) return true;
  return ignoredScans[name] === scan.description;
}

export function bedrocksInputsVisible(name: string): boolean {
  return (
    isBedrock(name) &&
    !providersStore.usesLocalCliConnection(name) &&
    !providersStore.usesBrowserAuth(name)
  );
}

// "Name: Value" per line; malformed lines are skipped, case-insensitive
// duplicate names resolve last-wins. Empty input means no headers.
export function parseCustomHeaders(raw: string): Record<string, string> | undefined {
  const parsed = new Map<string, { name: string; value: string }>();
  for (const line of raw.split('\n')) {
    const text = line.trim();
    const colon = text.indexOf(':');
    if (colon <= 0) continue;
    const name = text.slice(0, colon).trim();
    if (!/^[a-zA-Z0-9!#$%&'*+\-.^_`|~]+$/.test(name)) continue;
    parsed.set(name.toLowerCase(), { name, value: text.slice(colon + 1).trim() });
  }
  if (parsed.size === 0) return undefined;
  return Object.fromEntries([...parsed.values()].map(({ name, value }) => [name, value]));
}

// The CodeBuddy CLI and WorkBuddy Desktop catalogs publish their own
// selectable context tiers. The vendor defaults to a smaller tier (e.g.
// 300K on a 1M model), so Koryphaios pins the maximum unless the user (or
// the backend through the same provider API) chooses another value.
export type ProviderSelectorTarget = ProviderInfo & { emptyMessage?: string };

export function contextWindowOptionsFor(status: ProviderInfo | null | undefined): number[] {
  const options = status?.contextWindowOptions;
  return Array.isArray(options)
    ? options.filter(
        (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0,
      )
    : [];
}

export function contextWindowValueFor(status: ProviderInfo | null | undefined): string {
  const options = contextWindowOptionsFor(status);
  if (options.length < 2) return '';
  const maximum = options[options.length - 1];
  const configured = status?.contextWindow;
  return String(
    typeof configured === 'number' && options.includes(configured) ? configured : maximum,
  );
}

export function contextWindowSelectOptions(status: ProviderInfo | null | undefined) {
  const options = contextWindowOptionsFor(status);
  const maximum = options[options.length - 1];
  return options.map((tokens) => ({
    value: String(tokens),
    label: formatContextWindowOption(tokens),
    description:
      tokens === maximum
        ? 'Maximum tier (Koryphaios default)'
        : `${formatContextWindowOption(tokens)} token session budget`,
  }));
}

export interface ProviderContextWindowRange {
  min: number;
  max: number;
  step?: number;
  description?: string;
}

/** Providers that accept a free-form context-window override advertise the
 *  valid token bounds. Providers with discrete vendor tiers use
 *  `contextWindowOptionsFor` instead. */
export function contextWindowRangeFor(
  status: ProviderInfo | null | undefined,
): ProviderContextWindowRange | null {
  const range = status?.contextWindowRange;
  if (!range || typeof range !== 'object') return null;
  const raw = range as unknown as Record<string, unknown>;
  const { min, max } = raw;
  if (typeof min !== 'number' || !Number.isSafeInteger(min) || min <= 0) return null;
  if (typeof max !== 'number' || !Number.isSafeInteger(max) || max < min) return null;
  const step = raw.step;
  const description = raw.description;
  return {
    min,
    max,
    ...(typeof step === 'number' && Number.isSafeInteger(step) && step > 0 ? { step } : {}),
    ...(typeof description === 'string' && description ? { description } : {}),
  };
}

export function contextWindowRangeValueFor(status: ProviderInfo | null | undefined): string {
  const configured = status?.contextWindow;
  return typeof configured === 'number' && Number.isSafeInteger(configured) && configured > 0
    ? String(configured)
    : '';
}

export function contextWindowRangeSelectOptions(status: ProviderInfo | null | undefined) {
  const range = contextWindowRangeFor(status);
  if (!range) return [];
  const values = new Set<number>();
  for (const tokens of CONTEXT_WINDOW_LADDER) {
    if (tokens >= range.min && tokens <= range.max) values.add(tokens);
  }
  values.add(range.max);
  const configured = status?.contextWindow;
  if (typeof configured === 'number' && Number.isSafeInteger(configured) && configured > 0) {
    values.add(configured);
  }
  const sorted = [...values].sort((a, b) => a - b);
  return [
    {
      value: '',
      label: 'Provider default',
      description: range.description ?? 'Use each model\u2019s own built-in context window.',
    },
    ...sorted.map((tokens) => ({
      value: String(tokens),
      label: formatContextWindowOption(tokens),
      description: `${formatContextWindowOption(tokens)} token context window`,
    })),
  ];
}

export function modelSelectorTarget(status: ProviderInfo): ProviderSelectorTarget {
  const accounts = providersStore
    .getProviderAccounts(status.name)
    .filter((account) => account.source === 'cli-autodetect' || account.source === 'cli-managed');
  if (accounts.length < 2) return status;
  const fallback = providersStore.fallbackOrders[status.name];
  if (fallback === undefined) return status;
  const enabledAccounts = new Set(fallback);
  const models = (status.allAvailableModels ?? []).filter(
    (model) => !model.accountId || enabledAccounts.has(model.accountId),
  );
  return {
    ...status,
    allAvailableModels: models,
    // Keep configured IDs for the dialog to distinguish revoked choices
    // from the empty preference that explicitly enables the full catalog.
    selectedModels: status.selectedModels ?? [],
    emptyMessage:
      enabledAccounts.size === 0
        ? 'Turn on an account to manage models.'
        : 'The enabled accounts did not report any models.',
  };
}

export function isAccountSelected(provider: string, accountId: string): boolean {
  return (
    providersStore.accountSelectionConfigured[provider] !== true ||
    (providersStore.fallbackOrders[provider] ?? []).includes(accountId)
  );
}

export function getCliProfileAccounts(provider: string) {
  return providersStore
    .getProviderAccounts(provider)
    .filter((account) => account.source === 'cli-autodetect' || account.source === 'cli-managed');
}

export function hasMultipleCliProfiles(provider: string): boolean {
  return getCliProfileAccounts(provider).length > 1;
}

export function providerIconMenuId(providerKey: string): string {
  return `provider-icon-menu-${providerKey.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
}
