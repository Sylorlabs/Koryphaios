import { test, expect } from '@playwright/test';
import { createAuthSession, injectAuthIntoPage } from './helpers/auth';
import { E2E_BACKEND_URL } from './helpers/urls';
import { ApiClient } from './helpers/api';
import { waitForAppShell } from './helpers/app-shell';

type PreviewStatus = 'qualified' | 'evaluating' | 'blocked' | 'unmeasured';
type Catalog = {
  name: string;
  bundled: boolean;
  version?: string;
  preview?: { status: PreviewStatus; automaticAllowed: boolean; reasons: string[] };
};

test('all 186 V0.5 preview skills display truthful readiness in Settings and the real composer picker', async ({
  page,
}, testInfo) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const auth = await createAuthSession(page.request, E2E_BACKEND_URL);
  const api = new ApiClient(page.request, E2E_BACKEND_URL, auth.bearerToken);
  const response = await page.request.get(`${E2E_BACKEND_URL}/api/agent/skills/invocations`, {
    headers: { Authorization: auth.bearerToken },
    timeout: 60_000,
  });
  expect(response.ok()).toBe(true);
  const { data: catalog }: { data: Catalog[] } = await response.json();
  expect(catalog).toHaveLength(186);
  expect(new Set(catalog.map((s) => s.name)).size).toBe(186);
  expect(catalog.every((s) => s.preview && s.version)).toBe(true);
  expect(catalog.filter((s) => s.preview?.status === 'qualified')).toHaveLength(0);
  expect(catalog.find((s) => s.name === 'game-spatial-interface')?.preview).toMatchObject({
    status: 'blocked',
    automaticAllowed: false,
  });
  expect(catalog.find((s) => s.name === 'verification')?.preview?.status).toBe('unmeasured');
  const expected = new Map(catalog.map((s) => [s.name.replaceAll('-', ' '), s.preview!.status]));
  const sid = await api.createSession('V0.5 preview fixture');
  await injectAuthIntoPage(page, auth.bearerToken);
  await page.goto('/');
  await waitForAppShell(page, 30_000);
  await page.evaluate(async (id) => {
    const { sessionStore } = await import('/src/lib/stores/sessions.svelte.ts');
    sessionStore.activeSessionId = id;
  }, sid);
  await page.getByRole('button', { name: 'Open settings', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  await expect(dialog).toBeVisible();
  await dialog
    .getByRole('button', { name: /^Skills(?:\s|$)/ })
    .first()
    .click();
  await expect(dialog.getByRole('heading', { name: /Skills.*V0.5 Preview/i })).toBeVisible({
    timeout: 45_000,
  });
  const library = dialog.getByRole('complementary', { name: 'Skill library' });
  await expect(library.locator('.skill-row')).toHaveCount(186, { timeout: 55_000 });
  await expect(library.locator('.skill-row .preview-badge')).toHaveCount(186, { timeout: 55_000 });
  const rows = await library.locator('.skill-row').evaluateAll((els) =>
    els.map((el) => ({
      name: el.querySelector('.skill-display-name')?.textContent?.trim() ?? '',
      status: el.querySelector('.preview-badge')?.textContent?.trim().toLowerCase() ?? '',
    })),
  );
  expect(new Set(rows.map((r) => r.name)).size).toBe(186);
  for (const row of rows) expect(row.status, row.name).toBe(expected.get(row.name));
  const summary = dialog.locator('[aria-label="Preview qualification summary"]');
  await expect(summary).toContainText('0 qualified');
  await expect(summary).toBeVisible();
  const blocked = library.locator('.skill-row').filter({
    has: page.locator('.skill-display-name').getByText('game spatial interface', { exact: true }),
  });
  await expect(blocked.locator('.preview-badge')).toHaveText('Blocked');
  await blocked.click();
  await expect(dialog.locator('.preview-explanation')).toContainText('Automatic use blocked');
  await page.screenshot({ path: testInfo.outputPath('skills-settings-preview.png') });
  await dialog.getByRole('button', { name: 'Close settings' }).click();
  const input = page.getByTestId('composer-input');
  await expect(input).toBeEnabled();
  await input.fill('/skill');
  const header = page.getByRole('status').filter({ hasText: 'Commands & skills' });
  await expect(header).toContainText('V0.5 Preview', { timeout: 55_000 });
  const picker = header.locator('..');
  const entries = picker.locator('button').filter({ has: page.locator('.preview-badge') });
  await expect(entries).toHaveCount(186, { timeout: 55_000 });
  const shown = await entries.evaluateAll((els) =>
    els.map((el) => ({
      name:
        el
          .querySelector('.min-w-0 .truncate')
          ?.textContent?.trim()
          .replace(/^\/skill\s+/, '') ?? '',
      status: el.querySelector('.preview-badge')?.textContent?.trim().toLowerCase() ?? '',
      disabled: (el as HTMLButtonElement).disabled,
    })),
  );
  const byName = new Map(catalog.map((s) => [s.name, s.preview!]));
  expect(new Set(shown.map((r) => r.name)).size).toBe(186);
  for (const row of shown) {
    expect(row.status, row.name).toBe(byName.get(row.name)?.status);
    expect(row.disabled, row.name).toBe(!byName.get(row.name)?.automaticAllowed);
  }
  const blockedPicker = picker.getByRole('button', { name: /\/skill game-spatial-interface/ });
  await expect(blockedPicker).toBeDisabled();
  await blockedPicker.scrollIntoViewIfNeeded();
  await expect(blockedPicker.locator('.preview-badge')).toHaveText('Blocked');
  await page.screenshot({ path: testInfo.outputPath('skills-picker-preview.png') });
  await input.press('Escape');
  await input.fill('');
  expect(errors).toEqual([]);
});
