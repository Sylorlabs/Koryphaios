import { test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAuthSession, injectAuthIntoPage } from './helpers/auth';
import { ApiClient } from './helpers/api';
import { E2E_BACKEND_URL } from './helpers/urls';
import { waitForAppShell } from './helpers/app-shell';

test('real role-guidance editor saves exact project roles without writing sibling/workspace notes', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kory-role-ui-')));
  const alpha = join(root, 'Alpha');
  const beta = join(root, 'Beta');
  mkdirSync(alpha);
  mkdirSync(beta);
  mkdirSync(join(root, '.koryphaios'));
  writeFileSync(join(root, '.koryphaios/workspace.json'), JSON.stringify({ workspace: true }));
  const legacy = {
    general: 'Synthetic general legacy',
    ui: 'Synthetic frontend legacy',
    backend: 'Synthetic backend legacy',
    review: 'Synthetic review legacy',
  };
  writeFileSync(
    join(root, 'koryphaios.json'),
    JSON.stringify({ agentSettings: { managerNotes: legacy }, fixture: 'shared unchanged' }),
  );
  writeFileSync(join(alpha, 'koryphaios.json'), JSON.stringify({ fixture: 'alpha unchanged' }));
  writeFileSync(join(beta, 'koryphaios.json'), JSON.stringify({ fixture: 'beta unchanged' }));
  const auth = await createAuthSession(request);
  const api = new ApiClient(request, E2E_BACKEND_URL, auth.bearerToken);
  try {
    expect((await api.post('/api/workspace/open', { root })).ok()).toBe(true);
    expect((await api.post('/api/workspace/select', { path: beta })).ok()).toBe(true);
    const betaId = await api.createSession('Beta role fixture', beta);
    expect((await api.post('/api/workspace/select', { path: alpha })).ok()).toBe(true);
    const alphaId = await api.createSession('Alpha role fixture', alpha);
    await injectAuthIntoPage(page, auth.bearerToken);
    await page.goto('/');
    await waitForAppShell(page, 45_000);
    await page.evaluate(async (id) => {
      const { sessionStore } = await import('/src/lib/stores/sessions.svelte.ts');
      sessionStore.activeSessionId = id;
    }, alphaId);
    await expect(page.locator('.titlebar-project')).toHaveText('Alpha', { timeout: 40_000 });
    const openEditor = async () => {
      await page.getByRole('button', { name: 'Open settings', exact: true }).click();
      const settings = page.getByRole('dialog', { name: 'Settings' });
      await settings.getByRole('button', { name: /^Agent behavior(?:\s|$)/ }).click();
      const guidance = settings.getByRole('region', { name: 'Role guidance' });
      if (!(await guidance.isVisible()))
        await settings.getByRole('button', { name: /^Agents & coordination/ }).click();
      await expect(guidance).toBeVisible({ timeout: 35_000 });
      return { settings, guidance };
    };
    const beforeShared = readFileSync(join(root, 'koryphaios.json'), 'utf8');
    const beforeBeta = readFileSync(join(beta, 'koryphaios.json'), 'utf8');
    const first = await openEditor();
    await expect(
      first.guidance.getByText(/General is a general-purpose worker, not a shared note/),
    ).toBeVisible();
    for (const role of [
      'Manager',
      'General worker',
      'Frontend worker',
      'Backend worker',
      'Critic',
      'Review worker',
      'Testing worker',
    ]) {
      await expect(
        first.guidance.getByRole('button', { name: new RegExp('^' + role + '(?:\\s|$)') }),
      ).toBeVisible();
    }
    await first.guidance.getByRole('button', { name: /^Manager$/ }).click();
    const manager = first.guidance.getByRole('textbox', { name: 'Manager guidance' });
    await expect(manager).toBeEnabled({ timeout: 30_000 });
    await expect(manager).toHaveValue('');
    await manager.fill('SYNTH_UI_ALPHA_MANAGER');
    const saveManager = first.guidance.getByRole('button', { name: 'Save Manager guidance' });
    await saveManager.click();
    await expect(saveManager).toBeDisabled({ timeout: 20_000 });
    await first.guidance.getByRole('button', { name: /^Critic(?:\s|$)/ }).click();
    const critic = first.guidance.getByRole('textbox', { name: 'Critic guidance' });
    await expect(critic).toHaveValue(legacy.review);
    await expect(first.guidance.getByText(/Using legacy review guidance/)).toBeVisible();
    await critic.fill('');
    const saveCritic = first.guidance.getByRole('button', { name: 'Save Critic guidance' });
    await saveCritic.click();
    await expect(saveCritic).toBeDisabled({ timeout: 20_000 });
    const alphaConfig = JSON.parse(readFileSync(join(alpha, 'koryphaios.json'), 'utf8'));
    expect(alphaConfig).toMatchObject({
      fixture: 'alpha unchanged',
      projectRoleGuidance: { manager: 'SYNTH_UI_ALPHA_MANAGER', critic: '' },
    });
    expect(readFileSync(join(root, 'koryphaios.json'), 'utf8')).toBe(beforeShared);
    expect(readFileSync(join(beta, 'koryphaios.json'), 'utf8')).toBe(beforeBeta);
    await first.settings.getByRole('button', { name: 'Close settings' }).click();
    expect((await api.post('/api/workspace/select', { path: beta })).ok()).toBe(true);
    await page.reload();
    await waitForAppShell(page, 45_000);
    await page.evaluate(async (id) => {
      const { sessionStore } = await import('/src/lib/stores/sessions.svelte.ts');
      sessionStore.activeSessionId = id;
    }, betaId);
    await expect(page.locator('.titlebar-project')).toHaveText('Beta', { timeout: 40_000 });
    const second = await openEditor();
    await second.guidance.getByRole('button', { name: /^Manager$/ }).click();
    const betaManager = second.guidance.getByRole('textbox', { name: 'Manager guidance' });
    await expect(betaManager).toBeEnabled({ timeout: 30_000 });
    await expect(betaManager).toHaveValue('');
    await second.guidance.getByRole('button', { name: /^Critic(?:\s|$)/ }).click();
    await expect(second.guidance.getByRole('textbox', { name: 'Critic guidance' })).toHaveValue(
      legacy.review,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
