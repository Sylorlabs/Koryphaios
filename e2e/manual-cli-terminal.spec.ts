import { test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { delimiter, join } from 'node:path';
import { createAuthSession, injectAuthIntoPage } from './helpers/auth';
import { ApiClient } from './helpers/api';
import { E2E_BACKEND_URL } from './helpers/urls';
import { waitForAppShell } from './helpers/app-shell';
import type { TerminalInfo } from '@koryphaios/shared';

test('explicit manual CLI starts visible foreground in the project and accepts actual keys', async ({
  page,
  request,
}) => {
  // This spec is opt-in and will NEVER click launch unless a known local
  // harmless fixture is first on PATH. It does not exercise a real provider.
  const fixtureDir = process.env.KORY_E2E_MANUAL_CLI_FIXTURE;
  test.skip(
    !fixtureDir || process.platform === 'win32',
    'requires disposable POSIX synthetic CLI fixture',
  );
  expect(process.env.PATH?.split(delimiter)[0]).toBe(fixtureDir);
  expect(readFileSync(join(fixtureDir!, 'freebuff'), 'utf8')).toBe(
    readFileSync('e2e/fixtures/manual-cli/freebuff', 'utf8'),
  );
  test.setTimeout(120_000);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kory-manual-cli-ui-')));
  const project = join(root, 'Project');
  mkdirSync(project);
  writeFileSync(join(project, 'README.md'), 'Synthetic terminal fixture only\n');
  execFileSync('/usr/bin/git', ['init', '-q'], { cwd: project });
  execFileSync('/usr/bin/git', ['add', 'README.md'], { cwd: project });
  execFileSync(
    '/usr/bin/git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'fixture'],
    { cwd: project },
  );
  const { bearerToken } = await createAuthSession(request);
  const api = new ApiClient(request, E2E_BACKEND_URL, bearerToken);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let sid: string | undefined;
  try {
    expect((await api.post('/api/workspace/open', { root })).ok()).toBe(true);
    expect((await api.post('/api/workspace/select', { path: project })).ok()).toBe(true);
    sid = await api.createSession('Synthetic visible CLI fixture', project);
    const id = sid;
    await injectAuthIntoPage(page, bearerToken);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await waitForAppShell(page, 30_000);
    await page.evaluate(async (id) => {
      const { sessionStore } = await import('/src/lib/stores/sessions.svelte.ts');
      sessionStore.activeSessionId = id;
    }, id);
    await expect(page.locator('.titlebar-project')).toHaveText('Project', {
      timeout: 45_000,
    });
    const tab = (name: string) =>
      page.getByRole('tablist', { name: 'Workspace tabs' }).getByRole('tab', { name, exact: true });
    await page.getByRole('button', { name: 'New workspace tab' }).click();
    await page.getByRole('menuitem', { name: 'Open terminal', exact: true }).click();
    const panel = page.getByTestId('terminal-panel');
    const list = async () =>
      (await api.getJson<{ terminals: TerminalInfo[] }>(`/api/terminals?sessionId=${id}`))
        .terminals;
    const output = async (tid: string) => {
      const { scrollback } = await api.getJson<{
        scrollback: { data: string };
      }>(`/api/terminals/${tid}/scrollback?sessionId=${id}`);
      return Buffer.from(scrollback.data, 'base64').toString('utf8');
    };
    await expect(panel.getByRole('tab', { name: /Terminal 1/ })).toBeVisible({
      timeout: 35_000,
    });
    const original = (await list())[0]!;
    expect(original.preset).toBeUndefined();
    await panel.getByRole('button', { name: 'Freebuff terminal' }).click();
    await expect(panel.getByRole('tab', { name: /Freebuff terminal/ })).toBeVisible();
    const cli = (await list()).find((t) => t.name === 'Freebuff terminal')!;
    expect(cli).toBeTruthy();
    // Original implementation inserted text but did not start a process.
    // This assertion must go red before the direct foreground fix.
    await expect
      .poll(() => output(cli.id), { timeout: 8_000 })
      .toContain(`KORY_SYNTHETIC_MANUAL_CLI_READY cwd=${project}`);
    expect(cli).toMatchObject({
      scope: 'project',
      cwd: project,
      preset: 'manual-freebuff',
    });
    expect(cli.shell).toBe(realpathSync(join(fixtureDir!, 'freebuff')));
    const xterm = panel.locator('.terminal-view:not(.hidden-view) .xterm');
    await expect(xterm).toBeVisible();
    await expect(xterm.locator('.xterm-helper-textarea')).toBeFocused();
    await page.keyboard.type('keys-register');
    await page.keyboard.press('Enter');
    await expect
      .poll(() => output(cli.id))
      .toContain('KORY_SYNTHETIC_MANUAL_CLI_ECHO=keys-register');
    await expect(xterm).toContainText('KORY_SYNTHETIC_MANUAL_CLI_ECHO=keys-register');
    expect(await output(original.id)).not.toContain('keys-register');
    await tab('Main chat').click();
    await expect(panel).toHaveCount(0);
    expect((await list()).find((t) => t.id === cli.id)?.status).toBe('running');
    await tab('Terminal').click();
    await expect(panel.getByRole('tab', { name: /Freebuff terminal/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(xterm.locator('.xterm-helper-textarea')).toBeFocused();
    await page.keyboard.type('after-hide');
    await page.keyboard.press('Enter');
    await expect.poll(() => output(cli.id)).toContain('KORY_SYNTHETIC_MANUAL_CLI_ECHO=after-hide');
    await expect(xterm).toContainText('KORY_SYNTHETIC_MANUAL_CLI_ECHO=after-hide');
    await page.keyboard.type('exit');
    await page.keyboard.press('Enter');
    await expect
      .poll(async () => (await list()).find((t) => t.id === cli.id)?.status)
      .toBe('exited');
    await expect
      .poll(async () =>
        (await list()).some(
          (t) => t.id !== cli.id && t.scope === 'project' && t.status === 'running',
        ),
      )
      .toBe(true);
    const returned = (await list()).find(
      (t) => t.id !== cli.id && t.scope === 'project' && t.status === 'running',
    )!;
    expect(returned.cwd).toBe(project);
    expect(returned.preset).toBeUndefined();
    await expect(panel.getByRole('tab', { name: /project/i }).last()).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(xterm.locator('.xterm-helper-textarea')).toBeFocused();
    await page.keyboard.type('printf return-ok > return-proof.txt');
    await page.keyboard.press('Enter');
    await expect
      .poll(() => {
        try {
          return readFileSync(join(project, 'return-proof.txt'), 'utf8');
        } catch {
          return '';
        }
      })
      .toBe('return-ok');
    // Click the completed CLI for scrollback; do not reopen it or steal focus
    // from the user's explicit selection.
    await panel.getByRole('tab', { name: /Freebuff terminal/ }).click();
    await expect(panel.getByRole('tab', { name: /Freebuff terminal/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect((await list()).length).toBe(3);
    expect(errors).toEqual([]);
  } finally {
    if (sid) {
      const result = await api
        .getJson<{ terminals: TerminalInfo[] }>(`/api/terminals?sessionId=${sid}`)
        .catch(() => ({ terminals: [] }));
      for (const t of result.terminals)
        await api.delete(`/api/terminals/${t.id}?sessionId=${sid}`).catch(() => {});
    }
    rmSync(root, { recursive: true, force: true });
  }
});
