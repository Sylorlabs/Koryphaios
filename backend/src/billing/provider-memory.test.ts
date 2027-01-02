import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { ProviderConfig } from '@koryphaios/shared';
import { MIGRATIONS } from '../db/migrations';
import { withProviderExecutionScope } from '../providers/execution-scope';
import { getProviderBalances } from './provider-balances';
import {
  changeProviderMemory,
  manageProviderNotes,
  providerMemoryAccounts,
  providerMemoryContext,
  providerMemoryForAgents,
  rememberBillingReports,
  rememberProviderOutcome,
  shouldSkipOptionalInference,
} from './provider-memory';

const selected: ProviderConfig = {
  name: 'openrouter',
  activeAccountId: 'first-profile',
  apiKey: 'private-fixture-key',
  disabled: false,
  lastVerifiedAt: 1000,
};
const configs = { openrouter: selected, anthropic: { disabled: true } };
const registry = { getConfigs: () => configs };
let db: Database;
const read = () => providerMemoryAccounts(configs, [], db);
const at = Date.parse('2026-12-13T12:30:40Z');
beforeEach(() => {
  db = new Database(':memory:');
  db.exec(MIGRATIONS.find((m) => m.version === '0069')!.up);
});
afterEach(() => db.close());

describe('account-scoped provider memory', () => {
  test('only active accounts appear, skipped providers and switched credentials cannot inherit evidence', () => {
    expect(read().map((a) => a.provider)).toEqual(['openrouter']);
    rememberProviderOutcome(
      selected,
      'first-profile',
      'vendor/model-1',
      { error: 'unsupported model, prompt: PRIVATE' },
      db,
      at,
    );
    expect(read()[0]!.entries[0]!.body).toContain('vendor/model-1');
    expect(read()[0]!.entries[0]!.observedAt).toBe(at);
    const switched = { openrouter: { ...selected, activeAccountId: 'other' } };
    expect(providerMemoryAccounts(switched, [], db)[0]!.entries).toEqual([]);
    expect(
      changeProviderMemory(
        providerMemoryAccounts(switched, [], db),
        switched,
        { ...read()[0], body: 'wrong' },
        db,
      ),
    ).toBe(false);
    const noId = { ...selected, activeAccountId: undefined };
    rememberProviderOutcome(noId, undefined, 'model-2', { error: 'insufficient credits' }, db, at);
    const replacement = { openrouter: { ...noId, apiKey: 'new-key' } };
    expect(providerMemoryAccounts(replacement, [], db)[0]!.entries).toEqual([]);
    expect(providerMemoryAccounts({ openrouter: noId }, [], db)[0]!.entries).toHaveLength(1);
    expect(JSON.stringify(db.query('SELECT * FROM provider_memory').all())).not.toMatch(
      /PRIVATE|first-profile|private-fixture-key/,
    );
  });

  test('never saves prompts, unknown failures or unsupported parameters as a model rejection', () => {
    for (const error of [
      'network error',
      'the model does not support this parameter',
      '404',
      'unknown request',
    ])
      rememberProviderOutcome(selected, undefined, 'abc', { error }, db, at);
    rememberProviderOutcome(
      selected,
      undefined,
      'sk-test-abcdefghijklmn',
      { error: 'unknown model' },
      db,
      at,
    );
    expect(read()[0]!.entries).toEqual([]);
  });

  test('successful model use resolves only that model and a stale failure is omitted from prompts', () => {
    for (const model of ['alpha', 'beta'])
      rememberProviderOutcome(
        selected,
        undefined,
        model,
        { error: new Error('model_not_found') },
        db,
        at,
      );
    expect(read()[0]!.entries).toHaveLength(2);
    expect(providerMemoryContext(registry, at, db)).toContain('2026-12-13T12:30:40.000Z');
    rememberProviderOutcome(selected, undefined, 'alpha', { success: true }, db, at + 5);
    expect(read()[0]!.entries).toHaveLength(1);
    expect(read()[0]!.entries[0]!.body).toContain('beta');
    const later = at + 2 * 86_400_000;
    expect(providerMemoryContext(registry, later, db)).toBe('');
    expect(providerMemoryForAgents(registry, later, db)[0]!.observations[0]!.stale).toBe(true);
  });

  test('skips optional inference only for fresh unsupported evidence for the selected account and model', () => {
    rememberProviderOutcome(selected, undefined, 'alpha', { error: 'unknown model' }, db, at);
    rememberProviderOutcome(selected, undefined, 'beta', { error: 'insufficient credits' }, db, at);
    expect(shouldSkipOptionalInference(selected, 'alpha', at, db)).toBe(true);
    expect(shouldSkipOptionalInference(selected, 'beta', at, db)).toBe(false);
    expect(shouldSkipOptionalInference(selected, 'alpha', at - 1, db)).toBe(false);
    expect(shouldSkipOptionalInference(selected, 'alpha', at + 86_400_000, db)).toBe(false);
    expect(
      shouldSkipOptionalInference({ ...selected, activeAccountId: 'other' }, 'alpha', at, db),
    ).toBe(false);
    rememberProviderOutcome(selected, undefined, 'alpha', { success: true }, db, at + 1);
    expect(shouldSkipOptionalInference(selected, 'alpha', at + 1, db)).toBe(false);
  });

  test.each([
    { scenario: 'a one-dollar wallet', availableUsd: 1, quota: 0, skip: true },
    { scenario: 'an empty wallet', availableUsd: 0, quota: 0, skip: true },
    { scenario: 'a wallet above one dollar', availableUsd: 1.01, quota: 89, skip: false },
    { scenario: '90% quota use', availableUsd: null, quota: 90, skip: true },
    { scenario: '89% quota use', availableUsd: null, quota: 89, skip: false },
  ])('checks optional inference with $scenario', ({ availableUsd, quota, skip }) => {
    rememberBillingReports(
      configs,
      [{ provider: 'openrouter', availableUsd, fetchedAt: at, allowanceUsedPercent: quota }],
      [],
      db,
    );
    expect(shouldSkipOptionalInference(selected, 'alpha', at, db)).toBe(skip);
    expect(shouldSkipOptionalInference(selected, 'alpha', at + 5 * 60_000, db)).toBe(false);
    expect(
      shouldSkipOptionalInference({ ...selected, activeAccountId: 'other' }, 'alpha', at, db),
    ).toBe(false);
  });

  test('real amounts, free plans and quota resets use their source timestamp, without invented balances', () => {
    const report = {
      provider: 'openrouter',
      availableUsd: 0.12,
      fetchedAt: at,
      plan: 'free',
      usedUsd: 3,
      allowanceUsedPercent: 93,
      allowanceResetsAt: at + 1000,
      detail: 'sensitive',
    };
    rememberBillingReports(configs, [report], [], db);
    const prompt = providerMemoryContext(registry, at, db);
    expect(prompt).toContain('$0.12 available (low)');
    expect(prompt).toContain('Plan free');
    expect(prompt).toContain('93% used');
    expect(prompt).not.toContain('sensitive');
    expect(providerMemoryContext(registry, at + 1000, db)).toBe('');
    rememberBillingReports(configs, [{ ...report, availableUsd: 0, fetchedAt: at + 1 }], [], db);
    rememberBillingReports(configs, [report], [], db);
    expect(read()[0]!.entries[0]!.body).toContain('exhausted');
    rememberBillingReports(
      configs,
      [{ provider: 'openrouter', plan: 'free', availableUsd: null, fetchedAt: at + 2 }],
      [],
      db,
    );
    expect(read()[0]!.entries[0]!.body).toBe('Plan free');
  });

  test('CLI capacity stays in native units and belongs only to the matching profile', () => {
    const cli = {
      provider: 'openrouter',
      available: true,
      attribution: 'account' as const,
      windows: [],
      dailyUsage: [],
      byModel: [],
      accountEmail: 'private@sample.invalid',
      quotas: [{ label: 'Daily', usedPercent: 100, resetsAt: at + 1000, windowMinutes: 1440 }],
      updatedAt: at,
      planType: 'free',
      creditBalance: '50',
    };
    rememberBillingReports(configs, [], [{ ...cli, accountId: 'other' }, cli], db);
    expect(read()[0]!.entries).toHaveLength(0);
    expect(shouldSkipOptionalInference(selected, 'alpha', at, db)).toBe(false);
    rememberBillingReports(configs, [], [{ ...cli, accountId: 'first-profile' }], db);
    const prompt = providerMemoryContext(registry, at, db);
    expect(prompt).toContain('50 credits available');
    expect(prompt).toContain('100% used (exhausted)');
    expect(prompt).not.toMatch(/\$|private|first-profile/);
    expect(shouldSkipOptionalInference(selected, 'alpha', at, db)).toBe(true);
    expect(shouldSkipOptionalInference(selected, 'alpha', at + 1000, db)).toBe(false);
  });

  test('notes are editable, redacted, bounded and clearable without cached evidence reappearing', () => {
    const balance = { provider: 'openrouter', availableUsd: 0.25, fetchedAt: at };
    rememberBillingReports(configs, [balance], [], db);
    const account = read()[0]!;
    const id = account.entries[0]!.id;
    expect(
      changeProviderMemory(
        read(),
        configs,
        {
          ...account,
          id,
          body: '$0.25 available (low) · private-fixture-key · abc@example.com · Bearer abcdefghijkl',
        },
        db,
        at + 1,
      ),
    ).toBe(true);
    const entry = read()[0]!.entries[0]!;
    expect(entry.source).toBe('user');
    expect(entry.body).toContain('$0.25 available (low)');
    expect(entry.body).not.toMatch(/private-fixture-key|example.com|abcdefghijkl/);
    expect(shouldSkipOptionalInference(selected, 'alpha', at + 1, db)).toBe(false);
    expect(changeProviderMemory(read(), configs, { ...account, id, body: 'old edit' }, db)).toBe(
      false,
    );
    expect(
      changeProviderMemory(
        read(),
        configs,
        { ...account, id: entry.id, body: 'x'.repeat(501) },
        db,
      ),
    ).toBe(false);
    expect(changeProviderMemory(read(), configs, { ...account, id: entry.id, body: '' }, db)).toBe(
      true,
    );
    rememberBillingReports(configs, [balance], [], db);
    expect(read()[0]!.entries).toEqual([]);
    rememberBillingReports(configs, [{ ...balance, fetchedAt: at + 3 }], [], db);
    expect(read()[0]!.entries).toHaveLength(1);
  });

  test('linked-device execution cannot access or change local memory', () => {
    rememberProviderOutcome(selected, undefined, 'abc', { error: 'unknown model' }, db, at);
    withProviderExecutionScope(
      { sessionId: 'test', providers: new Map(), assertActive() {} },
      () => {
        expect(providerMemoryContext(registry, at, db)).toBe('');
        expect(shouldSkipOptionalInference(selected, 'abc', at, db)).toBe(false);
        rememberProviderOutcome(selected, undefined, 'abc', { success: true }, db, at + 1);
      },
    );
    expect(read()[0]!.entries).toHaveLength(1);
  });

  test('budget checks never invoke the Token Harbor inference-based balance probe', async () => {
    const original = globalThis.fetch;
    let calls = 0;
    try {
      globalThis.fetch = (async () => {
        calls++;
        throw new Error('offline');
      }) as unknown as typeof fetch;
      expect(
        await getProviderBalances({ tokenharbor: 'fixture' }, { allowInference: false }),
      ).toEqual([]);
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = original;
    }
  });
});

test('agent notes have provenance and cannot masquerade as or edit measured account evidence', () => {
  rememberProviderOutcome(
    selected,
    undefined,
    'limited',
    { error: 'insufficient credits' },
    db,
    at,
  );
  const { accountRef, provider, entries } = read()[0]!;
  expect(entries[0]?.source).toBe('runtime');
  const patch = { provider, accountRef, body: 'This is a free tier account.' };
  const update = (changes: Partial<typeof patch> & { id?: string } = {}) =>
    manageProviderNotes(configs, { ...patch, ...changes }, db, at + 1);
  expect(() => update({ id: entries[0]!.id })).toThrow(/Only notes/);
  expect(() => update({ id: entries[0]!.id, body: '' })).toThrow(/Only notes/);
  const note = update().openrouter!.notes[0]!;
  expect(note).toMatchObject({
    source: 'agent',
    observedAt: new Date(at + 1).toISOString(),
    body: patch.body,
  });
  expect(providerMemoryContext(registry, at + 2, db)).toContain('"agent"');
  expect(() => update({ id: note.id, body: '   ' })).toThrow();
  expect(
    changeProviderMemory(
      read(),
      configs,
      { ...patch, id: note.id, body: 'Keep for later' },
      db,
      at + 3,
    ),
  ).toBeTrue();
  expect(() => update({ id: note.id })).toThrow();
  expect(read()[0]?.entries.map((entry) => entry.source)).toEqual(['user', 'runtime']);
  expect(manageProviderNotes(configs, undefined, db).openrouter?.notes).toHaveLength(1);
});
