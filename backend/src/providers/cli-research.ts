import type { ProviderName } from '@koryphaios/shared';
import type { Provider } from './types';

export type LocalWebSearchMode = 'off' | 'on' | 'fallback';

/** Subscription CLI providers admitted to isolated native web research. */
export const CLI_RESEARCH_PROVIDERS = ['grok', 'claude', 'devin'] as const;
export type CliResearchProviderName = (typeof CLI_RESEARCH_PROVIDERS)[number];

export function isCliResearchProvider(name: string | undefined): name is CliResearchProviderName {
  return CLI_RESEARCH_PROVIDERS.some(
    (candidate) => candidate === name && cliResearchBoundary(candidate).eligible,
  );
}

type ResearchAdapter = Pick<Provider, 'name' | 'isAvailable' | 'nativeResearchCapability'> & {
  config?: Pick<Provider['config'], 'disabled'>;
};
export interface CliResearchProviderLookup {
  get(name: ProviderName): ResearchAdapter | undefined;
  getAvailable?(): ResearchAdapter[];
}
/** CLI requires both the implementation contract and its known enforced tool
 * boundary; API requires an explicit implementation of the server-native
 * search protocol. An ordinary OpenAI-compatible Grok endpoint has neither. */
export function nativeResearchTransport(provider: ResearchAdapter | undefined, model?: string) {
  if (!provider || provider.config?.disabled) return undefined;
  let transport: ReturnType<NonNullable<Provider['nativeResearchCapability']>>;
  try {
    transport = provider.nativeResearchCapability?.(model);
  } catch {
    return undefined;
  }
  if (transport === 'isolated-cli' && isCliResearchProvider(provider.name)) return transport;
  if (transport === 'native-api') return transport;
  return undefined;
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

/** Inventory only; the actual turn must pin a concrete provider/model/account. */
export function hasAvailableCliResearchProvider(
  providers: CliResearchProviderLookup | undefined,
): boolean {
  if (!providers) return false;
  const candidates =
    providers.getAvailable?.() ??
    CLI_RESEARCH_PROVIDERS.map((name) => providers.get(name)).filter(
      (p): p is ResearchAdapter => !!p,
    );
  return candidates.some((p) => Boolean(nativeResearchTransport(p)) && p.isAvailable());
}
/** Off exposes only a known native backend; On/Fallback use the host local
 * search if no verified native adapter is available. No provider switching. */
export function shouldExposeWebSearchTool(
  localWebSearch: LocalWebSearchMode | undefined,
  providers: CliResearchProviderLookup | undefined,
  activeProvider?: string,
  activeModel?: string,
): boolean {
  if ((localWebSearch ?? 'fallback') !== 'off') return true;
  if (activeProvider === undefined) return hasAvailableCliResearchProvider(providers);
  if (!activeProvider.trim()) return false;
  const provider = providers?.get(activeProvider as ProviderName);
  return (
    provider?.name === activeProvider &&
    Boolean(nativeResearchTransport(provider, activeModel)) &&
    provider.isAvailable()
  );
}

/** Advisory multi-source instruction, never an unconditional second search.
 * Local=off and unavailable native search must not tell the agent to use an
 * absent tool or invent evidence. */
export function multiSourceResearchGuidance(enabled: boolean, searchAvailable: boolean): string {
  if (!enabled) return '';
  if (!searchAvailable)
    return '\n\n• DEEP RESEARCH: Web search is unavailable in this turn. Do not claim external verification; identify the evidence you could not check.';
  return '\n\n• DEEP RESEARCH: For complex research, use web_search for distinct perspectives and read 3–5 different sources when available. Identify agreement and contradictions. Do not repeat a successful search merely to change providers, and disclose missing evidence.';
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
