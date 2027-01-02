import { test, expect } from './helpers/fixture';
import { waitForAppShell } from './helpers/app-shell';
import { join } from 'node:path';
import { mkdir, mkdtemp, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';

test('Names & icons customizes one machine, workspace and linked project without navigating', async ({
  authenticatedPage: page,
  api,
}) => {
  test.setTimeout(75_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const base = await realpath(await mkdtemp(join(tmpdir(), 'kory-identity-')));
  const roots = ['Studio', 'Design'].map((x) => join(base, x));
  const project = join(roots[1], 'Calendar');
  try {
    for (const root of roots) {
      await mkdir(join(root, 'Calendar'), { recursive: true });
      expect((await api.post('/api/workspace/open', { root })).ok()).toBe(true);
    }
    expect((await api.post('/api/workspace/select', { path: project })).ok()).toBe(true);
    const local = { id: 'here', name: 'Studio Mac', os: 'macOS', iconId: 'macos', kind: 'desktop' };
    const peers = [
      ['Build server', 'Linux', 'ubuntu'],
      ['Work PC', 'Windows', 'windows11'],
      ['Home lab', 'Linux', 'linux'],
    ].map(([name, os, iconId], i) => ({
      id: String(i + 1).repeat(64),
      name,
      os,
      iconId,
      kind: 'desktop',
      online: true,
    }));
    await page.route('**/api/compute-nodes', (r) =>
      r.fulfill({ json: { ok: true, data: { nodes: [] } } }),
    );
    await page.route('**/api/devices**', (route) => {
      const path = new URL(route.request().url()).pathname;
      const reply = (data: unknown) => route.fulfill({ json: { ok: true, data } });
      if (!path.endsWith('/rpc')) return reply({ local, connected: true, peers, requests: [] });
      const peer = peers.find((x) => path.includes(x.id))!;
      return reply({
        deviceId: peer.id,
        iconId: peer.iconId,
        truncated: false,
        workspaces: [
          {
            id: 'apps',
            name: 'Apps',
            chats: [],
            projects: [{ id: 'same', name: 'Mobile', chats: [] }],
          },
        ],
      });
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: 'dark' });
    const load = async () => {
      await page.goto('/');
      await waitForAppShell(page);
      await expect(
        page.getByRole('region', { name: 'Local', exact: true }).locator('[data-os-icon="macos"]'),
      ).toBeVisible();
    };
    await load();
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const machine = (name: string) => page.getByRole('region', { name, exact: true });
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
    const close = async () => {
      await button('Close settings').click();
      await expect(settings).toBeHidden();
    };
    const shot = async (name: string) => {
      if (!process.env.KORY_UI_SHOTS) return;
      await page.mouse.move(1330, 60);
      await page.screenshot({ path: join(process.env.KORY_UI_SHOTS, name + '.png') });
    };
    for (const p of peers)
      await expect(machine(p.name).locator('[data-os-icon="' + p.iconId + '"]')).toBeVisible();
    const customize = async (original: string, alias: string, letters: string) => {
      const name = settings.getByRole('textbox', { name: 'Display name' });
      await expect(name).toHaveValue(original);
      await name.fill(alias);
      await button('Custom').click();
      await settings.getByRole('textbox', { name: /Letters & emoji/ }).fill(letters);
      await button('Save changes').click();
      await expect(settings.getByText('Saved on this device.')).toBeVisible();
    };
    await button('Expand machine Build server').click();
    await button('Expand machine Work PC').click();
    await expect(machine('Build server').getByText('Mobile')).toBeVisible();
    await button('Collapse workspace Apps on Work PC').click();
    await shot('machine-icons');
    await button('Collapse machine Build server').click({ button: 'right' });
    await expect(settings.getByRole('combobox', { name: 'Machine' })).toHaveText(/Build server/);
    await shot('machine-settings');
    await settings.getByRole('combobox', { name: 'Machine' }).click();
    await expect(page.getByRole('option', { name: /Home lab/ })).toBeVisible();
    await shot('machine-list');
    await page.getByRole('option', { name: /Build server/ }).click();
    await customize('Build server', 'Build farm', 'BF');
    await button('Workspaces').click();
    await settings.getByRole('combobox', { name: 'Workspace' }).click();
    await expect(page.getByRole('option', { name: /Studio/ }).first()).toBeVisible();
    await page.getByRole('option', { name: /^Design/ }).click();
    await customize('Design', 'Design team', '🌿');
    await close();
    await expect(machine('Build farm').getByText('BF', { exact: true })).toBeVisible();
    await expect(machine('Local').getByText('Design team', { exact: true })).toBeVisible();
    await button('Collapse project Mobile on Build farm').click({ button: 'right' });
    await customize('Mobile', 'Playground', 'PG');
    await close();
    await button('Expand workspace Apps on Work PC').click();
    await expect(machine('Work PC').getByText('Mobile')).toBeVisible();
    await expect(machine('Build farm').getByText('Playground')).toBeVisible();
    await shot('custom-icons');
    await page.reload();
    await waitForAppShell(page);
    await expect(machine('Build farm').getByText('BF', { exact: true })).toBeVisible();
    await machine('Local')
      .getByRole('button', { name: /Collapse workspace Design team/ })
      .click({ button: 'right' });
    await page.getByRole('menuitem', { name: /Edit name and icon/ }).click();
    await expect(settings.getByRole('textbox', { name: 'Display name' })).toHaveValue(
      'Design team',
    );
    await button('Reset to default').click();
    await close();
    await expect(machine('Local').getByText('Design', { exact: true })).toBeVisible();
    await machine('Build farm').hover();
    await button('Edit name and icon for Build farm').click();
    await button('Reset to default').click();
    await close();
    await expect(machine('Build server').locator('[data-os-icon="ubuntu"]')).toBeVisible();
    await button('Expand machine Home lab').click({ button: 'right' });
    const logo = settings.getByRole('combobox', { name: 'Operating system logo' });
    await logo.click();
    await page.getByRole('option', { name: /^Fedora/ }).click();
    await button('Save changes').click();
    await expect(settings.getByText('Saved on this device.')).toBeVisible();
    await close();
    await expect(machine('Home lab').locator('[data-os-icon="fedora"]')).toBeVisible();
    await button('Expand machine Home lab').click({ button: 'right' });
    await expect(logo).toHaveText(/Fedora/);
    await logo.click();
    await page.getByRole('option', { name: /^Automatic/ }).click();
    await button('Save changes').click();
    await close();
    await expect(machine('Home lab').locator('[data-os-icon="linux"]')).toBeVisible();
    expect(
      (await api.getJson<{ data: { selectedProject: string } }>('/api/workspace/state')).data
        .selectedProject,
    ).toBe(project);
    expect(errors).toEqual([]);
  } finally {
    await api.delete('/api/workspace/state').catch(() => {});
    await rm(base, { recursive: true, force: true });
  }
});
