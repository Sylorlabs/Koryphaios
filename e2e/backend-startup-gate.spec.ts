import { test, expect } from '@playwright/test';
import {
  E2E_BACKEND_URL as BACKEND_URL,
  E2E_FRONTEND_ORIGIN as FRONTEND_ORIGIN,
} from './helpers/urls';
import { waitForAppShell } from './helpers/app-shell';
import { dismissOnboarding } from './helpers/auth';

const corsHeaders = {
  'Access-Control-Allow-Origin': FRONTEND_ORIGIN,
  Vary: 'Origin',
};

/**
 * Verifies the startup gate keeps the application closed, and says why, while
 * the backend health endpoint returns 503.
 *
 * This test intentionally mocks the health endpoint to simulate a backend
 * outage — it tests the FRONTEND startup gate, not the backend.
 */
test('does not render the application when its backend is unavailable', async ({ page }) => {
  test.setTimeout(20_000);

  // The startup boundary must fail closed: no auth or provider request is allowed
  // to begin after the backend health contract fails.
  await page.route('**/api/health', (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      headers: corsHeaders,
      body: JSON.stringify({ ok: false, error: 'backend unavailable' }),
    }),
  );
  let gatedRequests = 0;
  for (const pattern of ['**/api/providers**', '**/api/auth/**']) {
    await page.route(pattern, (route) => {
      gatedRequests++;
      return route.abort();
    });
  }
  await page.goto('/');

  // A backend that is down at launch is reported, not waited on in silence.
  const notice = page.getByRole('alertdialog', { name: 'Koryphaios backend is unavailable' });
  await expect(notice).toBeVisible({ timeout: 10_000 });
  await expect(notice).toContainText('health endpoint returned an error');
  await expect(notice.getByRole('button', { name: 'Retry now' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open settings', exact: true })).toHaveCount(0);
  expect(gatedRequests).toBe(0);
});

/** A backend that accepts the connection but never answers must also be named. */
test('says so when the backend never answers at launch', async ({ page }) => {
  test.setTimeout(30_000);
  await page.route('**/api/health', () => new Promise<void>(() => {}));

  await page.goto('/');

  await expect(page.getByText('The Koryphaios backend is not responding yet.')).toBeVisible({
    timeout: 8_000,
  });
  await expect(
    page.getByRole('alertdialog', { name: 'Koryphaios backend is unavailable' }),
  ).toBeVisible({ timeout: 15_000 });
});

/**
 * Verifies the startup gate opens by itself once the backend comes back.
 * Uses a toggleable mock that flips from 503 to 200.
 */
test('the application starts once the backend returns', async ({ page }) => {
  test.setTimeout(25_000);
  await dismissOnboarding(page);
  let healthy = false;

  await page.route('**/api/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/api/health')) {
      await route.fulfill(
        healthy
          ? {
              status: 200,
              contentType: 'application/json',
              headers: corsHeaders,
              body: JSON.stringify({
                ok: true,
                data: {
                  id: 'koryphaios',
                  version: '1.0.0',
                  pid: 1,
                  compat: { serverStartedAt: 1 },
                },
              }),
            }
          : {
              status: 503,
              contentType: 'application/json',
              headers: corsHeaders,
              body: JSON.stringify({ ok: false }),
            },
      );
      return;
    }
    if (url.includes('/api/auth/session') && route.request().method() === 'POST') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: corsHeaders,
        body: JSON.stringify({ ok: true, data: { bearerToken: 'test-local-token' } }),
      });
      return;
    }
    if (url.includes('/api/auth/me')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: corsHeaders,
        body: JSON.stringify({
          ok: true,
          data: { user: { id: 'local-user', username: 'Local User', isAdmin: true } },
        }),
      });
      return;
    }
    if (url.includes('/api/providers')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: corsHeaders,
        body: '{"ok":true,"data":[]}',
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: corsHeaders,
      body: '{"ok":true,"data":[]}',
    });
  });

  await page.goto('/');
  const notice = page.getByRole('alertdialog', { name: 'Koryphaios backend is unavailable' });
  await expect(notice).toBeVisible({ timeout: 10_000 });

  healthy = true;
  await waitForAppShell(page, 15_000);
  await expect(notice).toHaveCount(0);
});

/**
 * Verifies the REAL backend health endpoint is reachable and returns ok=true.
 * This is a true e2e check that the backend is actually running.
 */
test('real backend health endpoint is reachable and returns ok', async ({ request }) => {
  const res = await request.get(`${BACKEND_URL}/api/health`);
  expect(res.ok(), `Health endpoint should return 200, got ${res.status()}`).toBe(true);
  const body = await res.json();
  expect(body.ok, 'Health response should have ok=true').toBe(true);
  expect(body.data.id, 'Backend should identify itself as koryphaios').toBe('koryphaios');
});
