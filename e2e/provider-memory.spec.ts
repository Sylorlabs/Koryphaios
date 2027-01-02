import type { ProviderMemoryAccount } from '@koryphaios/shared';
import { waitForAppShell } from './helpers/app-shell';
import { controlledTurnProvider } from './helpers/controlled-turn';
import { expect, test } from './helpers/fixture';

const providerMemoryPath = '/api/billing/provider-memory';

test('Usage & billing shows a connected account with editable, timestamped memory', async ({
  authenticatedPage: page,
  api,
}) => {
  test.setTimeout(60_000);
  const model = await controlledTurnProvider(api, () => ({ text: 'Local provider fixture.' }));
  const providerPath = `/api/providers/${model.provider}`;
  const accounts = async () =>
    (await api.getJson<{ accounts: ProviderMemoryAccount[] }>(providerMemoryPath)).accounts;
  const openMemory = async () => {
    await waitForAppShell(page);
    await page.getByRole('button', { name: 'Open settings', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'Settings' });
    await settings.getByRole('button', { name: /Usage & billing/i }).click();
    return settings.getByRole('region', { name: 'Provider memory' });
  };
  let unusedProfileId: string | undefined;

  try {
    const unusedLabel = 'Saved fixture profile';
    const unused = await api.postJson<{ data: { account: { id: string } } }>(
      `${providerPath}/accounts`,
      { label: unusedLabel, baseUrl: 'http://127.0.0.1:1/v1' },
    );
    unusedProfileId = unused.data.account.id;
    await page.goto('/');
    let memory = await openMemory();
    await expect(memory).toBeVisible();
    await expect.poll(accounts).toMatchObject([{ provider: model.provider, active: true }]);
    const [account] = await accounts();
    const currentAccount = `Current account · ${account.accountRef.slice(0, 8)}`;
    const currentDetails = () => memory.locator('details').filter({ hasText: currentAccount });
    let details = currentDetails();
    await expect(details).toBeVisible();
    await expect(memory.locator('details')).toHaveCount(1);
    await expect(memory.getByText(unusedLabel)).toHaveCount(0);
    await details.locator('summary').click();
    const textbox = () => details.getByRole('textbox', { name: 'Account note' });
    const initial = 'Use this account for smoke tests.';
    await details.getByRole('button', { name: 'Add note', exact: true }).click();
    await textbox().fill(initial);
    await details.getByRole('button', { name: 'Save note' }).click();
    await expect(details.getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
    const [first] = (await accounts())[0].entries;
    expect(first).toMatchObject({ body: initial, source: 'user', observedAt: expect.any(Number) });

    await page.reload();
    memory = await openMemory();
    details = currentDetails();
    await details.locator('summary').click();
    await expect(details.getByText(initial, { exact: true }).last()).toBeVisible();

    await details.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(textbox()).toHaveValue(initial);
    const edited = 'Use this account for offline smoke tests.';
    await textbox().fill(edited);
    await details.getByRole('button', { name: 'Save note' }).click();
    await expect(textbox()).toBeHidden();
    await memory.getByRole('button', { name: 'Reload', exact: true }).click();
    await expect(details.getByText(edited, { exact: true }).last()).toBeVisible();
    const [entry] = (await accounts())[0].entries;
    expect(entry).toMatchObject({ body: edited, source: 'user' });
    expect(entry.observedAt).toBeGreaterThanOrEqual(first.observedAt);
    const displayedTime = await page.evaluate(
      (observedAt) => new Date(observedAt).toLocaleString(),
      entry.observedAt,
    );
    await expect(details.getByText(`Your note · ${displayedTime}`, { exact: true })).toBeVisible();

    await details.getByRole('button', { name: 'Clear', exact: true }).click();
    await details.getByRole('button', { name: 'Confirm clear', exact: true }).click();
    await expect(details.getByText(edited, { exact: true })).toHaveCount(0);
    expect((await accounts())[0].entries).toEqual([]);

    expect((await api.delete(providerPath)).ok()).toBe(true);
    await memory.getByRole('button', { name: 'Reload', exact: true }).click();
    await expect(memory.getByText('No connected accounts in this view.')).toBeVisible();
    await expect(details).toHaveCount(0);
  } finally {
    await page.close().catch(() => undefined);
    try {
      if (unusedProfileId) await api.delete(`${providerPath}/accounts/${unusedProfileId}`);
    } finally {
      await model.close();
    }
  }
});
