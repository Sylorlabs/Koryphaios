import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitForAppShell } from './helpers/app-shell';
import { test, expect } from './helpers/fixture';

test('completion reminders are discoverable and saved for the current project', async ({
  authenticatedPage: page,
  api,
}) => {
  test.setTimeout(60_000);
  const root = await mkdtemp(join(tmpdir(), 'kory-reminders-'));
  const project = join(root, 'current');
  const other = join(root, 'other');
  const readSettings = (path: string) =>
    api.getJson('/api/agent/settings', { 'X-Koryphaios-Project': path });
  const defaults = { workerCompletionNotification: 'per_agent', workerCompletionCount: 2 };
  const settings = page.getByRole('dialog', { name: 'Settings' });
  const timing = settings.getByRole('combobox', { name: 'Completion reminders' });
  const size = settings.getByRole('spinbutton', { name: 'Results per reminder' });
  const openReminders = async () => {
    await page.getByRole('button', { name: 'Open settings', exact: true }).click();
    await settings.getByRole('searchbox', { name: 'Search settings' }).fill('completion reminders');
    await settings.getByRole('button', { name: 'Agent behavior Current project' }).click();
    const group = settings.getByRole('button', { name: /Agents & coordination/ });
    // The drawer remembers expanded sections, including across a reload.
    if ((await group.getAttribute('aria-expanded')) === 'false') await group.click();
    await expect(timing).toBeVisible();
  };

  let sessionId: string | undefined;
  try {
    await mkdir(project);
    await mkdir(other);
    sessionId = await api.createSession('Reminder settings', project);
    await page.goto('/');
    await waitForAppShell(page);
    const chat = page.locator(`[data-session-id="${sessionId}"] [data-chat-open]`);
    await chat.click();
    await openReminders();
    await expect(timing).toContainText('After each sub-agent');
    await expect(size).toHaveCount(0);
    expect(await readSettings(project)).toMatchObject({ data: defaults });

    await timing.click();
    await page.getByRole('option', { name: 'After a set number' }).click();
    await expect(size).toHaveValue('2');
    // The controls update optimistically. Wait for each save before the next edit.
    await expect
      .poll(() => readSettings(project))
      .toMatchObject({
        data: { workerCompletionNotification: 'count', workerCompletionCount: 2 },
      });
    await settings.getByRole('button', { name: 'Increase Results per reminder' }).click();
    await expect
      .poll(() => readSettings(project))
      .toMatchObject({
        data: { workerCompletionNotification: 'count', workerCompletionCount: 3 },
      });
    expect(await readSettings(other)).toMatchObject({ data: defaults });

    await page.reload();
    await waitForAppShell(page);
    await chat.click();
    await openReminders();
    await expect(timing).toContainText('After a set number');
    await expect(size).toHaveValue('3');
    await timing.click();
    await page.getByRole('option', { name: 'When all finish' }).click();
    await expect(size).toHaveCount(0);
    await expect
      .poll(() => readSettings(project))
      .toMatchObject({
        data: { workerCompletionNotification: 'all_done' },
      });
    await settings.getByRole('button', { name: 'Close settings' }).click();
    await expect(settings).toBeHidden();
    await openReminders();
    await expect(timing).toContainText('When all finish');
    await expect(size).toHaveCount(0);
  } finally {
    await page.close().catch(() => undefined);
    try {
      if (sessionId) {
        expect((await api.delete('/api/sessions/' + sessionId)).ok()).toBe(true);
        expect((await api.post('/api/workspace/projects/close', { path: project })).ok()).toBe(
          true,
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
