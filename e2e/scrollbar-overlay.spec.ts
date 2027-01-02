import { test, expect } from '@playwright/test';
import { createAuthSession, injectAuthIntoPage } from './helpers/auth';
import { E2E_BACKEND_URL } from './helpers/urls';

// Real application/auth; no live provider or user workspace is required.
test('opening a menu does not resize unrelated scroll regions', async ({ page }) => {
  const auth = await createAuthSession(page.request, E2E_BACKEND_URL);
  await injectAuthIntoPage(page, auth.bearerToken);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'File', exact: true })).toBeVisible({
    timeout: 30000,
  });

  await page.evaluate(() => {
    const scroller = document.createElement('div');
    scroller.className = 'feed-scroll';
    scroller.dataset.testid = 'overlay-scroll-fixture';
    scroller.style.cssText =
      'position:fixed;left:0;top:0;width:240px;height:160px;overflow-y:scroll;z-index:10001';
    const content = document.createElement('div');
    content.dataset.testid = 'overlay-scroll-content';
    content.style.height = '640px';
    scroller.append(content);
    document.body.append(scroller);
  });

  const geometry = () =>
    page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>(
        '[data-testid="overlay-scroll-fixture"]',
      )!;
      const content = document.querySelector<HTMLElement>(
        '[data-testid="overlay-scroll-content"]',
      )!;
      return {
        clientWidth: scroller.clientWidth,
        contentWidth: content.getBoundingClientRect().width,
      };
    });
  const scrollbarVisibility = () =>
    page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>(
        '[data-testid="overlay-scroll-fixture"]',
      )!;
      return getComputedStyle(scroller, '::-webkit-scrollbar').visibility;
    });
  // Classic scrollbars make a gutter reclaim fail these width assertions;
  // overlay-scrollbar platforms still verify the visibility lifecycle below.
  const initial = await geometry();
  expect(await scrollbarVisibility()).toBe('visible');
  const menuTrigger = page.getByRole('button', { name: 'File', exact: true });
  await menuTrigger.click();
  await expect(page.locator('[data-scrollbar-overlay]').first()).toBeVisible();
  expect(await geometry()).toEqual(initial);
  expect(await scrollbarVisibility()).toBe('hidden');
  await menuTrigger.click();
  await expect(page.locator('[data-scrollbar-overlay]')).toHaveCount(0);
  expect(await geometry()).toEqual(initial);
  expect(await scrollbarVisibility()).toBe('visible');
});
