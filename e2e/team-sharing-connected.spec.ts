import { test, expect } from '@playwright/test';
import { createAuthSession, injectAuthIntoPage } from './helpers/auth';
import { waitForAppShell } from './helpers/app-shell';

test('Team access shows only account-bound providers and never silently selects a replacement account', async ({
  page,
  request,
}) => {
  const { bearerToken } = await createAuthSession(request);
  await injectAuthIntoPage(page, bearerToken);
  const writes: unknown[] = [];
  // This tests actual Settings UI with a synthetic catalog; no real host or
  // relay is started and no credential or provider request leaves localhost.
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) return route.abort();
    if (url.pathname !== '/api/collab/providers/shared') return route.continue();
    if (route.request().method() === 'POST') {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({
      json: {
        ok: true,
        data: {
          shared: [],
          sharedModels: {},
          sharedAccounts: {},
          unavailableSelectionCount: 1,
          candidates: [
            {
              provider: 'openai',
              label: 'OpenAI',
              accountId: 'browser-synthetic-b',
              accountLabel: 'Replacement fixture',
              available: true,
              agentic: false,
              modelCount: 1,
              models: [{ id: 'alpha', name: 'Alpha' }],
            },
            {
              provider: 'disconnected',
              label: 'Phantom disconnected provider',
              available: false,
              agentic: false,
              modelCount: 1,
              models: [{ id: 'alpha', name: 'Alpha' }],
            },
          ],
        },
      },
    });
  });
  await page.goto('/');
  await waitForAppShell(page, 40_000);
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await settings.getByRole('button', { name: /Team access/i }).click();
  await expect(settings.getByText(/Replacement fixture/)).toBeVisible();
  await expect(settings.getByText('Phantom disconnected provider')).toHaveCount(0);
  await expect(settings.getByText(/safe to share|may violate tos|violates tos/i)).toHaveCount(0);
  await expect(settings.getByText(/previous selection is no longer connected/i)).toBeVisible();
  const share = settings.getByRole('button', { name: 'Share models', exact: true });
  await expect(share).toBeDisabled();
  expect(writes).toEqual([]);
  await settings.getByRole('switch', { name: 'Share OpenAI' }).click();
  await settings.getByRole('button', { name: 'Save shared providers' }).click();
  await expect
    .poll(() => writes)
    .toEqual([
      {
        providers: ['openai'],
        models: { openai: ['alpha'] },
        accounts: { openai: 'browser-synthetic-b' },
      },
    ]);
  await expect(share).toBeEnabled();
});
