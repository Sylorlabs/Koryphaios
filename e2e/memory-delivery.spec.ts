import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Page } from '@playwright/test';
import { waitForAppShell } from './helpers/app-shell';
import { controlledTurnProvider } from './helpers/controlled-turn';
import { expect, test } from './helpers/fixture';

const preferencesPath = '/api/memory/universal-preferences';

function notification(page: Page, message: string) {
  return page
    .getByRole('region', { name: 'Notifications' })
    .getByRole('alert')
    .filter({ hasText: message });
}

async function send(page: Page, content: string, action: 'Send' | 'Queue' = 'Send') {
  await page.getByTestId('composer-input').fill(content);
  const button =
    action === 'Queue'
      ? page.getByRole('button', { name: 'Queue', exact: true })
      : page.getByTestId('composer-primary-action');
  await expect(button).toContainText(action);
  const receipt = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/messages' &&
      response.request().method() === 'POST',
  );
  await button.click();
  expect((await receipt).ok()).toBe(true);
}

test('chat saves clear preferences with Undo and asks before saving uncertain guidance', async ({
  authenticatedPage: page,
  api,
}) => {
  test.setTimeout(90_000);
  const readDocument = async (path = preferencesPath) =>
    (await api.getJson<{ data: { content: string; revision: string | null } }>(path)).data;
  const baseline = await readDocument();
  const generalMemory = await readDocument('/api/memory/universal');
  const workspace = await mkdtemp(join(tmpdir(), 'kory-memory-delivery-'));
  const release = Promise.withResolvers<void>();
  let sessionId: string | undefined;
  let model: Awaited<ReturnType<typeof controlledTurnProvider>> | undefined;
  const stream: Array<{ sessionId?: string; type?: string; payload?: { content?: string } }> = [];
  page.on('websocket', (socket) => {
    socket.on('framereceived', ({ payload }) => {
      try {
        const frame = JSON.parse(String(payload));
        if (frame.type === 'stream.delta') stream.push(frame);
      } catch {
        // Heartbeats can be plain text.
      }
    });
  });

  try {
    const git = (...args: string[]) => promisify(execFile)('git', ['-C', workspace, ...args]);
    await writeFile(join(workspace, 'README.md'), 'Chat memory browser test.\n');
    await git('init', '-q');
    await git('add', 'README.md');
    await git(
      '-c',
      'user.name=Kory fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '-qm',
      'Fixture',
    );
    const endpoint = await controlledTurnProvider(api, async (_visit, index) => {
      if (index === 3) await release.promise;
      return { text: `Memory turn ${index + 1} complete.` };
    });
    model = endpoint;
    sessionId = await api.createSession('Chat memory delivery', workspace);
    await page.goto('/');
    await waitForAppShell(page);
    await page.locator(`[data-session-id="${sessionId}"] [data-chat-open]`).click();
    await page.locator('.model-picker-trigger').click();
    await page.getByRole('searchbox', { name: 'Search quick models' }).fill('delivery-fixture');
    await page
      .getByTestId('model-picker-list')
      .locator(`button[data-model-value="${endpoint.model}"]`)
      .click();

    const complete = async (index: number) => {
      const reply = `Memory turn ${index} complete.`;
      await expect(
        page.getByRole('region', { name: 'Chat feed' }).getByText(reply, { exact: true }),
      ).toBeVisible();
      await expect
        .poll(() =>
          stream
            .filter((frame) => frame.sessionId === sessionId)
            .map((frame) => frame.payload?.content)
            .join(''),
        )
        .toContain(reply);
    };
    const clearPreference = 'I prefer no em dashes and lots of emojis';
    await send(page, `${clearPreference}.`);
    const autoSaved = notification(page, `Saved to Universal preferences · ${clearPreference}`);
    await expect(autoSaved).toBeVisible();
    expect((await readDocument()).content).toContain(`- ${clearPreference}`);
    await autoSaved.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(notification(page, 'Memory removed.')).toBeVisible();
    expect((await readDocument()).content).toBe(baseline.content);
    await complete(1);

    const uncertainPreference = 'always use bullet points in replies';
    await send(page, `Maybe ${uncertainPreference}.`);
    const offer = notification(page, `Save “${uncertainPreference}” to Universal preferences?`);
    await expect(offer).toBeVisible();
    expect((await readDocument()).content).toBe(baseline.content);
    await offer.getByRole('button', { name: 'Save', exact: true }).click();
    const confirmed = notification(page, `Saved to Universal preferences · ${uncertainPreference}`);
    await expect(confirmed).toBeVisible();
    const confirmedPreferences = (await readDocument()).content;
    expect(confirmedPreferences).toContain(`- ${uncertainPreference}`);
    await complete(2);

    const domainNote = 'For UI work, I prefer compact layouts';
    await send(page, `${domainNote}.`);
    const savedNote = notification(
      page,
      `Saved to Manager notes · UI and frontend · ${domainNote}`,
    );
    await expect(savedNote).toBeVisible();
    const workspaceHeaders = { 'X-Koryphaios-Project': workspace };
    const readManagerNotes = async () =>
      (
        await api.getJson<{ data: { managerNotes: Record<string, string> } }>(
          '/api/agent/settings',
          workspaceHeaders,
        )
      ).data.managerNotes;
    const managerNotes = await readManagerNotes();
    expect(managerNotes.ui).toContain(`- ${domainNote}`);
    expect(managerNotes.general ?? '').not.toContain(domainNote);
    expect((await readDocument()).content).toBe(confirmedPreferences);
    expect((await readDocument('/api/memory/universal')).content).toBe(generalMemory.content);
    await savedNote.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(savedNote).toBeHidden();
    await expect.poll(async () => (await readManagerNotes()).ui ?? '').not.toContain(domainNote);
    await complete(3);
    const heldPrompt = 'Hold the scripted turn open for the queue test';
    const originalPreference = 'I prefer short headings in documentation';
    const editedPreference = 'I prefer descriptive headings in documentation';
    await test.step('a paused message learns its edited preference only on delivery', async () => {
      await send(page, heldPrompt);
      await expect.poll(() => endpoint.visits.length).toBe(4);
      await send(page, `${originalPreference}.`, 'Queue');
      const row = page.getByTestId('steering-queue-row');
      await expect(row).toContainText(originalPreference);
      expect((await readDocument()).content).toBe(confirmedPreferences);

      const queue = page.getByTestId('steering-wait');
      await queue.getByRole('button', { name: 'Pause queue' }).click();
      await expect(page.getByTestId('steering-wait-title')).toContainText('Queue paused (1)');
      release.resolve();
      await complete(4);
      await expect
        .poll(
          async () =>
            (
              await api.getJson<{ activeRunId?: string }>(
                `/api/agent/kory-manager/steering?sessionId=${sessionId}`,
              )
            ).activeRunId,
        )
        .toBeUndefined();
      await row.getByRole('button', { name: 'Edit queued message' }).click();
      await row.getByTestId('steering-edit-input').fill(`${editedPreference}.`);
      await row.getByRole('button', { name: 'Save edited message' }).click();
      await expect(row).toContainText(editedPreference);
      expect((await readDocument()).content).toBe(confirmedPreferences);
      expect(endpoint.visits).toHaveLength(4);
      const savedEdit = notification(page, `Saved to Universal preferences · ${editedPreference}`);
      await expect(savedEdit).toHaveCount(0);

      await queue.getByRole('button', { name: 'Resume' }).click();
      await expect(savedEdit).toBeVisible();
      const deliveredPreferences = (await readDocument()).content;
      expect(deliveredPreferences).toContain(`- ${editedPreference}`);
      expect(deliveredPreferences).not.toContain(originalPreference);
      await savedEdit.getByRole('button', { name: 'Undo', exact: true }).click();
      await expect(savedEdit).toBeHidden();
      await expect.poll(async () => (await readDocument()).content).toBe(confirmedPreferences);
      await complete(5);
    });

    await test.step('conflicting guidance waits for Replace and Undo restores the original', async () => {
      await send(page, 'I like emojis.');
      await expect(
        notification(page, 'Saved to Universal preferences · I like emojis'),
      ).toBeVisible();
      await complete(6);
      const before = (await readDocument()).content;
      expect(before).toContain('- I like emojis');
      await send(page, 'Avoid emojis.');
      const notice = notification(page, 'Replace “I like emojis” with “Avoid emojis”?');
      await expect(notice).toBeVisible();
      await complete(7);
      expect((await readDocument()).content).toBe(before);
      await notice.getByRole('button', { name: 'Replace', exact: true }).click();
      const replaced = notification(page, 'Updated Universal preferences · Avoid emojis');
      await expect(replaced).toBeVisible();
      expect((await readDocument()).content).toBe(
        before.replace('- I like emojis', '- Avoid emojis'),
      );
      await replaced.getByRole('button', { name: 'Undo', exact: true }).click();
      await expect(notification(page, 'Previous preference restored.')).toBeVisible();
      expect((await readDocument()).content).toBe(before);
    });
    expect(endpoint.errors).toEqual([]);
    expect(endpoint.visits.map((visit) => visit.latest)).toEqual([
      `${clearPreference}.`,
      `Maybe ${uncertainPreference}.`,
      `${domainNote}.`,
      heldPrompt,
      `${editedPreference}.`,
      'I like emojis.',
      'Avoid emojis.',
    ]);
  } finally {
    release.resolve();
    await page.close().catch(() => undefined);
    try {
      const current = await readDocument();
      if (current.content !== baseline.content) {
        expect(
          (
            await api.put(
              preferencesPath,
              { content: baseline.content, expectedRevision: current.revision },
              {
                'X-Koryphaios-Project': workspace,
              },
            )
          ).ok(),
        ).toBe(true);
      }
      if (sessionId) {
        expect((await api.delete(`/api/sessions/${sessionId}`)).ok()).toBe(true);
        expect((await api.post('/api/workspace/projects/close', { path: workspace })).ok()).toBe(
          true,
        );
      }
    } finally {
      await model?.close();
      await rm(workspace, { recursive: true, force: true });
    }
  }
});
