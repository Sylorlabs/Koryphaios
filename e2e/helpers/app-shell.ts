import { expect, type Page } from '@playwright/test';

/**
 * Waits until the flattened application shell is interactive. The legacy
 * #main-content wrapper no longer exists; the settings control is stable across
 * chat/notes layouts and cannot render before the shell has bootstrapped.
 */
export async function waitForAppShell(page: Page, timeout = 30_000) {
  await expect(page.getByRole('button', { name: 'Open settings', exact: true })).toBeVisible({
    timeout,
  });
}
