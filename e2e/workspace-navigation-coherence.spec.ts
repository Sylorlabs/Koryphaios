import { test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createAuthSession, injectAuthIntoPage } from './helpers/auth';
import { ApiClient } from './helpers/api';
import { E2E_BACKEND_URL } from './helpers/urls';
import { waitForAppShell } from './helpers/app-shell';

test('command navigation uses workspace tabs, accurate local Git paths and embedded schedules', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kory-nav-ui-')));
  const project = join(root, 'Project');
  mkdirSync(project);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project });
  writeFileSync(join(project, 'file.txt'), 'base');
  writeFileSync(join(project, 'rename.txt'), 'rename me');
  git('init', '-q');
  git('add', '.');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '-qm',
    'fixture',
  );
  mkdirSync(join(project, 'untracked'));
  writeFileSync(join(project, 'untracked', 'one.txt'), 'one');
  writeFileSync(join(project, 'untracked', 'two spaces.txt'), 'two');
  writeFileSync(join(project, 'file.txt'), 'index');
  git('add', '--', 'file.txt');
  writeFileSync(join(project, 'file.txt'), 'worktree');
  git('mv', 'rename.txt', 'renamed file.txt');
  const { bearerToken } = await createAuthSession(request);
  const api = new ApiClient(request, E2E_BACKEND_URL, bearerToken);
  let sid: string | undefined;
  try {
    expect((await api.post('/api/workspace/open', { root })).ok()).toBe(true);
    expect((await api.post('/api/workspace/select', { path: project })).ok()).toBe(true);
    sid = await api.createSession('Navigation fixture', project);
    const id = sid;
    // Controlled local PR response: never fetch GitHub, never send failure comments.
    let prReads = 0;
    await page.route('**/api/sessions/' + id + '/pull-request/status?*', async (route) => {
      prReads++;
      expect(route.request().method()).toBe('GET');
      await route.fulfill({
        json: {
          ok: true,
          data: {
            linked: true,
            status: {
              number: 7,
              repository: 'fixture/repo',
              url: 'https://example.test/pr/7',
              title: 'Fixture pull request',
              state: 'open',
              draft: false,
              reviewDecision: 'changes_requested',
              mergeable: 'conflicting',
              checks: [{ name: 'Synthetic check', source: 'check-run', state: 'failure' }],
              failingCheckCount: 1,
              pendingCheckCount: 0,
              reviews: [],
              comments: [
                { id: 'fixture-c', author: 'Fixture reviewer', body: 'Synthetic review note' },
              ],
              observedAt: 1,
              signature: 'fixture',
            },
          },
        },
      });
    });
    await injectAuthIntoPage(page, bearerToken);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await waitForAppShell(page, 40_000);
    await page.evaluate(async (id) => {
      const { sessionStore } = await import('/src/lib/stores/sessions.svelte.ts');
      sessionStore.activeSessionId = id;
    }, id);
    await expect(page.locator('.titlebar-project')).toHaveText('Project', { timeout: 45_000 });
    const tabs = page.getByRole('tablist', { name: 'Workspace tabs' });
    const tab = (name: string) => tabs.getByRole('tab', { name, exact: true });
    const command = async (label: string) => {
      await page.getByRole('button', { name: 'Command Palette' }).click();
      await page.getByPlaceholder('Type a command or search...').fill(label);
      await page.getByRole('button', { name: new RegExp('^' + label) }).click();
    };
    await command('Rewind');
    await expect(page.getByRole('dialog', { name: 'Rewind' })).toBeVisible();
    await page.getByRole('button', { name: 'Close Rewind' }).click();
    const composer = page.getByTestId('composer-input');
    await composer.fill('/rewind');
    await composer.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Rewind' })).toBeVisible();
    await page.getByRole('button', { name: 'Close Rewind' }).click();
    await command('Toggle Terminal');
    await expect(tab('Terminal')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('[data-view=terminal]').getByTestId('terminal-panel')).toBeVisible({
      timeout: 35_000,
    });
    await command('Toggle Terminal');
    await expect(tab('Main chat')).toHaveAttribute('aria-selected', 'true');
    await expect(tab('Terminal')).toBeVisible();
    await command('Toggle PR Status');
    await expect(tab('Changes')).toHaveAttribute('aria-selected', 'true');
    const changes = page.locator('[data-view=changes]');
    await expect(changes.getByText('Fixture pull request')).toBeVisible();
    await expect(changes.getByText('Synthetic check')).toBeVisible();
    await expect(changes.getByText('Synthetic review note')).toBeVisible();
    expect(prReads).toBeGreaterThan(0);
    await changes.getByRole('button', { name: 'Files', exact: true }).click();
    await expect(changes.getByTestId('workspace-changed-file-count')).toHaveText(
      '4 changed files',
      { timeout: 30_000 },
    );
    await expect(
      changes.getByRole('button', { name: 'View diff for file.txt (staged)' }),
    ).toBeVisible();
    await expect(
      changes.getByRole('button', { name: 'View diff for file.txt', exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId('preview-changed-file-count')).toHaveText('4', {
      timeout: 30_000,
    });
    await page.getByRole('button', { name: 'New workspace tab' }).click();
    await page.getByRole('menuitem', { name: 'Scheduled tasks', exact: true }).click();
    await expect(tab('Scheduled tasks')).toHaveAttribute('aria-selected', 'true');
    await expect(
      page.locator('[data-view=schedules]').getByRole('region', { name: 'Scheduled tasks' }),
    ).toBeVisible();
    await expect(page.getByText('This chat has no scheduled tasks.')).toBeVisible();
    await page.getByRole('button', { name: 'Refresh scheduled tasks' }).click();
    await expect(page.getByText('This chat has no scheduled tasks.')).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'Scheduled tasks' })).toHaveCount(0);
    await tab('Main chat').click();
    await page.getByRole('button', { name: 'Chat menu for Navigation fixture' }).click();
    const menu = page.getByRole('menu', { name: 'Actions for Navigation fixture' });
    await expect(menu.getByRole('menuitem', { name: /Fork chat/ })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /Scheduled tasks/ })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'New workspace tab' }).click();
    await page.getByRole('menuitem', { name: 'New side chat', exact: true }).click();
    const sideComposer = page
      .locator('[data-view=chat]:not([hidden])')
      .getByTestId('composer-input');
    await expect(sideComposer).toBeVisible({ timeout: 35_000 });
    await sideComposer.fill('/rewind');
    await sideComposer.press('Enter');
    await expect(
      page.getByText(
        'Rewind is available when this chat is opened from the sidebar. Save this side chat first if needed.',
      ),
    ).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'Rewind' })).toHaveCount(0);
    await expect(sideComposer).toHaveValue('');
    // The older command aliases must also be consumed locally, never forwarded
    // to the parent or any provider.
    await sideComposer.fill('/time-travel');
    await sideComposer.press('Enter');
    await expect(sideComposer).toHaveValue('');
    await expect(page.getByRole('dialog', { name: 'Rewind' })).toHaveCount(0);
  } finally {
    if (sid) {
      const result = await api
        .getJson<{ terminals: Array<{ id: string }> }>('/api/terminals?sessionId=' + sid)
        .catch(() => ({ terminals: [] }));
      for (const terminal of result.terminals)
        await api.delete('/api/terminals/' + terminal.id + '?sessionId=' + sid).catch(() => {});
    }
    rmSync(root, { recursive: true, force: true });
  }
});
