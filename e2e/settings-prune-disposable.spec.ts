import { test, expect } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { createAuthSession, injectAuthIntoPage } from './helpers/auth';
import { ApiClient } from './helpers/api';
import { E2E_BACKEND_URL } from './helpers/urls';
import { waitForAppShell } from './helpers/app-shell';

test('settings actually prunes only isolated fixture data and reports preserved roots', async ({
  page,
  request,
}) => {
  const home = process.env.KORY_E2E_PRUNE_FIXTURE_HOME;
  test.skip(!home || process.platform === 'win32', 'requires dedicated disposable POSIX HOME');
  // Fail before any storage operation unless the launcher supplied its own
  // explicit, newly created fixture HOME. Never test against a normal HOME.
  expect(home).toBe(process.env.HOME);
  expect(basename(home!)).toMatch(/^kory-prune-e2e-home-[A-Za-z0-9]+$/);
  expect(readFileSync(join(home!, '.kory-prune-fixture'), 'utf8')).toBe(
    'disposable-retention-fixture-v1',
  );
  const root = join(realpathSync(home!), '.koryphaios');
  const cli = join(root, 'devin-home', randomBytes(6).toString('hex'));
  const run = join(root, 'freebuff-runs', '1234567890123-abcdef0123456789');
  const old = new Date(Date.now() - 40 * 86_400_000);
  for (const [dir, bytes] of [
    [cli, 2 * 1024 * 1024],
    [run, 1024],
  ] as const) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'AGENTS.md'), Buffer.alloc(bytes));
    utimesSync(join(dir, 'AGENTS.md'), old, old);
    utimesSync(dir, old, old);
  }
  const auth = await createAuthSession(request);
  const api = new ApiClient(request, E2E_BACKEND_URL, auth.bearerToken);
  // Actual server-side path verification BEFORE the UI can initiate deletion.
  const getUsage = () =>
    api.getJson<{
      storage: { dataRoot: string; directories: Array<{ name: string; bytes: number }> };
    }>('/api/spend-caps/storage?force=1');
  const before = (await getUsage()).storage;
  expect(realpathSync(before.dataRoot)).toBe(realpathSync(root));
  expect(before.directories.find((entry) => entry.name === 'devin-home')?.bytes).toBe(
    2 * 1024 * 1024,
  );
  await injectAuthIntoPage(page, auth.bearerToken);
  await page.goto('/');
  await waitForAppShell(page, 40_000);
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await settings.getByRole('button', { name: /^Safety limits(?:\s|$)/i }).click();
  const storage = settings.getByRole('region', { name: 'Managed runtime data' });
  await expect(storage).toBeVisible({ timeout: 30_000 });
  const cliRow = storage.getByText('devin-home', { exact: true }).locator('..');
  await expect(cliRow.getByText('2.0 MB', { exact: true })).toBeVisible();
  await storage.getByRole('button', { name: 'Prune stale data' }).click();
  await expect(
    storage.getByText(/Last prune: Pruned 1 stale directory.*1 Freebuff run root preserved/),
  ).toBeVisible({ timeout: 30_000 });
  expect(existsSync(cli)).toBe(false);
  expect(existsSync(join(run, 'AGENTS.md'))).toBe(true);
  await expect(cliRow.getByText('0 B', { exact: true })).toBeVisible();
  const refreshed = page.waitForResponse((response) =>
    response.url().includes('/api/spend-caps/storage?force=1'),
  );
  await storage.getByRole('button', { name: 'Refresh', exact: true }).click();
  expect((await refreshed).ok()).toBe(true);
  const after = (await getUsage()).storage;
  expect(after.directories.find((entry) => entry.name === 'devin-home')?.bytes).toBe(0);
  expect(after.directories.find((entry) => entry.name === 'freebuff-runs')?.bytes).toBe(1024);
});
