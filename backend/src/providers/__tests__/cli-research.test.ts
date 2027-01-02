import { describe, expect, it } from 'bun:test';
import type { ProviderName } from '@koryphaios/shared';
import { grokNativeWebArgs } from '../grok-build';
import { XAIProvider } from '../openai';
import {
  cliResearchBoundary,
  hasAvailableCliResearchProvider,
  hasResearchCitation,
  shouldExposeWebSearchTool,
  multiSourceResearchGuidance,
  nativeResearchTransport,
} from '../cli-research';

function providerLookup(available: readonly ProviderName[]) {
  const set = new Set<string>(available);
  return {
    get(name: ProviderName) {
      return {
        name,
        isAvailable: () => set.has(name),
        nativeResearchCapability: () =>
          cliResearchBoundary(name).eligible ? ('isolated-cli' as const) : undefined,
      };
    },
  };
}

describe('CLI native research boundary', () => {
  it('requires an inspectable HTTP source URL', () => {
    expect(hasResearchCitation('Result: https://example.com/source')).toBe(true);
    expect(hasResearchCitation('Result without a source')).toBe(false);
  });
  it('admits only CLIs with an exact native tool visibility allowlist', () => {
    expect(cliResearchBoundary('grok').eligible).toBe(true);
    expect(cliResearchBoundary('claude').eligible).toBe(true);
    expect(cliResearchBoundary('devin').eligible).toBe(true);

    for (const provider of ['codex', 'antigravity', 'cursor', 'cline']) {
      expect(cliResearchBoundary(provider).eligible).toBe(false);
      expect(cliResearchBoundary(provider).reason.length).toBeGreaterThan(0);
    }
  });

  it('does not silently admit a future provider', () => {
    expect(cliResearchBoundary('future-cli')).toEqual({
      eligible: false,
      nativeTools: [],
      reason: 'Provider has no verified native research boundary',
    });
  });

  it('detects whether any eligible CLI research provider is available', () => {
    expect(hasAvailableCliResearchProvider(undefined)).toBe(false);
    expect(hasAvailableCliResearchProvider(providerLookup([]))).toBe(false);
    expect(hasAvailableCliResearchProvider(providerLookup(['codex', 'antigravity']))).toBe(false);
    expect(hasAvailableCliResearchProvider(providerLookup(['claude']))).toBe(true);
    expect(hasAvailableCliResearchProvider(providerLookup(['devin']))).toBe(true);
    expect(hasAvailableCliResearchProvider(providerLookup(['grok']))).toBe(true);
  });

  it('requires a concrete adapter declaration, not the provider name', () => {
    expect(nativeResearchTransport({ name: 'grok', isAvailable: () => true })).toBeUndefined();
    expect(nativeResearchTransport({ name: 'xai', isAvailable: () => true })).toBeUndefined();
    const api = {
      name: 'xai' as const,
      isAvailable: () => true,
      nativeResearchCapability: (model?: string) =>
        model === 'verified' ? ('native-api' as const) : undefined,
    };
    const lookup = { get: () => api };
    expect(shouldExposeWebSearchTool('off', lookup, 'xai', 'verified')).toBe(true);
    expect(shouldExposeWebSearchTool('off', lookup, 'xai', 'unsupported')).toBe(false);
    expect(shouldExposeWebSearchTool('fallback', lookup, 'xai', 'unsupported')).toBe(true);
  });
  it('actual Grok normal argument builder has one host route and xAI adapter declares no native API search', () => {
    expect(grokNativeWebArgs(undefined)).toEqual(['--disable-web-search']);
    expect(grokNativeWebArgs('research-only')).toEqual([
      '--tools',
      'web_search,web_fetch',
      '--max-turns',
      '4',
      '--no-memory',
    ]);
    const api = new XAIProvider({ name: 'xai' });
    expect(nativeResearchTransport(api, 'grok-4.7')).toBeUndefined();
  });
  it('multi-source guidance follows availability and the preference without demanding duplicate search', () => {
    expect(multiSourceResearchGuidance(false, true)).toBe('');
    expect(multiSourceResearchGuidance(true, false)).toContain('unavailable');
    expect(multiSourceResearchGuidance(true, false)).not.toContain('use web_search');
    expect(multiSourceResearchGuidance(true, true)).toContain('3–5 different sources');
    expect(multiSourceResearchGuidance(true, true)).toContain('Do not repeat');
  });

  it('exposes web_search in off mode only when an eligible native research CLI is connected', () => {
    const none = providerLookup([]);
    const withClaude = providerLookup(['claude']);

    expect(shouldExposeWebSearchTool('fallback', none)).toBe(true);
    expect(shouldExposeWebSearchTool('on', none)).toBe(true);
    expect(shouldExposeWebSearchTool(undefined, none)).toBe(true);
    expect(shouldExposeWebSearchTool('off', none)).toBe(false);
    expect(shouldExposeWebSearchTool('off', withClaude)).toBe(true);
    expect(shouldExposeWebSearchTool('off', withClaude, 'claude')).toBe(true);
    for (const active of ['', 'codex', 'grok', 'future-cli']) {
      expect(shouldExposeWebSearchTool('off', withClaude, active)).toBe(false);
      expect(shouldExposeWebSearchTool('fallback', withClaude, active)).toBe(true);
      expect(shouldExposeWebSearchTool('on', withClaude, active)).toBe(true);
    }
  });
});
