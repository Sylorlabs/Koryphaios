import { expect, test } from './helpers/fixture';
import { waitForAppShell } from './helpers/app-shell';

test('billing selects exactly one CLI account, exposes honest date coverage and does not invent chart buckets', async ({
  authenticatedPage: page,
}) => {
  test.setTimeout(60_000);
  const through = '2026-12-31';
  const day = (offset: number) =>
    new Date(Date.parse(through + 'T00:00:00Z') - offset * 86400000).toISOString().slice(0, 10);
  const a = {
    provider: 'codex',
    accountId: 'fixture-a',
    accountLabel: 'Fixture Alpha',
    accountEmail: 'alpha@example.test',
    available: true,
    attribution: 'account',
    usageSource: 'local-session-history',
    dailyUsage: Array.from({ length: 30 }, (_, i) => ({
      date: day(29 - i),
      tokens: i === 29 ? 123 : 0,
      observed: i === 29,
    })),
    historyCoverage: {
      source: 'local-records',
      from: day(29),
      through,
      observedDays: 1,
      supports90Days: false,
    },
    windows: [{ period: 'day', tokensIn: 123, tokensOut: 0, hasObservedUsage: true }],
    quotas: [],
    byModel: [],
    apiValueUsd: 12.34,
    apiValueCoverage: 'full',
  };
  const b = {
    provider: 'codex',
    accountId: 'fixture-b',
    accountLabel: 'Fixture Beta',
    available: true,
    attribution: 'account',
    usageSource: 'codex-app-server',
    dailyUsage: Array.from({ length: 90 }, (_, i) => ({
      date: day(89 - i),
      tokens: 9,
      observed: true,
    })),
    historyCoverage: {
      source: 'provider-buckets',
      from: day(89),
      through,
      observedDays: 90,
      supports90Days: true,
    },
    windows: [],
    quotas: [],
    byModel: [],
    apiValueUsd: 98.76,
    apiValueCoverage: 'full',
  };
  const detectedCliAccounts = [
    { provider: 'codex', id: 'fixture-a', label: 'Fixture Alpha', connectionState: 'connected' },
    { provider: 'codex', id: 'fixture-b', label: 'Fixture Beta', connectionState: 'connected' },
    { provider: 'codex', id: 'fixture-c', label: 'Fixture Gamma', connectionState: 'failed' },
  ];
  // All billing/provider-memory requests are synthetic response fixtures. No
  // real usage files, live provider/account, billing or credential calls.
  await page.route('**/api/billing/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const body = path.endsWith('/summary')
      ? { ok: true, detectedCliAccounts }
      : path.endsWith('/live')
        ? { ok: true, cliUsage: [a, b], sourceHealth: { cliUsage: { status: 'stale' } } }
        : { ok: true, accounts: [] };
    await route.fulfill({ json: body });
  });
  await page.route('**/api/usage**', (route) =>
    route.fulfill({
      json: { ok: true, data: { entries: [], totals: { totalCount: 0, byKind: {} } } },
    }),
  );
  await page.goto('/');
  await waitForAppShell(page, 30_000);
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await settings.getByRole('button', { name: /Usage & billing/i }).click();
  const account = settings.getByRole('combobox', { name: /subscription account$/i });
  await expect(account).toHaveCount(1);
  await expect(settings.getByText('$12.3400', { exact: true })).toBeVisible();
  await expect(settings.getByText('$98.7600', { exact: true })).toHaveCount(0);
  await expect(settings.getByRole('button', { name: /usage 90 days$/i })).toBeDisabled();
  await expect(settings.getByText(/history unavailable for this selection/i)).toBeVisible();
  await settings.getByRole('button', { name: /usage 7 days$/i }).click();
  await expect(settings.getByText('$12.3400', { exact: true })).toBeVisible();
  await account.click();
  await page.getByRole('option', { name: /Fixture Beta/ }).click();
  await expect(settings.getByText('$98.7600', { exact: true })).toBeVisible();
  await expect(settings.getByText('$12.3400', { exact: true })).toHaveCount(0);
  const ninety = settings.getByRole('button', { name: /usage 90 days$/i });
  await expect(ninety).toBeEnabled();
  await ninety.click();
  await expect(ninety).toHaveAttribute('aria-pressed', 'true');
  await expect(
    settings.getByText(/All available means reported coverage, not lifetime/),
  ).toBeVisible();
  await account.click();
  await page.getByRole('option', { name: /Fixture Gamma/ }).click();
  await expect(settings.getByText(/Usage unavailable for this account/)).toBeVisible();
  await expect(settings.getByText('$98.7600', { exact: true })).toHaveCount(0);
});
