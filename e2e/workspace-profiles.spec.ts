import { test, expect } from './helpers/fixture';
import { waitForAppShell } from './helpers/app-shell';
import { join } from 'node:path';

test('profiles persist locally, and closing an app tab releases its chosen window', async ({
  authenticatedPage: page,
  api,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  const id = await api.createSession('Preview mobile layouts');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await waitForAppShell(page);
  await page.evaluate(async (id) => {
    const { sessionStore } = await import('/src/lib/stores/sessions.svelte.ts');
    sessionStore.activeSessionId = id;
    // Only a generated canvas is available to this test. Never request a real screen.
    const canvas = document.createElement('canvas');
    canvas.width = 480;
    canvas.height = 320;
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
      value: async () => {
        const stream = canvas.captureStream(10);
        const [track] = stream.getVideoTracks();
        Object.defineProperty(track, 'getSettings', {
          value: () => ({ displaySurface: 'window' }),
        });
        Object.assign(window, { testTrack: track });
        canvas.getContext('2d')!.fillRect(0, 0, 480, 320);
        return stream;
      },
    });
  }, id);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const open = async (name: string) => {
    await button('New workspace tab').click();
    await page.getByRole('menuitem', { name, exact: true }).click();
  };
  const shot = async (name: string) => {
    if (process.env.KORY_UI_SHOTS) {
      await page.mouse.move(900, 65);
      await page.screenshot({ path: join(process.env.KORY_UI_SHOTS, name + '.png') });
    }
  };
  await expect(button('New workspace tab')).toBeVisible();
  await expect(page.getByTestId('machine-picker')).toHaveCount(0);
  await open('Show app window');
  await button('New profile').click();
  await page.getByLabel('Profile name').fill('Design review');
  await shot('window-profile');
  await button('Save').click();
  await button('Edit profile').click();
  await page.getByLabel('Profile name').fill('Design notes');
  await button('Save').click();
  await button('Choose window').click();
  const preview = page.getByLabel('Live app window');
  await expect.poll(() => preview.evaluate((el: HTMLVideoElement) => el.videoWidth)).toBe(480);
  const trackState = () =>
    page.evaluate(() => {
      const track = (window as Window & { testTrack: MediaStreamTrack }).testTrack;
      return [track.enabled, track.readyState];
    });
  await expect.poll(trackState).toEqual([true, 'live']);
  await page.getByRole('tab', { name: 'Main chat' }).click();
  await expect.poll(trackState).toEqual([false, 'live']);
  await page.getByRole('tab', { name: /Window sharing on.*Design notes/ }).click();
  await expect.poll(trackState).toEqual([true, 'live']);
  await button('Close Design notes').click();
  await expect.poll(async () => (await trackState())[1]).toBe('ended');
  await open('Show app window');
  await page.getByRole('combobox', { name: 'Window profile' }).click();
  await page.getByRole('option', { name: /Design notes/ }).click();
  await button('Delete profile').click();
  await button('Delete').click();
  await expect(button('Edit profile')).toHaveCount(0);

  await open('New browser tab');
  await button('Browser profiles').click();
  await button('New profile').click();
  await page.getByLabel('Profile name').fill('Preview server');
  await page.getByLabel('Start page').fill('http://localhost:4173/');
  await button('Save profile').click();
  await expect(page.getByRole('combobox', { name: 'Browser profile' })).toContainText(
    'Preview server',
  );
  await shot('browser-profiles');
  await expect(page.locator('iframe[title="Website preview"]')).toHaveCount(0);
  await button('Delete profile').click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete profile' }).click();
  await expect(page.getByText('Profile deleted.')).toBeVisible();
  expect(errors).toEqual([]);
});

test('a custom iOS setup finds devices, switches to automatic and can be removed', async ({
  authenticatedPage: page,
  api,
}) => {
  const id = await api.createSession('Test beta devices');
  await page.goto('/');
  await waitForAppShell(page);
  await page.evaluate(async (id) => {
    const { sessionStore } = await import('/src/lib/stores/sessions.svelte.ts');
    sessionStore.activeSessionId = id;
  }, id);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const add = button('New workspace tab');
  await expect(add).toBeVisible();
  // Mount a desktop workspace with a known beta installation. No real host tools run.
  await button('Notes').click();
  await expect(add).toBeHidden();
  await page.evaluate(() => {
    const path = '/Applications/Xcode-beta.app/Contents/Developer';
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        unregisterCallback: () => {},
        invoke: async (
          name: string,
          args?: { options?: { toolPath?: string; deviceSetPath?: string } },
        ) => {
          if (name === 'list_workspace_simulator_tools') return [{ name: 'Xcode-beta', path }];
          if (name === 'list_workspace_simulators') {
            if (
              args?.options?.toolPath !== path ||
              args.options.deviceSetPath !== '/Custom/Devices'
            )
              return [];
            return [
              { id: 'a', name: 'Phone', state: 'shutdown' },
              { id: 'b', name: 'Test tablet', state: 'shutdown' },
            ];
          }
          return name === 'plugin:event|listen' ? 1 : null;
        },
      },
    });
  });
  await button('Notes').click();
  await add.click();
  await page.getByRole('menuitem', { name: 'iOS Simulator' }).click();
  await button('Simulator settings').click();
  await button('New profile').click();
  await page.getByLabel('Profile name').fill('Beta devices');
  const choose = async (name: string, option: string) => {
    await page.getByRole('combobox', { name, exact: true }).click();
    await page.getByRole('option', { name: new RegExp(option) }).click();
  };
  await choose('Xcode installation', 'Xcode-beta');
  await page.getByPlaceholder('Default device set').fill('/Custom/Devices');
  await button('Find devices').click();
  await choose('Preferred device', 'Test tablet');
  await button('Apply').click();
  const device = page.getByRole('combobox', { name: 'Simulator device' });
  await expect(device).toContainText('Test tablet');
  await choose('Simulator profile', 'Automatic');
  await expect(page.getByText('No available simulators')).toBeVisible();
  await choose('Simulator profile', 'Beta devices');
  await expect(device).toContainText('Test tablet');
  await button('Simulator settings').click();
  await button('Delete profile').click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete profile' }).click();
  await expect(page.getByText('No available simulators')).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Simulator profile' })).toHaveCount(0);
});
