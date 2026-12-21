import type { ProviderName } from '@koryphaios/shared';

export type LocalWebSearchMode = 'off' | 'on' | 'fallback';

/** Subscription CLI providers admitted to isolated native web research. */
export const CLI_RESEARCH_PROVIDERS = ['grok', 'claude', 'devin'] as const;
export type CliResearchProviderName = (typeof CLI_RESEARCH_PROVIDERS)[number];

export interface CliResearchProviderLookup {
  get(name: ProviderName): { isAvailable(): boolean } | undefined;
}

export interface CliResearchBoundary {
  eligible: boolean;
  nativeTools: readonly string[];
  reason: string;
}

/** A native research answer is usable only when it carries an inspectable source URL. */
export function hasResearchCitation(output: string): boolean {
  return /https?:\/\/[^\s<>()\[\]{}]+/i.test(output);
}

/** True when at least one eligible provider is currently available for isolated native research. */
export function hasAvailableCliResearchProvider(
  providers: CliResearchProviderLookup | undefined,
): boolean {
  if (!providers) return false;
  return CLI_RESEARCH_PROVIDERS.some(
    (name) => cliResearchBoundary(name).eligible && Boolean(providers.get(name)?.isAvailable()),
  );
}

/**
 * Decide whether the `web_search` tool has at least one runnable search backend.
 *
 * - `fallback` / `on`: local DuckDuckGo search is enabled, so `web_search` stays available.
 * - `off`: local search is disabled, so `web_search` stays available only while an eligible
 *   provider-native research CLI is connected.
 */
export function shouldExposeWebSearchTool(
  localWebSearch: LocalWebSearchMode | undefined,
  providers: CliResearchProviderLookup | undefined,
): boolean {
  if ((localWebSearch ?? 'fallback') !== 'off') return true;
  return hasAvailableCliResearchProvider(providers);
}

/**
 * Deny-by-default registry for subscription-backed native research.
 *
 * A provider is eligible only when its CLI has a machine-enforced tool
 * visibility allowlist. A prompt, plan mode, temporary cwd, or read-only
 * workspace is not sufficient: an unknown future native tool would otherwise
 * become a capability escape hatch.
 */
export function cliResearchBoundary(provider: ProviderName | string): CliResearchBoundary {
  switch (provider) {
    case 'grok':
      return {
        eligible: true,
        nativeTools: ['web_search', 'web_fetch'],
        reason: 'grok --tools exposes an exact built-in tool allowlist',
      };
    case 'claude':
      return {
        eligible: true,
        nativeTools: ['WebSearch', 'WebFetch'],
        reason: 'claude --tools exposes an exact built-in tool allowlist',
      };
    case 'devin':
      return {
        eligible: true,
        nativeTools: ['WebSearch', 'WebFetch', 'Browser'],
        reason: 'Devin strict agent-config controls tool visibility and permission scopes',
      };
    case 'codex':
      return {
        eligible: false,
        nativeTools: ['web_search'],
        reason: 'Codex --search enables web search but does not disable its other native tools',
      };
    case 'antigravity':
      return {
        eligible: false,
        nativeTools: [],
        reason: 'Antigravity exposes no exact native tool visibility allowlist',
      };
    case 'cursor':
      return {
        eligible: false,
        nativeTools: [],
        reason: 'Cursor exposes no exact native tool visibility allowlist',
      };
    case 'opencode':
      return {
        eligible: false,
        nativeTools: [],
        reason:
          'OpenCode ACP plan mode is an interaction posture, not a machine-enforced native tool visibility allowlist',
      };
    default:
      return {
        eligible: false,
        nativeTools: [],
        reason: 'Provider has no verified native research boundary',
      };
  }
}
