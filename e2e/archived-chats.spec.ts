import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Locator, type Page } from '@playwright/test';
import { test, expect } from './helpers/fixture';
import { waitForAppShell } from './helpers/app-shell';

interface LifecycleSession {
  id: string;
  title: string;
  status?: 'active' | 'archived';
  archivedAt?: number;
}

interface SessionListResponse {
  ok: boolean;
  data: LifecycleSession[];
}

function escaped(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function openSessionName(title: string): RegExp {
  return new RegExp(`^Open session ${escaped(title)}(?:, currently open)?$`);
}

/** Opens a chat row's actions menu, where rename, archive and delete live. */
async function openRowMenu(page: Page, row: Locator): Promise<Locator> {
  const menu = page.getByRole('menu', { name: /^Actions for / });
  // The menu closes on any scroll, including a new chat's layout settling.
  await expect(async () => {
    await row.hover();
    await row.getByRole('button', { name: /^Chat actions for / }).click();
    await expect(menu).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  return menu;
}

/** Archiving now warns that the session's agent tree is stopped, so click through it. */
async function archiveSessionRow(page: Page, row: Locator): Promise<void> {
  await (await openRowMenu(page, row)).getByRole('menuitem', { name: /^Archive/ }).click();

  const warning = page.getByRole('alertdialog');
  await expect(warning).toContainText(
    'Archiving this session will stop the current agent and all of its sub-agents',
  );
  await warning.getByRole('button', { name: 'Archive Session' }).click();
  await expect(warning).toHaveCount(0);
}

test('archives a chat and manages its complete lifecycle from Settings', async ({
  authenticatedPage: page,
  api,
}, testInfo) => {
  test.setTimeout(90_000);

  const originalTitle = `Archive lifecycle ${testInfo.workerIndex}-${Date.now()}`;
  const renamedTitle = `${originalTitle} renamed`;

  // The launcher offers folders from the open workspace, so open a disposable one.
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'kory-archive-lifecycle-')));
  expect((await api.post('/api/workspace/open', { root: workspace })).ok()).toBe(true);

  await page.goto('/');
  await waitForAppShell(page, 30_000);

  const sidebar = page.getByRole('navigation', { name: 'Session navigation' });
  await expect(sidebar).toBeVisible({ timeout: 10_000 });

  // Create through the same UI control users rely on. This avoids coupling the
  // browser half of the test to a side-channel store refresh after an API write.
  await sidebar.getByRole('button', { name: 'Create or open' }).click();
  // The launcher asks which folder the chat should work in.
  const creator = page.getByRole('dialog', { name: 'Where would you like to work?' });
  await creator
    .getByRole('button', { name: /^New chat/ })
    .first()
    .click();
  await expect(creator).toHaveCount(0);
  // Keep the row locator stable when Rename swaps the open-session button for
  // an inline textbox.
  const draftRow = sidebar.locator('.session-item.active-session');
  await expect(draftRow).toHaveCount(1);
  await (await openRowMenu(page, draftRow)).getByRole('menuitem', { name: /^Rename/ }).click();
  const draftTitle = draftRow.getByRole('textbox');
  await draftTitle.fill(originalTitle);
  await draftTitle.press('Enter');

  const sessionButton = sidebar.getByRole('button', {
    name: openSessionName(originalTitle),
  });
  await expect(sessionButton).toBeVisible({ timeout: 15_000 });
  let sessionId = '';
  await expect
    .poll(async () => {
      const active = await api.getJson<SessionListResponse>('/api/sessions');
      sessionId = active.data.find((session) => session.title === originalTitle)?.id ?? '';
      return sessionId;
    })
    .not.toBe('');
  const sessionRow = sidebar
    .locator('.session-item')
    .filter({ has: page.getByRole('button', { name: openSessionName(originalTitle) }) });

  const lifecycle = await openRowMenu(page, sessionRow);
  for (const action of [/^Rename/, /^Archive/, /^Delete chat/]) {
    await expect(lifecycle.getByRole('menuitem', { name: action })).toBeVisible();
  }

  // Deleting carries the equivalent warning, verb-swapped, and can be backed out.
  await lifecycle.getByRole('menuitem', { name: /^Delete chat/ }).click();
  const deleteWarning = page.getByRole('alertdialog');
  await expect(deleteWarning).toContainText(
    'Deleting this session will stop the current agent and all of its sub-agents',
  );
  // Deleting has no recovery path, so unlike archiving it can never be suppressed.
  await expect(deleteWarning.getByRole('button', { name: "Don't show again" })).toHaveCount(0);
  await deleteWarning.getByRole('button', { name: 'Cancel' }).click();
  await expect(deleteWarning).toHaveCount(0);
  await expect(sessionButton).toHaveCount(1);

  await archiveSessionRow(page, sessionRow);
  await expect(sessionButton).toHaveCount(0);

  await expect
    .poll(async () => {
      const active = await api.getJson<SessionListResponse>('/api/sessions');
      return active.data.some((session) => session.id === sessionId);
    })
    .toBe(false);
  await expect
    .poll(async () => {
      const archived = await api.getJson<SessionListResponse>('/api/sessions/archived');
      return archived.data.find((session) => session.id === sessionId);
    })
    .toMatchObject({
      id: sessionId,
      title: originalTitle,
      status: 'archived',
    });

  // Archiving is a server-enforced lifecycle state, not only a sidebar filter.
  // A stale client must not be able to append work while the chat is archived.
  const rejectedMessage = await api.post('/api/messages', {
    sessionId,
    content: 'This message must not be persisted while archived.',
  });
  expect(rejectedMessage.status()).toBe(409);
  expect(await api.getMessages(sessionId)).toMatchObject({ ok: true, data: { messages: [] } });

  await page.keyboard.press('ControlOrMeta+,');
  const settingsDialog = page.getByRole('dialog', { name: 'Settings' });
  await expect(settingsDialog).toBeVisible({ timeout: 10_000 });
  await settingsDialog.getByRole('button', { name: /Archived chats/ }).click();
  await expect(
    settingsDialog.getByRole('heading', { name: 'Archived chats', exact: true }),
  ).toBeVisible();

  let archivedCard = settingsDialog.getByRole('article', { name: originalTitle });
  await expect(archivedCard).toBeVisible();
  await archivedCard.getByRole('button', { name: `Rename ${originalTitle}` }).click();
  const renameInput = settingsDialog.getByRole('textbox', { name: `Rename ${originalTitle}` });
  await renameInput.fill(renamedTitle);
  await settingsDialog.getByRole('button', { name: `Save renamed chat ${originalTitle}` }).click();

  archivedCard = settingsDialog.getByRole('article', { name: renamedTitle });
  await expect(archivedCard).toBeVisible();
  await expect
    .poll(async () => {
      const archived = await api.getJson<SessionListResponse>('/api/sessions/archived');
      return archived.data.find((session) => session.id === sessionId)?.title;
    })
    .toBe(renamedTitle);

  await archivedCard.getByRole('button', { name: `Restore ${renamedTitle}` }).click();
  await expect(archivedCard).toHaveCount(0);
  await expect
    .poll(async () => {
      const active = await api.getJson<SessionListResponse>('/api/sessions');
      const archived = await api.getJson<SessionListResponse>('/api/sessions/archived');
      return {
        activeTitle: active.data.find((session) => session.id === sessionId)?.title,
        stillArchived: archived.data.some((session) => session.id === sessionId),
      };
    })
    .toEqual({ activeTitle: renamedTitle, stillArchived: false });

  await page.keyboard.press('Escape');
  await expect(settingsDialog).toBeHidden();

  const restoredButton = sidebar.getByRole('button', {
    name: openSessionName(renamedTitle),
  });
  await expect(restoredButton).toBeVisible();
  const restoredRow = restoredButton.locator('..');
  await restoredRow.hover();
  await archiveSessionRow(page, restoredRow);
  await expect(restoredButton).toHaveCount(0);

  await page.keyboard.press('ControlOrMeta+,');
  await expect(settingsDialog).toBeVisible();
  await settingsDialog.getByRole('button', { name: /Archived chats/ }).click();
  archivedCard = settingsDialog.getByRole('article', { name: renamedTitle });
  await expect(archivedCard).toBeVisible();
  await archivedCard.getByRole('button', { name: `Delete ${renamedTitle} permanently` }).click();

  const confirmation = page.getByRole('alertdialog');
  await expect(confirmation).toContainText('Permanently delete archived chat?');
  await expect(confirmation).toContainText(renamedTitle);
  await confirmation.getByRole('button', { name: 'Delete permanently' }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(
    settingsDialog.getByRole('heading', { name: 'No archived chats', exact: true }),
  ).toBeVisible();

  await expect
    .poll(async () => {
      const archived = await api.getJson<SessionListResponse>('/api/sessions/archived');
      return archived.data;
    })
    .toEqual([]);
  const deleted = await api.get(`/api/sessions/${sessionId}`);
  expect(deleted.status()).toBe(404);
});

test.afterEach(async ({ api }) => {
  await api.delete('/api/workspace/state');
});
