import { test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAuthSession, injectAuthIntoPage } from './helpers/auth';
import { ApiClient } from './helpers/api';
import { E2E_BACKEND_URL } from './helpers/urls';
import { waitForAppShell } from './helpers/app-shell';

test('Memory renders and edits separate scopes, retains legacy workflow and extras', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kory-memory-ui-')));
  const alpha = join(root, 'Alpha');
  const beta = join(root, 'Beta');
  mkdirSync(alpha);
  mkdirSync(beta);
  mkdirSync(join(root, '.koryphaios/memory'), { recursive: true });
  writeFileSync(join(root, '.koryphaios/workspace.json'), JSON.stringify({ workspace: true }));
  writeFileSync(join(root, '.koryphaios/memory/project.md'), 'WORKSPACE_FIXTURE');
  writeFileSync(join(root, '.koryphaios/memory/topic.md'), 'LEGACY_TOPIC_FIXTURE');
  writeFileSync(join(root, '.koryphaios/preferences.md'), 'WORKFLOW_FIXTURE');
  const auth = await createAuthSession(request);
  const api = new ApiClient(request, E2E_BACKEND_URL, auth.bearerToken);
  try {
    expect((await api.post('/api/workspace/open', { root })).ok()).toBe(true);
    expect((await api.post('/api/workspace/select', { path: beta })).ok()).toBe(true);
    const betaId = await api.createSession('Beta memory fixture', beta);
    expect((await api.post('/api/workspace/select', { path: alpha })).ok()).toBe(true);
    const alphaId = await api.createSession('Alpha memory fixture', alpha);
    await injectAuthIntoPage(page, auth.bearerToken);
    const show = async (id: string, name: string) => {
      await page.goto('/');
      await waitForAppShell(page, 45_000);
      await page.evaluate(async (id) => {
        const { sessionStore } = await import('/src/lib/stores/sessions.svelte.ts');
        sessionStore.activeSessionId = id;
      }, id);
      await expect(page.locator('.titlebar-project')).toHaveText(name, { timeout: 35_000 });
      await page.getByRole('button', { name: 'Open settings', exact: true }).click();
      const settings = page.getByRole('dialog', { name: 'Settings' });
      await settings.getByRole('button', { name: /^Agent behavior(?:\s|$)/ }).click();
      await expect(
        settings.getByRole('navigation', { name: 'Agent behavior sections' }),
      ).toHaveCount(0);
      await settings.getByRole('button', { name: /^Memory(?:\s|$)/ }).click();
      const editor = settings.getByRole('navigation', { name: 'Memory documents' });
      await expect(editor.getByRole('button', { name: /^Workspace memory(?:\s|$)/ })).toBeVisible({
        timeout: 35_000,
      });
      return { settings, editor };
    };
    const a = await show(alphaId, 'Alpha');
    for (const label of [
      /^Project memory/,
      /^Session memory/,
      /^Universal preferences/,
      /^Project workflow preferences/,
      /^Workspace workflow preferences/,
    ])
      await expect(a.editor.getByRole('button', { name: label })).toBeVisible();
    await a.editor.getByRole('button', { name: /^Workspace memory/ }).click();
    await expect(a.settings.getByText('WORKSPACE_FIXTURE', { exact: true })).toBeVisible();
    await a.settings
      .getByText('Inherited workspace documents (read-only)', { exact: true })
      .click();
    await a.settings.getByRole('button', { name: 'topic.md', exact: true }).click();
    await expect(
      a.settings.getByRole('textbox', { name: 'Inherited document topic.md' }),
    ).toHaveValue('LEGACY_TOPIC_FIXTURE');
    await a.editor.getByRole('button', { name: /^Workspace workflow preferences/ }).click();
    await expect(a.settings.getByText('WORKFLOW_FIXTURE', { exact: true })).toBeVisible();
    await a.editor.getByRole('button', { name: /^Project workflow preferences/ }).click();
    await a.settings.getByRole('button', { name: 'Initialize', exact: true }).click();
    await a.settings.getByRole('button', { name: 'Edit', exact: true }).click();
    await a.settings.getByRole('button', { name: 'Source', exact: true }).click();
    const source = a.settings.getByRole('textbox', {
      name: 'Source of Project workflow preferences',
    });
    await expect(source).toBeEditable();
    await source.fill('ALPHA_PREF_UI');
    await a.settings.getByRole('button', { name: 'Save', exact: true }).click();
    await expect
      .poll(() => readFileSync(join(alpha, '.koryphaios/preferences.md'), 'utf8'))
      .toBe('ALPHA_PREF_UI');
    expect(readFileSync(join(root, '.koryphaios/preferences.md'), 'utf8')).toBe('WORKFLOW_FIXTURE');
    await a.settings.getByRole('button', { name: 'Close settings' }).click();
    expect((await api.post('/api/workspace/select', { path: beta })).ok()).toBe(true);
    const b = await show(betaId, 'Beta');
    await b.editor.getByRole('button', { name: /^Project workflow preferences/ }).click();
    await expect(b.settings.getByRole('button', { name: 'Initialize', exact: true })).toBeVisible();
    await b.editor.getByRole('button', { name: /^Workspace workflow preferences/ }).click();
    await expect(b.settings.getByText('WORKFLOW_FIXTURE', { exact: true })).toBeVisible();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
