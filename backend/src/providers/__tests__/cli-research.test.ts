import { describe, expect, it } from 'bun:test';
import type { ProviderName } from '@koryphaios/shared';
import {
  cliResearchBoundary,
  hasAvailableCliResearchProvider,
  hasResearchCitation,
  shouldExposeWebSearchTool,
} from '../cli-research';

function providerLookup(available: readonly ProviderName[]) {
  const set = new Set<string>(available);
  return {
    get(name: ProviderName) {
      return { isAvailable: () => set.has(name) };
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

  it('exposes web_search in off mode only when an eligible native research CLI is connected', () => {
    const none = providerLookup([]);
    const withClaude = providerLookup(['claude']);

    expect(shouldExposeWebSearchTool('fallback', none)).toBe(true);
    expect(shouldExposeWebSearchTool('on', none)).toBe(true);
    expect(shouldExposeWebSearchTool(undefined, none)).toBe(true);
    expect(shouldExposeWebSearchTool('off', none)).toBe(false);
    expect(shouldExposeWebSearchTool('off', withClaude)).toBe(true);
  });
});
