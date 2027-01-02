import { test, expect } from './helpers/fixture';
import { waitForAppShell } from './helpers/app-shell';
import { join } from 'node:path';

test('desktop branches appear after pairing and keep same-named folders on their own machines', async ({
  authenticatedPage: page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const desktops = ['Studio Mac', 'Build laptop'].map((name, i) => ({
    id: String(i + 1).repeat(64),
    name,
    os: 'Desktop',
    kind: 'desktop',
    online: true,
  }));
  const local = { id: 'local', name: 'This desktop', os: 'macOS', kind: 'desktop' };
  let paired = false;
  const requests: [string, string, unknown][] = [];
  await page.route('**/api/compute-nodes', (route) =>
    route.fulfill({ json: { ok: true, data: { nodes: [] } } }),
  );
  await page.route('**/api/devices**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const reply = (data: unknown) => route.fulfill({ json: { ok: true, data } });
    if (!path.endsWith('/rpc')) {
      return reply({
        local,
        connected: true,
        peers: [{ id: 'tablet', kind: 'mobile', name: 'Tablet' }, ...(paired ? desktops : [])],
        requests: [],
      });
    }
    const desktop = desktops.find((peer) => path.includes(peer.id))!;
    const { operation, input } = route.request().postDataJSON();
    requests.push([desktop.name, operation, input]);
    const chat = {
      id: 'same',
      title: 'Set up previews',
      deviceId: desktop.id,
      deviceName: desktop.name,
      workspaceName: 'Mobile',
    };
    if (operation === 'machine_tree')
      return reply({
        deviceId: desktop.id,
        truncated: false,
        workspaces: [
          {
            id: 'same-root',
            name: 'Design',
            chats: [],
            projects: [{ id: 'same-project', name: 'Mobile', chats: [chat] }],
          },
        ],
      });
    if (operation === 'create_chat') return reply(chat);
    if (operation === 'open_chat' || operation === 'snapshot')
      return reply({ chat, messages: [], run: null, question: null, review: null });
    if (operation === 'workbench')
      return reply({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, data: [], processes: [] }),
      });
    return reply([]);
  });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  await waitForAppShell(page);
  const toggle = (name: string) => page.getByRole('button', { name, exact: true });
  const studio = page.getByRole('region', { name: desktops[0].name, exact: true });
  const laptop = page.getByRole('region', { name: desktops[1].name, exact: true });
  const reload = () =>
    page.evaluate(async () => {
      const { deviceStore } = await import('/src/lib/stores/devices.svelte.ts');
      await deviceStore.load();
    });
  await reload();
  await expect(toggle('Collapse machine Local')).toHaveCount(0);
  await expect(page.getByTestId('machine-picker')).toHaveCount(0);
  paired = true;
  await reload();
  await toggle('Collapse machine Local').click();
  await expect(toggle('Expand machine Local')).toBeVisible();
  await toggle('Expand machine Studio Mac').click();
  await expect(studio.getByText('Set up previews')).toBeVisible();
  expect(requests.filter((r) => r[1] === 'machine_tree').map((r) => r[0])).toEqual(['Studio Mac']);
  await toggle('Expand machine Build laptop').click();
  await expect(laptop.getByText('Set up previews')).toBeVisible();
  await page.mouse.move(600, 75);
  if (process.env.KORY_UI_SHOTS)
    await page
      .locator('.desktop-sidebar-content')
      .screenshot({ path: join(process.env.KORY_UI_SHOTS, 'machines.png') });
  await toggle('Collapse project Mobile on Studio Mac').click();
  await expect(studio.getByText('Set up previews')).toHaveCount(0);
  await expect(laptop.getByText('Set up previews')).toBeVisible();
  await toggle('Collapse workspace Design on Build laptop').click();
  await expect(laptop.getByText('Mobile')).toHaveCount(0);
  await toggle('Expand workspace Design on Build laptop').click();
  await laptop.getByText('Set up previews').click();
  await expect
    .poll(() => requests.find((r) => r[1] === 'open_chat'))
    .toEqual(['Build laptop', 'open_chat', { sessionId: 'same' }]);
  await toggle('New chat in Mobile on Studio Mac').click();
  await expect
    .poll(() => requests.find((r) => r[1] === 'create_chat'))
    .toEqual(['Studio Mac', 'create_chat', { workspaceId: 'same-project' }]);
  await expect(studio.getByRole('button', { name: 'Set up previews' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  const search = page.getByLabel('Search chats and folders');
  await search.fill('unrelated');
  await expect(studio.getByText('Set up previews')).toHaveCount(0);
  await search.fill('previews');
  await expect(studio.getByText('Set up previews')).toBeVisible();
  await search.clear();
  await page.evaluate(async () => {
    const { deviceStore } = await import('/src/lib/stores/devices.svelte.ts');
    deviceStore.closeChat();
  });
  paired = false;
  await reload();
  await expect(studio).toHaveCount(0);
  await expect(toggle('Collapse machine Local')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('compute targets appear only after pairing and open their configuration', async ({
  authenticatedPage: page,
  api,
}) => {
  const id = await api.createSession('Local task');
  const host = { id: 'local', name: 'Local', is_local: true, online: true, manifest: null };
  const node = {
    id: 'node',
    name: 'Build server',
    online: true,
    is_local: false,
    manifest: {
      capacity: { available: { cpus: 4, ram_mb: 4096 } },
      targets: [
        {
          id: 'vm',
          node_id: 'node',
          display_name: 'Linux VM',
          icon_id: 'linux',
          os_family: 'linux',
          isolation: 'vm',
          available: true,
          gui_capable: false,
          default_cpus: 2,
          default_ram_mb: 2048,
          min_ram_mb: 1024,
          boot_estimate_sec: 12,
        },
      ],
    },
  };
  let paired = false;
  await page.route('**/api/compute-nodes', (route) =>
    route.fulfill({ json: { ok: true, data: { nodes: paired ? [host, node] : [host] } } }),
  );
  await page.goto('/');
  await waitForAppShell(page);
  await page.evaluate(async (id) => {
    const { sessionStore } = await import('/src/lib/stores/sessions.svelte.ts');
    sessionStore.activeSessionId = id;
  }, id);
  const reload = () =>
    page.evaluate(async () => {
      const { computeNodesStore } = await import('/src/lib/stores/compute-nodes.svelte.ts');
      await computeNodesStore.load();
    });
  const picker = page.getByTestId('machine-picker');
  const server = page.getByRole('region', { name: 'Build server' });
  await reload();
  await expect(picker).toHaveCount(0);
  await expect(server).toHaveCount(0);
  paired = true;
  await reload();
  await server.getByRole('button', { name: 'Expand machine Build server' }).click();
  await server.getByRole('button', { name: 'Linux VM' }).click();
  await expect(picker.getByRole('button', { name: 'Start Linux VM' })).toBeVisible();
  paired = false;
  await reload();
  await expect(picker).toHaveCount(0);
  await expect(server).toHaveCount(0);
});

test('machine dots follow the visible name and report live connection changes', async ({
  authenticatedPage: page,
}) => {
  const long = 'A desktop with an unusually long display name';
  const peers = [
    { name: 'Work PC', os: 'Windows', iconId: 'windows11', online: true },
    { name: 'Home lab', os: 'Linux', iconId: 'ubuntu', online: false },
    { name: long, os: 'macOS', iconId: 'macos', online: true },
  ].map((peer, i) => ({ ...peer, id: String(i + 1).repeat(64), kind: 'desktop' }));
  const local = { id: 'local', name: 'Studio', os: 'macOS', iconId: 'macos', kind: 'desktop' };
  let authenticationRequired = false;
  let access = true;
  const node = {
    id: 'render',
    name: 'Render',
    is_local: false,
    online: false,
    authentication_required: true,
    manifest: null,
  };
  await page.route('**/api/devices', (route) =>
    route.fulfill({
      json: {
        ok: true,
        data: {
          local,
          connected: !authenticationRequired,
          authenticationRequired,
          accountWideDeviceAccess: access,
          peers,
          requests: [],
        },
      },
    }),
  );
  await page.route('**/api/compute-nodes', (route) =>
    route.fulfill({ json: { ok: true, data: { nodes: [node] } } }),
  );
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  await waitForAppShell(page);
  const machine = (name: string) => page.getByRole('region', { name, exact: true });
  const dot = (name: string) => machine(name).locator('[data-machine-status]');
  const refresh = () =>
    page.evaluate(async () => {
      const { deviceStore } = await import('/src/lib/stores/devices.svelte.ts');
      const { computeNodesStore } = await import('/src/lib/stores/compute-nodes.svelte.ts');
      await Promise.all([deviceStore.load(), computeNodesStore.load()]);
    });
  const tooltip = page.locator('#kory-global-tooltip');
  await machine('Local').getByRole('button', { name: 'Collapse machine Local' }).click();
  for (const [name, label, token] of [
    ['Local', 'Online', 'success'],
    ['Work PC', 'Online', 'success'],
    ['Home lab', 'Offline', 'error'],
    [long, 'Online', 'success'],
    ['Render', 'Sign-in required', 'warning'],
  ]) {
    const marker = dot(name);
    await expect(marker).toBeVisible();
    await expect(marker).toHaveAttribute('aria-label', label);
    await expect(machine(name).locator('.disclosure')).toHaveAccessibleDescription(label);
    const metrics = await marker.evaluate((element, token) => {
      const text = element.previousElementSibling!;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const probe = document.createElement('span');
      probe.style.color = style.getPropertyValue('--color-' + token);
      element.append(probe);
      const expected = getComputedStyle(probe).color;
      probe.remove();
      return {
        // Compare layout pixels, independent of the desktop's CSS zoom.
        gap:
          (rect.left - text.getBoundingClientRect().right) /
          (Number(style.getPropertyValue('--app-css-zoom')) || 1),
        truncated: text.scrollWidth > text.clientWidth,
        matchesColor: style.backgroundColor === expected,
      };
    }, token);
    expect(metrics.gap).toBeCloseTo(5);
    expect(metrics.truncated).toBe(name === long);
    expect(metrics.matchesColor).toBe(true);
    await marker.hover();
    await expect(tooltip).toHaveText(label);
  }
  if (process.env.KORY_UI_SHOTS) {
    await page.mouse.move(570, 60);
    const sidebar = await page.locator('.desktop-sidebar-content').boundingBox();
    if (sidebar) {
      const clip = { ...sidebar, height: 332 };
      await page.screenshot({ path: join(process.env.KORY_UI_SHOTS, 'machine-status.png'), clip });
      await dot('Work PC').hover();
      await expect(tooltip).toHaveText('Online');
      await page.screenshot({ path: join(process.env.KORY_UI_SHOTS, 'machine-hover.png'), clip });
    }
  }
  await dot('Render').hover();
  node.authentication_required = false;
  await refresh();
  await expect(tooltip).toHaveText('Offline');
  node.online = true;
  await refresh();
  await expect(tooltip).toHaveText('Online');
  await dot('Work PC').hover();
  access = false;
  await refresh();
  await expect(tooltip).toHaveText('Online');
  access = true;
  authenticationRequired = true;
  peers[0].online = false;
  await refresh();
  await expect(tooltip).toHaveText('Sign-in required');
  await expect(dot('Local')).toHaveAttribute('aria-label', 'Online');
  await expect(
    machine('Work PC').getByRole('button', { name: 'New chat on Work PC' }),
  ).toBeDisabled();
  authenticationRequired = false;
  peers[0].online = true;
  await refresh();
  await expect(tooltip).toHaveText('Online');
});
