import { describe, expect, test } from 'bun:test';
import type { UserCredential } from '../../../services';
import { configuredAccounts, summarizeProviderBalances, withDetectedCliAccounts } from '../billing';

function credential(overrides: Partial<UserCredential>): UserCredential {
  return {
    id: 'credential-1',
    userId: 'local-user',
    provider: 'codex',
    encryptedValue: 'redacted',
    type: 'authToken',
    isActive: true,
    createdAt: 100,
    ...overrides,
  };
}

describe('billing configured accounts', () => {
  test('groups multiple credential fields into one labeled subscription account', () => {
    const metadata = JSON.stringify({ accountId: 'account-1', label: 'Work Codex' });
    const accounts = configuredAccounts([
      credential({ id: 'token', metadata, lastUsedAt: 250 }),
      credential({ id: 'endpoint', type: 'baseUrl', metadata, createdAt: 50 }),
    ]);

    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      id: 'account-1',
      provider: 'codex',
      label: 'Work Codex',
      subscription: true,
      usageAttribution: 'provider',
      createdAt: 50,
      lastUsedAt: 250,
    });
    expect(accounts[0]?.credentialTypes).toEqual(['authToken', 'baseUrl']);
  });

  test('keeps accounts separate and excludes inactive credentials', () => {
    const accounts = configuredAccounts([
      credential({ id: 'one', provider: 'openai', type: 'apiKey' }),
      credential({ id: 'two', provider: 'openai', type: 'apiKey' }),
      credential({ id: 'gone', provider: 'claude', isActive: false }),
    ]);

    expect(accounts).toHaveLength(2);
    expect(accounts.every((account) => account.provider === 'openai')).toBe(true);
    expect(accounts.every((account) => account.subscription === false)).toBe(true);
  });

  test('shows autodetected CLI profiles only when multiple identities make them relevant', () => {
    const detected = (id: string, email: string) => ({
      id,
      provider: 'codex',
      label: email,
      email,
      plan: 'plus',
      profileDir: `/tmp/${id}`,
      authFile: `/tmp/${id}/auth.json`,
      command: 'codex',
      commandArgs: [],
      health: 'ready' as const,
      expiresAt: Date.now() + 1000,
      source: 'cli-autodetect' as const,
    });
    expect(withDetectedCliAccounts([], [detected('one', 'one@example.com')])).toEqual([]);
    const accounts = withDetectedCliAccounts([], [
      detected('one', 'one@example.com'),
      detected('two', 'two@example.com'),
    ]);
    expect(accounts).toHaveLength(2);
    expect(accounts.map((account) => account.email)).toEqual(['one@example.com', 'two@example.com']);
    expect(accounts.every((account) => account.credentialTypes[0] === 'cliProfile')).toBe(true);
  });

  test('keeps the full detected inventory available to the billing loading state', () => {
    const detected = (provider: string, id: string) => ({
      id,
      provider,
      label: id,
      email: `${id}@example.com`,
      plan: null,
      profileDir: `/tmp/${id}`,
      authFile: `/tmp/${id}/auth.json`,
      command: provider,
      commandArgs: [],
      health: 'ready' as const,
      expiresAt: Date.now() + 1000,
      source: 'cli-autodetect' as const,
    });
    const detectedAccounts = [
      detected('claude', 'claude'),
      detected('codex', 'codex'),
      detected('codex', 'codex-2'),
      detected('grok', 'grok'),
    ];

    // The configured-account view deliberately collapses single-profile
    // providers, but the loading inventory must not use that lossy view.
    expect(withDetectedCliAccounts([], detectedAccounts)).toHaveLength(2);
    expect(detectedAccounts).toHaveLength(4);
  });
});

describe('billing provider balance coverage', () => {
  test('sums only reported balances and names every provider it does not cover', () => {
    const summary = summarizeProviderBalances(
      [
        { provider: 'openrouter', availableUsd: 12.5, usedUsd: 40, fetchedAt: 1_000 },
        { provider: 'deepseek', availableUsd: 2.25, fetchedAt: 2_000 },
      ],
      ['openrouter', 'deepseek', 'custom:banjos'],
    );

    expect(summary.availableCents).toBe(1475);
    expect(summary.providers).toEqual(['openrouter', 'deepseek']);
    expect(summary.unknownProviders).toEqual(['custom:banjos']);
    expect(summary.reportedCount).toBe(2);
    expect(summary.candidateCount).toBe(3);
    // The total is only as fresh as its oldest probe.
    expect(summary.oldestFetchedAt).toBe(1_000);
  });

  test('reports no number at all when nothing reported a balance', () => {
    const summary = summarizeProviderBalances(
      [{ provider: 'custom:banjos', availableUsd: null, fetchedAt: 5_000 }],
      ['custom:banjos'],
    );

    expect(summary.availableCents).toBeNull();
    expect(summary.providers).toEqual([]);
    expect(summary.unknownProviders).toEqual(['custom:banjos']);
    expect(summary.oldestFetchedAt).toBeNull();
  });
});
