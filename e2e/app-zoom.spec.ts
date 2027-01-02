import { waitForAppShell } from './helpers/app-shell';
import { expect, test } from './helpers/fixture';

test('zoom shortcuts reveal a centered control with exact custom percentages', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/?demo=1');
  await waitForAppShell(page);
  const panel = page.getByRole('form', { name: 'Interface zoom' });
  const input = panel.getByRole('textbox', { name: 'Zoom percentage' });
  const appZoom = () =>
    page.evaluate(() => document.documentElement.style.getPropertyValue('--app-zoom'));
  await expect.poll(appZoom).toBe('0.65');
  await expect(panel).toBeHidden();

  await page.keyboard.press('Control+Equal');
  await expect(input).toHaveValue('110%');
  const box = (await panel.boundingBox())!;
  expect(Math.abs(box.x + box.width / 2 - 640)).toBeLessThan(2);
  expect(box.y).toBeLessThan(100);
  await page.keyboard.press('Meta+Minus');
  await expect(input).toHaveValue('100%');

  await input.fill('105.5');
  await panel.getByRole('button', { name: 'Apply zoom percentage' }).click();
  await expect(input).toHaveValue('105.5%');
  await expect.poll(appZoom).toBe('0.68575');
  await page.reload();
  await waitForAppShell(page);
  await expect.poll(appZoom).toBe('0.68575');

  await page.keyboard.press('ControlOrMeta+Minus');
  await expect(input).toHaveValue('100%');
  await panel.getByRole('button', { name: 'Zoom in' }).click();
  await expect(input).toHaveValue('110%');
  await panel.getByRole('button', { name: 'Zoom out' }).click();
  await expect(input).toHaveValue('100%');
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();

  const renderZoom = () =>
    page.evaluate(() => document.documentElement.style.getPropertyValue('--app-render-zoom'));
  await expect.poll(renderZoom).toBe('0.65');
  await page.setViewportSize({ width: 1920, height: 1350 });
  await expect.poll(renderZoom).toBe('0.975');
  await expect.poll(appZoom).toBe('0.65');
  await page.keyboard.press('ControlOrMeta+Equal');
  await expect(input).toHaveValue('110%');
  await expect.poll(renderZoom).toBe('1.0725');
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect.poll(renderZoom).toBe('0.715');
  await expect(input).toHaveValue('110%');
});

test('pinch magnifies the viewport around the gesture without changing app zoom', async ({
  authenticatedPage: page,
}) => {
  await page.goto('/');
  await waitForAppShell(page);

  const appZoom = () =>
    page.evaluate(() => document.documentElement.style.getPropertyValue('--app-zoom'));
  await page.keyboard.press('ControlOrMeta+Digit0');
  await page.keyboard.press('ControlOrMeta+Equal');
  await expect.poll(appZoom).toBe('0.715');

  const viewport = () =>
    page.evaluate(() => {
      const visual = window.visualViewport!;
      return {
        scale: visual.scale,
        x: visual.offsetLeft,
        y: visual.offsetTop,
        width: visual.width,
        height: visual.height,
        layoutWidth: document.documentElement.clientWidth,
        layoutHeight: document.documentElement.clientHeight,
      };
    });
  const before = await viewport();
  const x = Math.floor(before.width * 0.65);
  const y = Math.floor(before.height * 0.6);
  const cdp = await page.context().newCDPSession(page);
  const pinch = (scaleFactor: number) =>
    cdp.send('Input.synthesizePinchGesture', { x, y, scaleFactor, gestureSourceType: 'mouse' });

  await pinch(1.5);
  await expect.poll(async () => (await viewport()).scale).toBeGreaterThan(1.3);
  const magnified = await viewport();
  expect(magnified.layoutWidth).toBe(before.layoutWidth);
  expect(magnified.layoutHeight).toBe(before.layoutHeight);
  expect(Math.abs(magnified.x + x / magnified.scale - x)).toBeLessThan(3);
  expect(Math.abs(magnified.y + y / magnified.scale - y)).toBeLessThan(3);
  expect(await appZoom()).toBe('0.715');

  await pinch(0.6);
  await expect.poll(async () => (await viewport()).scale).toBe(1);
  expect(await appZoom()).toBe('0.715');
  await page.keyboard.press('ControlOrMeta+Minus');
  await expect.poll(appZoom).toBe('0.65');
});

test('app zoom scales fixed-size icons, text and buttons together at compact levels', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/?demo=1');
  await waitForAppShell(page);
  await page.locator('[data-session-id="s2"] [data-chat-open]').click();
  const control = page.getByTestId('composer-reasoning-control').getByRole('button').first();
  const readSizes = () =>
    control.evaluate((button) => {
      const icon = button.querySelector('svg')!;
      const label = button.querySelector('span')!;
      const shell = document.querySelector('.app-shell')!;
      return {
        icon: icon.getBoundingClientRect().width,
        label: label.getBoundingClientRect().height,
        button: button.getBoundingClientRect().height,
        shell: shell.getBoundingClientRect().height,
      };
    });

  const original = await readSizes();
  const worktree = page.getByTestId('composer-worktree-toggle');
  const plan = page.getByRole('button', { name: /^Plan mode/ });
  const chipDimensions = (button: typeof worktree) =>
    button.evaluate((element) => {
      const style = getComputedStyle(element);
      return [element.getBoundingClientRect().height, style.paddingInlineStart];
    });
  expect(await chipDimensions(worktree)).toEqual(await chipDimensions(plan));
  await expect(worktree.locator('svg')).toBeVisible();
  for (const zoom of [0.7, 0.65, 0.6]) {
    await page.evaluate(async (zoom) => {
      const modulePath = '/src/lib/stores/theme.svelte.ts';
      const { theme } = await import(modulePath);
      theme.setZoom(zoom);
    }, zoom);
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.style.getPropertyValue('--app-zoom')),
      )
      .toBe(String(zoom));
    const scaled = await readSizes();
    for (const key of ['icon', 'label', 'button'] as const) {
      expect(Math.abs(scaled[key] - (original[key] * zoom) / 0.65)).toBeLessThan(1.5);
    }
    expect(Math.abs(scaled.shell - original.shell)).toBeLessThan(1);
    const timestamp = page
      .getByRole('row')
      .filter({ hasText: /Refactor authentication/ })
      .first();
    const gutterFits = await timestamp.evaluate((row) => {
      const time = row.firstElementChild as HTMLElement;
      const icon = time.nextElementSibling!;
      const textBounds = document.createRange();
      textBounds.selectNodeContents(time);
      return (
        time.scrollWidth <= time.clientWidth &&
        textBounds.getBoundingClientRect().right < icon.getBoundingClientRect().left
      );
    });
    expect(gutterFits).toBe(true);
  }
  await control.click();
  await expect(page.getByRole('list', { name: 'Reasoning options' })).toBeVisible();
});
