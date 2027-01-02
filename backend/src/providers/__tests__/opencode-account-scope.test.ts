import { describe, expect, it } from 'bun:test';
import type { ModelDef } from '@koryphaios/shared';
import { exactScopedModel, explicitlyZeroCatalogRates, resolveOpenCodeScope } from '../opencode-account-scope';

const defaultHome = '/synthetic/default';
const mkAccount = (id: string, home: string) => ({
  id, provider: 'opencode', source: 'cli-managed' as const,
  profileDir: home, configDir: home + '/.local/share/opencode', commandArgs: [],
});
const model = (id: string) => ({ id, apiModelId: id } as ModelDef);
describe('OpenCode account scope (pure synthetic; never launches CLI)', () => {
  it('separates default and each managed profile, including same ID relocated', () => {
    const a = resolveOpenCodeScope(defaultHome, 'a', mkAccount('a', '/synthetic/a'));
    const b = resolveOpenCodeScope(defaultHome, 'b', mkAccount('b', '/synthetic/b'));
    const relocated = resolveOpenCodeScope(defaultHome, 'a', mkAccount('a', '/synthetic/new'));
    const fallback = resolveOpenCodeScope(defaultHome, undefined, null);
    expect(new Set([a?.cacheKey, b?.cacheKey, relocated?.cacheKey, fallback?.cacheKey]).size).toBe(4);
    expect(a?.home).toBe('/synthetic/a');
    expect(fallback?.home).toBe(defaultHome);
  });
  it('refuses missing, wrong provider, wrong ID and unrepresentable profile', () => {
    expect(resolveOpenCodeScope(defaultHome, 'a', null)).toBeNull();
    expect(resolveOpenCodeScope(defaultHome, 'a', mkAccount('b', '/synthetic/b'))).toBeNull();
    expect(resolveOpenCodeScope(defaultHome, 'a', {...mkAccount('a','/synthetic/a'), provider:'other'})).toBeNull();
    expect(resolveOpenCodeScope(defaultHome, 'a', {...mkAccount('a','/synthetic/a'), configDir:'/synthetic/a'})).toBeNull();
    expect(resolveOpenCodeScope(defaultHome, 'a', {...mkAccount('a','/synthetic/a'), source:'cli-autodetect'})).toBeNull();
    expect(resolveOpenCodeScope(defaultHome, 'a', {...mkAccount('a','/synthetic/a'), commandOverride:'/synthetic/custom'})).toBeNull();
    expect(resolveOpenCodeScope(defaultHome, 'a', {...mkAccount('a','/synthetic/a'), envOverrides:{XDG_DATA_HOME:'/other'}})).toBeNull();
    expect(resolveOpenCodeScope(defaultHome, 'a', {...mkAccount('a','/synthetic/a'), commandArgs:['--synthetic-config']})).toBeNull();
  });
  it('permits exact default auto-detected identity, not a different profile', () => {
    expect(resolveOpenCodeScope(defaultHome, 'auto', {
      ...mkAccount('auto', defaultHome), source:'cli-autodetect',
      profileDir: defaultHome + '/.local/share/opencode',
    })?.home).toBe(defaultHome);
  });
  it('requires a unique exact catalog identity', () => {
    const a = model('upstream-a/neutral'); const b = model('upstream-b/neutral');
    expect(exactScopedModel([a], a.id)).toBe(a);
    expect(exactScopedModel([b], a.id)).toBeUndefined();
    expect(exactScopedModel([a,b], 'neutral')).toBeUndefined();
    expect(exactScopedModel([a,a], a.id)).toBeUndefined();
  });
  it('keeps absent, partial, positive, NaN and negative rates distinct from explicitly zero', () => {
    expect(explicitlyZeroCatalogRates({})).toBe(false);
    expect(explicitlyZeroCatalogRates({ costPerMInputTokens:0 })).toBe(false);
    expect(explicitlyZeroCatalogRates({ costPerMOutputTokens:0 })).toBe(false);
    expect(explicitlyZeroCatalogRates({ costPerMInputTokens:0, costPerMOutputTokens:1 })).toBe(false);
    expect(explicitlyZeroCatalogRates({ costPerMInputTokens:NaN, costPerMOutputTokens:0 })).toBe(false);
    expect(explicitlyZeroCatalogRates({ costPerMInputTokens:-1, costPerMOutputTokens:0 })).toBe(false);
    expect(explicitlyZeroCatalogRates({ costPerMInputTokens:0, costPerMOutputTokens:0 })).toBe(true);
  });
});
