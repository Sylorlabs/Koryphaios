import { expect, test, type Page } from '@playwright/test';
import { resolve } from 'node:path';
import type { ComputerActionResult } from '../shared/src/computer-use';

const origin = 'https://fixture.invalid';

async function run(page: Page, action: Record<string, unknown>, options = {}) {
  const request = { origin, expiresAt: Date.now() + 5000, action, ...options };
  const result = await page.evaluate((input) => {
    const bridge = window as typeof window & { workspaceBrowserAction(request: string): string };
    return bridge.workspaceBrowserAction(input);
  }, JSON.stringify(request));
  return JSON.parse(result) as ComputerActionResult & { error?: string };
}

test.beforeEach(async ({ page }) => {
  await page.route(origin + '/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<p>Fixture page</p>
      <input aria-label="Name"><input type=password value="private" aria-label="Protected">
      <label for="upload">Upload</label><input id="upload" type=file aria-label="File">
      <button onclick="this.textContent='Clicked'">Click</button>
      <section style="height:200vh"></section>`,
    }),
  );
  await page.goto(origin);
  await page.addScriptTag({ path: resolve('desktop/src-tauri/src/workspace_browser_action.js') });
});

test('actions use observed controls without changing focus or leaking restricted inputs', async ({
  page,
}) => {
  const view = await run(page, { kind: 'observe' });
  expect(view.text).toContain('Fixture page');
  expect(JSON.stringify(view)).not.toContain('private');
  expect(view.elements?.map((e) => e.name)).toEqual(['Name', 'Click']);
  const [field, button] = view.elements!;
  const text = 'She said "hi" and typed ${example}';
  const typed = await run(page, { kind: 'type', elementId: field.elementId, text });
  expect(typed.error).toBeUndefined();
  await expect(page.getByLabel('Name')).toHaveValue(text);
  await expect(page.getByLabel('Name')).not.toBeFocused();
  for (const label of ['Protected', 'File']) {
    const bounds = await page.getByLabel(label).boundingBox();
    expect((await run(page, { kind: 'click', x: bounds!.x + 2, y: bounds!.y + 2 })).error).toMatch(
      /restricted/,
    );
  }
  expect((await run(page, { kind: 'click', elementId: button.elementId })).error).toBeUndefined();
  await expect(page.locator('button')).toHaveText('Clicked');
  expect((await run(page, { kind: 'scroll', delta: 2 })).error).toBeUndefined();
  expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);
});

test('trusted user input pauses mutations until a new observation, which retires old handles', async ({
  page,
}) => {
  const view = await run(page, { kind: 'listElements' });
  const click = { kind: 'click', elementId: view.elements![1].elementId };
  await page.getByLabel('Name').click();
  expect((await run(page, click)).interference?.kind).toBe('user-input');
  expect((await run(page, click)).interference?.kind).toBe('user-input');
  await expect(page.locator('button')).toHaveText('Click');
  const next = await run(page, { kind: 'observe' });
  expect((await run(page, click)).error).toMatch(/unavailable/);
  const result = await run(page, {
    kind: 'key',
    key: 'Enter',
    elementId: next.elements![1].elementId,
  });
  expect(result.error).toBeUndefined();
  await expect(page.locator('button')).toHaveText('Clicked');
});

test('origin changes, expired commands, and stale fields cannot perform actions', async ({
  page,
}) => {
  const view = await run(page, { kind: 'listElements' });
  const click = { kind: 'click', elementId: view.elements![1].elementId };
  expect((await run(page, click, { origin: 'https://different.invalid' })).error).toBeTruthy();
  expect((await run(page, click, { expiresAt: Date.now() - 1 })).error).toBeTruthy();
  await expect(page.locator('button')).toHaveText('Click');
  await page.getByLabel('Name').evaluate((element) => element.setAttribute('type', 'password'));
  expect(
    (await run(page, { kind: 'type', elementId: view.elements![0].elementId, text: 'hello' }))
      .error,
  ).toBeTruthy();
  await expect(page.getByLabel('Name')).toHaveValue('');
});

test('a double-click reaches only the observed tab and never accepts a handle from a sibling', async ({
  page,
  context,
}) => {
  const sibling = await context.newPage();
  await sibling.route(origin + '/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<button ondblclick="this.textContent=\'Done\'">Apply</button>',
    }),
  );
  await sibling.goto(origin);
  await sibling.addScriptTag({
    path: resolve('desktop/src-tauri/src/workspace_browser_action.js'),
  });
  const first = await run(page, { kind: 'listElements' });
  const second = await run(sibling, { kind: 'listElements' });
  const action = { kind: 'doubleClick', elementId: second.elements![0].elementId };
  expect((await run(page, action)).error).toMatch(/unavailable/);
  expect((await run(sibling, action)).error).toBeUndefined();
  await expect(sibling.locator('button')).toHaveText('Done');
  await expect(page.locator('button')).toHaveText(first.elements![1].name!);
});
