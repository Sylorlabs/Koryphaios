import { test, expect } from '@playwright/test';
import { createAuthSession, injectAuthIntoPage } from './helpers/auth';
import { E2E_BACKEND_URL } from './helpers/urls';
import { waitForAppShell } from './helpers/app-shell';

test('real settings opens the official browse page, renders Brave branding, and paginates without installing', async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const calls: URL[] = [];
  const mutations: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const entry = (id: string, title: string) => ({
    id,
    name: id,
    title,
    description: 'Synthetic official-catalog fixture',
    version: '1.0',
    websiteUrl: null,
    repositoryUrl: null,
    transport: 'sse',
    command: null,
    args: [],
    envVars: [],
    headerVars: [],
    url: 'https://example.invalid/mcp',
  });
  const brave = entry('io.github.modelcontextprotocol/server-brave-search', 'Brave Search');
  const first = [
    brave,
    ...Array.from({ length: 14 }, (_, i) => entry('fixture-' + i, 'Registry fixture ' + i)),
  ];
  // No browser request leaves loopback; never query or contact external MCP services.
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))
      return route.continue();
    return route.abort();
  });
  await page.route('**/api/v1/mcp-registry/search*', async (route) => {
    const url = new URL(route.request().url());
    calls.push(url);
    const data = url.searchParams.has('cursor')
      ? { results: [first[1], entry('second', 'Second page registry fixture')], nextCursor: null }
      : { results: first, nextCursor: 'opaque +/?' };
    await route.fulfill({ json: { ok: true, data } });
  });
  await page.route('**/api/v1/mcp-servers', async (route) => {
    if (route.request().method() !== 'GET') {
      mutations.push(route.request().method());
      return route.abort();
    }
    return route.continue();
  });
  const auth = await createAuthSession(page.request, E2E_BACKEND_URL);
  await injectAuthIntoPage(page, auth.bearerToken);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await waitForAppShell(page, 30_000);
  await page.getByRole('button', { name: 'Open settings', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  await dialog.getByRole('button', { name: /^MCP servers/ }).click();
  await dialog.getByRole('button', { name: 'Browse registry' }).first().click();
  const browse = dialog.getByRole('heading', { name: 'Browse MCP registry' });
  await expect(browse).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Registry fixture 13' })).toBeVisible();
  const braveRow = dialog
    .locator('article')
    .filter({ has: page.getByRole('heading', { name: 'Brave Search', exact: true }) });
  await expect(braveRow.locator('img')).toHaveAttribute('src', '/provider-icons/brave-color.svg');
  await expect
    .poll(() =>
      braveRow
        .locator('img')
        .evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0),
    )
    .toBe(true);
  await expect(dialog.locator('article')).toHaveCount(15);
  expect(calls[0]?.searchParams.has('q')).toBe(false);
  await page.screenshot({ path: testInfo.outputPath('mcp-official-fixture.png') });
  await dialog.getByRole('button', { name: 'Next page' }).click();
  await expect(dialog.getByRole('heading', { name: 'Second page registry fixture' })).toBeVisible();
  await expect(dialog.locator('article')).toHaveCount(1);
  expect(calls[1]?.searchParams.get('cursor')).toBe('opaque +/?');
  await dialog.getByRole('button', { name: 'Previous page' }).click();
  await expect(dialog.locator('article')).toHaveCount(15);
  expect(calls).toHaveLength(2);
  await braveRow.getByRole('button', { name: 'Add' }).click();
  await expect(dialog.getByRole('heading', { name: 'Add MCP server' })).toBeVisible();
  expect(mutations).toEqual([]);
  expect(errors).toEqual([]);
});
