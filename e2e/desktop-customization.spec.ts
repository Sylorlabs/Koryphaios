import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { DesktopCustomization, DesktopUiSettings } from '@koryphaios/shared';
import { waitForAppShell } from './helpers/app-shell';
import { controlledTurnProvider } from './helpers/controlled-turn';
import { test, expect } from './helpers/fixture';

test('desktop changes respect approval, refresh live, survive reload and undo independently of saved settings', async ({
  authenticatedPage: page,
  api,
}) => {
  test.setTimeout(90_000);
  const read = async () => (await api.getJson<{ data: DesktopUiSettings }>('/api/desktop-ui')).data;
  const baseline = await read();
  const revision = baseline.customization?.revision ?? 0;
  const workspace = await mkdtemp(join(tmpdir(), 'kory-desktop-'));
  const homeTitle = 'Welcome to the code aquarium';
  const patch: DesktopCustomization = {
    composer: {
      radius: 23,
      fontSize: 18,
      sendColor: '#36B4AD',
      sendRadius: 17,
      placeholder: 'Ask the aquarium',
    },
    background: { kind: 'aquarium', count: 7 },
    buttons: [
      {
        action: 'insert',
        label: 'Draft review',
        text: 'review my changes.',
        variant: 'solid',
        color: '#36B4AD',
        radius: 17,
        glyph: '✦',
      },
      { action: 'settings', label: 'Edit look', section: 'appearance' },
      { action: 'settings', label: 'Edit greeting', section: 'welcome' },
    ],
  };
  const desktop = (action: string) => ({
    tool: 'manage_desktop_ui',
    input: { action, revision, patch },
  });
  const model = await controlledTurnProvider(api, (_visit, index) => {
    switch (index) {
      case 0:
        return desktop('preview');
      case 1:
        return desktop('apply');
      case 2:
        return { text: 'First request complete.' };
      case 3:
        return desktop('apply');
      case 4:
        return {
          tool: 'manage_settings',
          input: { scope: 'welcome', action: 'update', patch: { homeTitle } },
        };
      case 5:
        return {
          tool: 'manage_settings',
          input: { scope: 'chat', action: 'update', patch: { busySendAction: 'queue' } },
        };
      default:
        return { text: 'Second request complete.' };
    }
  });
  patch.providerIcons = [{ provider: model.provider, glyph: '🐠' }];
  let sessionId: string | undefined;
  try {
    const git = (...args: string[]) => promisify(execFile)('git', ['-C', workspace, ...args]);
    // Give the real turn checkpoint a tracked file in this disposable project.
    await writeFile(join(workspace, 'README.md'), 'Desktop customization fixture.\n');
    await git('init', '-q');
    await git('add', 'README.md');
    await git(
      '-c',
      'user.name=Kory fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '-qm',
      'Fixture',
    );
    sessionId = await api.createSession('Desktop changes', workspace);
    await page.goto('/');
    await waitForAppShell(page);
    await page.locator(`[data-session-id="${sessionId}"] [data-chat-open]`).click();
    const picker = page.locator('.model-picker-trigger');
    await picker.click();
    await page.getByRole('searchbox', { name: 'Search quick models' }).fill('delivery-fixture');
    await page
      .getByTestId('model-picker-list')
      .locator(`button[data-model-value="${model.model}"]`)
      .click();
    const input = page.getByTestId('composer-input');
    const actions = page.getByRole('group', { name: 'Custom actions' });
    const fish = page.locator('.backdrop .swim');
    const icon = picker.getByRole('img', { name: model.provider + ' custom icon' });
    const send = async (text: string) => {
      await input.fill(text);
      const button = page.getByTestId('composer-primary-action');
      await expect(button).toContainText('Send');
      await button.click();
    };
    const feed = page.getByRole('region', { name: 'Chat feed' });
    const permission = page
      .getByTestId('composer-permission-control')
      .getByRole('button', { name: /^Permissions:/ });
    await expect(permission).toHaveAccessibleName('Permissions: Guarded');
    await send('Preview the aquarium with buttons, then ask to apply it.');
    const reject = page.getByRole('button', { name: 'Reject', exact: true });
    await expect(reject).toBeVisible({ timeout: 15000 });
    expect(model.visits[0].tools).toContain('manage_desktop_ui');
    const preview = JSON.parse(model.visits[1].results.at(-1)!.content);
    expect(JSON.parse(preview.output)).toMatchObject({
      saved: false,
      preview: patch,
      permissionMode: 'guarded',
      revision,
    });
    expect((await read()).customization).toEqual(baseline.customization);
    await expect(actions).toHaveCount(0);
    await reject.click();
    await expect(feed.getByText('First request complete.', { exact: true })).toBeVisible();
    expect(model.visits[2].results.at(-1)?.content).toContain('rejected');
    expect((await read()).customization).toEqual(baseline.customization);

    await permission.click();
    const changed = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/sessions/' + sessionId &&
        response.request().method() === 'PATCH' &&
        response.request().postDataJSON()?.agentOverrides?.permissionMode === 'yolo',
    );
    await page.getByRole('menuitemradio', { name: /^YOLO/ }).click();
    expect((await changed).ok()).toBe(true);
    await expect(permission).toHaveAccessibleName('Permissions: YOLO');
    await send(
      'Apply the aquarium, buttons and icon, update my welcome heading and queue messages in this chat while working.',
    );
    await expect(feed.getByText('Second request complete.', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    expect(model.errors).toEqual([]);
    expect(model.visits[4].tools).toContain('manage_settings');
    expect((await read()).customization).toMatchObject({ current: patch, revision: revision + 1 });
    const checkApplied = async () => {
      await expect(input).toHaveAttribute('placeholder', 'Ask the aquarium');
      await expect(input).toHaveCSS('font-size', '18px');
      await expect(page.locator('.composer-card')).toHaveCSS('border-radius', '23px');
      await expect(fish).toHaveCount(7);
      await expect(icon).toHaveText('🐠');
      await expect(actions).toBeVisible();
      const button = actions.getByRole('button', { name: /^Draft review/ });
      await expect(button).toContainText('✦');
      await expect(button.locator('.action-face')).toHaveCSS('border-radius', '17px');
      await expect(button.locator('.action-face')).toHaveCSS('color', 'rgb(0, 0, 0)');
    };
    await checkApplied();
    await expect(fish.first()).toHaveCSS('animation-play-state', 'running');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(fish.first()).toHaveCSS('animation-play-state', 'paused');
    await input.fill('Please ');
    await expect(page.getByTestId('composer-primary-action')).toHaveCSS('border-radius', '17px');
    await actions.getByRole('button', { name: /^Draft review/ }).click();
    await expect(input).toHaveValue('Please review my changes.');
    await input.fill('');
    const settings = page.getByRole('dialog', { name: 'Settings' });
    await actions.getByRole('button', { name: /^Edit greeting/ }).click();
    await expect(settings.getByLabel('Heading', { exact: true })).toHaveValue(homeTitle);
    await settings.getByRole('button', { name: 'Chat Current chat', exact: true }).click();
    await expect(settings.getByRole('combobox', { name: 'Send while working' })).toContainText(
      'Queue',
    );

    await page.reload();
    await waitForAppShell(page);
    await checkApplied();
    await actions.getByRole('button', { name: /^Edit look/ }).click();
    const overrides = settings.getByRole('region', { name: 'Desktop customizations' });
    const undo = overrides.getByRole('button', { name: 'Undo last change' });
    await undo.click();
    await expect(undo).toBeDisabled();
    await expect(actions).toHaveCount(0);
    await expect(fish).toHaveCount(0);
    await expect(icon).toHaveCount(0);
    await expect(input).not.toHaveAttribute('placeholder', 'Ask the aquarium');
    const restored = await read();
    expect(restored.customization?.current).toEqual(baseline.customization?.current ?? {});
    expect(restored.welcome.homeTitle).toBe(homeTitle);
    expect(model.visits).toHaveLength(7);
  } finally {
    await page.close().catch(() => undefined);
    try {
      const current = await read();
      if (current.customization?.revision === revision + 1) {
        await api.postJson('/api/desktop-ui/customization', {
          action: 'undo',
          revision: revision + 1,
        });
      }
      if (current.welcome.homeTitle === homeTitle) {
        expect((await api.put('/api/desktop-ui/welcome', baseline.welcome)).ok()).toBe(true);
      }
      if (sessionId) {
        expect((await api.delete('/api/sessions/' + sessionId)).ok()).toBe(true);
        expect((await api.post('/api/workspace/projects/close', { path: workspace })).ok()).toBe(
          true,
        );
      }
    } finally {
      await model.close();
      await rm(workspace, { recursive: true, force: true });
    }
  }
});
