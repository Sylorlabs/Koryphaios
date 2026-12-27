import { test, expect } from '@playwright/test';
import { createAuthSession, injectAuthIntoPage } from './helpers/auth';
import { E2E_BACKEND_URL } from './helpers/urls';
import { createIdleSessionRun } from '../shared/src/run/SessionRun';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('open project activity tracks live outcomes and cross-window chat membership', async ({
  page,
  request,
}) => {
  const auth = await createAuthSession(request);
  // Real folder: selecting a session whose folder does not exist is rejected
  // by the workspace fence (the app clears the active session), which is
  // correct product behavior but not what this spec exercises.
  const projectDir = await mkdtemp(join(tmpdir(), 'kory-project-activity-e2e-'));
  const headers = { Authorization: auth.bearerToken };
  const create = async (title: string) => {
    const response = await request.post(`${E2E_BACKEND_URL}/api/sessions`, {
      headers,
      data: { title, workingDirectory: projectDir },
    });
    expect(response.ok()).toBe(true);
    return (await response.json()).data.id as string;
  };
  const first = await create(`Chart first ${Date.now()}`);
  let push!: (message: string) => void;
  await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
    push = (message) => socket.send(message);
    const server = socket.connectToServer();
    server.onMessage((message) => socket.send(message));
  });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await injectAuthIntoPage(page, auth.bearerToken);
  await page.goto('/');
  const activity = page.getByRole('button', {
    name: new RegExp(`Show ${projectDir.split('/').pop()} chat activity`),
  });
  await expect(activity).toBeVisible();
  await expect.poll(() => Boolean(push)).toBe(true);
  const outcome = (id: string, phase: 'done' | 'error', revision: number) =>
    push(
      JSON.stringify({
        type: 'run.state',
        sessionId: id,
        timestamp: Date.now(),
        payload: {
          snapshot: {
            ...createIdleSessionRun(id),
            runId: `fixture-${id}`,
            phase,
            status: 'terminal',
            revision,
          },
          transition: null,
        },
      }),
    );
  outcome(first, 'done', 100);
  await activity.click();
  const dialog = page.getByRole('dialog', {
    name: new RegExp(`${projectDir.split('/').pop()} activity`),
  });
  const summary = dialog.locator('.status-detail-summary');
  await expect(summary).toContainText('Completed');
  outcome(first, 'error', 101);
  await expect(summary).toContainText('Failed');
  await expect(summary).not.toContainText('Completed');
  // An older projection must not overwrite the newer failure.
  outcome(first, 'done', 100);
  await expect(summary).toContainText('Failed');
  const secondTitle = `Chart second ${Date.now()}`;
  const second = await create(secondTitle);
  await expect(dialog.getByText(secondTitle)).toBeVisible();
  await expect(dialog.locator('.status-detail-chart')).toHaveText('2');
  await expect(summary).toContainText('Idle');
  const removed = await request.delete(`${E2E_BACKEND_URL}/api/sessions/${first}`, { headers });
  expect(removed.ok()).toBe(true);
  await expect(dialog.locator('.status-detail-chart')).toHaveText('1');
  await expect(summary).not.toContainText('Failed');
  await expect(dialog.locator('.status-detail-row')).toHaveCount(1);
  await page.screenshot({ path: 'outputs/pie-chart-verified.png' });
  await request.delete(`${E2E_BACKEND_URL}/api/sessions/${second}`, { headers });
  expect(errors).toEqual([]);
});

test('unread activity dot stays fixed when row actions open', async ({ page, request }) => {
  const auth = await createAuthSession(request);
  // Real folder: selecting a session whose folder does not exist is rejected
  // by the workspace fence (the app clears the active session), which is
  // correct product behavior but not what this spec exercises.
  const projectDir = await mkdtemp(join(tmpdir(), 'kory-project-activity-e2e-'));
  const headers = { Authorization: auth.bearerToken };
  const create = async (title: string) => {
    const response = await request.post(`${E2E_BACKEND_URL}/api/sessions`, {
      headers,
      data: { title, workingDirectory: projectDir },
    });
    expect(response.ok()).toBe(true);
    return (await response.json()).data.id as string;
  };
  const suffix = Date.now();
  const openTitle = `Hover open ${suffix}`;
  const unreadTitle = `Hover unread ${suffix}`;
  await create(openTitle);
  const unreadId = await create(unreadTitle);
  let push!: (message: string) => void;
  await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
    push = (message) => socket.send(message);
    const server = socket.connectToServer();
    server.onMessage((message) => socket.send(message));
  });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await injectAuthIntoPage(page, auth.bearerToken);
  await page.goto('/');

  const openRow = page.locator('.session-row').filter({ hasText: openTitle }).first();
  const unreadRow = page.locator('.session-row').filter({ hasText: unreadTitle }).first();
  await expect(openRow).toBeVisible();
  await expect(unreadRow).toBeVisible();
  // Click the visible row (what a user clicks); the overlay open button is
  // covered by the row copy layer in some layouts, so target the row itself
  // and assert via aria-current, the stable selection contract.
  await openRow.click();
  await expect(openRow).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => Boolean(push)).toBe(true);

  const runState = (phase: 'streaming' | 'done', revision: number) =>
    push(
      JSON.stringify({
        type: 'run.state',
        sessionId: unreadId,
        timestamp: Date.now(),
        payload: {
          snapshot: {
            ...createIdleSessionRun(unreadId),
            runId: `fixture-${unreadId}`,
            revision,
            phase,
            status: phase === 'streaming' ? 'active' : 'terminal',
            activeAgentIds: phase === 'streaming' ? ['kory-manager'] : [],
            startedAt: Date.now(),
            updatedAt: Date.now(),
            finishedAt: phase === 'done' ? Date.now() : null,
          },
          transition: null,
        },
      }),
    );

  runState('streaming', 200);
  await expect(unreadRow.locator('.status-cell')).toHaveClass(/is-running/);
  runState('done', 201);

  const dot = unreadRow.locator('.session-unread-dot');
  await expect(dot).toBeVisible();
  await expect(unreadRow).toHaveClass(/has-unread/);
  const before = await dot.boundingBox();
  expect(before).not.toBeNull();

  const actions = unreadRow.locator('.session-actions');
  await unreadRow.hover();
  await page.waitForTimeout(300);
  await expect(actions).toHaveCSS('opacity', '1');
  const after = await dot.boundingBox();
  const actionsBox = await actions.boundingBox();
  expect(after).not.toBeNull();
  expect(actionsBox).not.toBeNull();
  expect(Math.abs(after!.x - before!.x)).toBeLessThan(0.01);
  expect(Math.abs(after!.y - before!.y)).toBeLessThan(0.01);
  expect(after!.width).toBe(before!.width);
  expect(after!.height).toBe(before!.height);
  expect(actionsBox!.x + actionsBox!.width).toBeLessThanOrEqual(after!.x);
  expect(errors).toEqual([]);
});
