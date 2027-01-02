import { test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAuthSession, injectAuthIntoPage } from './helpers/auth';
import { ApiClient } from './helpers/api';
import { E2E_BACKEND_URL } from './helpers/urls';
import { waitForAppShell } from './helpers/app-shell';

test('tool preset UI preserves legacy and Custom, edits an explicit YOLO Ask without activating unrelated tier', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tool-access-ui-')));
  const project = join(root, 'Alpha');
  mkdirSync(project);
  const configPath = join(project, 'koryphaios.json');
  const custom = { allow: ['grep'], block: ['delete_file'], ask: ['ls'] };
  writeFileSync(
    configPath,
    JSON.stringify({
      agentSettings: {
        permissionMode: 'guarded',
        toolAllowlist: ['read_file'],
        toolBlocklist: ['write_file'],
        toolPermissionsByTier: { custom },
      },
      fixture: 'unchanged',
    }),
  );
  const auth = await createAuthSession(request);
  const api = new ApiClient(request, E2E_BACKEND_URL, auth.bearerToken);
  const current = () => JSON.parse(readFileSync(configPath, 'utf8')).agentSettings;
  try {
    expect((await api.post('/api/workspace/open', { root })).ok()).toBe(true);
    expect((await api.post('/api/workspace/select', { path: project })).ok()).toBe(true);
    // Explicit project config is local in this fixture; no shared default changes.
    mkdirSync(join(project, '.koryphaios'), { recursive: true });
    const id = await api.createSession('Tool permission fixture', project);
    await injectAuthIntoPage(page, auth.bearerToken);
    await page.goto('/');
    await waitForAppShell(page, 45_000);
    await page.evaluate(async (id) => {
      const { sessionStore } = await import('/src/lib/stores/sessions.svelte.ts');
      sessionStore.activeSessionId = id;
    }, id);
    await expect(page.locator('.titlebar-project')).toHaveText('Alpha', { timeout: 35_000 });
    await page.getByRole('button', { name: 'Open settings', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'Settings' });
    await settings.getByRole('button', { name: /^Agent behavior(?:\s|$)/ }).click();
    const safety = settings.getByRole('button', { name: /^Permissions & safety/ });
    if ((await safety.getAttribute('aria-expanded')) !== 'true') await safety.click();
    await expect(settings.getByText('Tool access', { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await expect(settings.getByText(/Active preset: Guarded/)).toBeVisible();
    await settings.getByRole('button', { name: /^File edits.*tools/i }).click();
    await expect(
      settings.getByRole('button', { name: 'Write file: Block', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await settings.getByRole('button', { name: /^Read & search.*tools/i }).click();
    const grepAsk = settings.getByRole('button', { name: 'Grep: Ask', exact: true });
    await expect(grepAsk).toBeEnabled({ timeout: 30_000 });
    await grepAsk.click();
    await expect
      .poll(() => current().toolPermissionsByTier.guarded)
      .toEqual({ allow: ['read_file'], block: ['write_file'], ask: ['grep'] });
    expect(current().toolPermissionsByTier.custom).toEqual(custom);
    expect(current().toolBlocklist).toEqual(['write_file']);
    await settings.getByRole('button', { name: /^App settings & integrations.*tools/i }).click();
    await expect(
      settings.getByText('Host: Action-specific', { exact: true }).first(),
    ).toBeVisible();
    const tierSelect = settings.getByRole('combobox', { name: 'Permission tier to customize' });
    await tierSelect.click();
    await page.getByRole('option', { name: /^Custom/ }).click();
    await expect(
      settings.getByText(/Editing a different preset does not activate it/),
    ).toBeVisible();
    expect(current().permissionMode).toBe('guarded');
    // Explicitly activate YOLO in the disposable project. This only tests
    // persisted approval configuration, not executing a tool or provider.
    await settings
      .getByRole('radiogroup', { name: 'Approval preset' })
      .getByRole('radio', { name: 'YOLO', exact: true })
      .click();
    await expect.poll(() => current().permissionMode).toBe('yolo');
    await expect(settings.getByText(/Active preset: YOLO/)).toBeVisible();
    const readAsk = settings.getByRole('button', { name: 'Read file: Ask', exact: true });
    await expect(readAsk).toBeEnabled();
    await readAsk.click();
    await expect
      .poll(() => current().toolPermissionsByTier.yolo)
      .toEqual({ allow: [], block: ['write_file'], ask: ['read_file'] });
    await expect(readAsk).toHaveAttribute('aria-pressed', 'true');
    await expect(
      settings.getByRole('button', { name: 'Write file: Block', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(current().toolPermissionsByTier.custom).toEqual(custom);
    await settings
      .getByRole('button', { name: 'Restore inherited yolo rules', exact: true })
      .click();
    await expect.poll(() => current().toolPermissionsByTier.yolo).toBeUndefined();
    expect(current().toolPermissionsByTier.guarded.block).toEqual(['write_file']);
    expect(current().toolBlocklist).toEqual(['write_file']);
    expect(JSON.parse(readFileSync(configPath, 'utf8')).fixture).toBe('unchanged');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
