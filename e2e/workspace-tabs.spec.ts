import { test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createAuthSession, injectAuthIntoPage } from './helpers/auth';
import { ApiClient } from './helpers/api';
import { E2E_BACKEND_URL } from './helpers/urls';
import { waitForAppShell } from './helpers/app-shell';

test('the top row drives split and full views without switching the parent chat', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kory-tabs-')));
  const project = join(root, 'Calendar');
  mkdirSync(project);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
      cwd: project,
      encoding: 'utf8',
    });
  git('init', '-q', '-b', 'feature/week-view');
  const calendar = join(project, 'calendar.ts');
  writeFileSync(
    calendar,
    [
      'export const daysShown = 1;',
      '',
      'export function visibleDays(date: Date) {',
      '  return [new Date(date)];',
      '}',
      '',
    ].join('\n'),
  );
  git('add', 'calendar.ts');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.com',
    'commit',
    '-qm',
    'Initial',
  );
  writeFileSync(
    calendar,
    [
      'export const daysShown = 7;',
      '',
      'export function visibleDays(date: Date) {',
      '  const monday = new Date(date);',
      '  monday.setDate(date.getDate() - (date.getDay() + 6) % 7);',
      '',
      '  return Array.from({ length: daysShown }, (_, index) => {',
      '    const day = new Date(monday);',
      '    day.setDate(monday.getDate() + index);',
      '    return day;',
      '  });',
      '}',
      '',
    ].join('\n'),
  );
  writeFileSync(join(project, 'week.ts'), 'export const startsOn = "Monday";\n');

  const { bearerToken } = await createAuthSession(request);
  const api = new ApiClient(request, E2E_BACKEND_URL, bearerToken);
  const shot = async (name: string) => {
    if (process.env.KORY_UI_SHOTS)
      await page.screenshot({
        path: join(process.env.KORY_UI_SHOTS, name + '.png'),
      });
  };
  try {
    expect((await api.post('/api/workspace/open', { root })).ok()).toBe(true);
    expect((await api.post('/api/workspace/select', { path: project })).ok()).toBe(true);
    const id = await api.createSession('Build a weekly calendar view', project);
    const parentControls = {
      provider: 'openai',
      model: 'fixture-parent',
      reasoningLevel: 'high',
      speedTier: null,
      modelParameters: { temperature: 0.2 },
    };
    const seeded = await request.patch(`${E2E_BACKEND_URL}/api/sessions/${id}/composer-controls`, {
      headers: {
        Authorization: bearerToken,
        'Content-Type': 'application/json',
      },
      data: { expectedRevision: 0, selection: parentControls },
    });
    expect(seeded.ok()).toBe(true);
    await injectAuthIntoPage(page, bearerToken);
    await page.setViewportSize({ width: 1440, height: 890 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto('/');
    await waitForAppShell(page);
    await page.evaluate(async (sid) => {
      const { sessionStore } = await import('/src/lib/stores/sessions.svelte.ts');
      sessionStore.activeSessionId = sid;
    }, id);
    const add = page.getByRole('button', { name: 'New workspace tab' });
    const main = page.getByRole('tab', { name: 'Main chat', exact: true });
    const tab = (name: string) =>
      page.getByRole('tablist', { name: 'Workspace tabs' }).getByRole('tab', { name, exact: true });
    const open = async (name: string) => {
      await add.click();
      await page.getByRole('menuitem', { name, exact: true }).click();
    };
    await expect(main).toHaveText('Build a weekly calendar view');
    await expect(page.getByText('Loading chat', { exact: true })).toBeHidden();
    await expect(page.locator('.titlebar-project')).toHaveText('Calendar');
    await expect(page.locator('.git-toggle')).toContainText('feature/week-view');
    await add.click();
    await expect(page.getByRole('menuitem', { name: 'New side chat' })).toBeFocused();
    await shot('menu');
    await page.keyboard.press('Escape');
    await expect(add).toBeFocused();
    expect(
      await page.evaluate(async (sid) => {
        const { sessionStore } = await import('/src/lib/stores/sessions.svelte.ts');
        return sessionStore.setInteractionMode(sid, 'plan');
      }, id),
    ).toBe(true);
    await expect(tab('Plan')).toBeVisible();
    await expect(main).toHaveAttribute('aria-selected', 'true');
    await tab('Plan').hover();
    await page.getByRole('button', { name: 'Close Plan', exact: true }).click();
    await expect(tab('Plan')).toHaveCount(0);
    await open('View plan');

    await page.getByLabel('Checklist title').fill('Release checklist');
    await page.getByRole('button', { name: 'Create checklist' }).click();
    await expect(
      page.locator('[data-view=plan]').getByLabel('Checklist: Release checklist', { exact: true }),
    ).toBeVisible();
    await shot('plan');
    await test.step('start a private parent workflow through the visible composer', async () => {
      await page.getByRole('button', { name: 'More composer actions' }).click();
      await page.getByRole('button', { name: 'Attach workflow' }).click();
      const panel = page.getByTestId('workflow-composer-panel');
      await expect(panel.getByLabel('Workflow scope')).toHaveValue('session');
      await panel.getByLabel('Task', { exact: true }).fill('Parent private workflow evidence');
      await panel.getByRole('button', { name: 'Start workflow' }).click();
      await expect(panel).toContainText('Parent private workflow evidence');
      await panel.getByRole('button', { name: 'Close workflows' }).click();
    });

    await test.step('live manager plan requests reveal only their own active pane', async () => {
      await main.click();
      await page.evaluate(async (sid) => {
        const { feedStore } = await import('/src/lib/stores/feed.svelte.ts');
        feedStore.addFeedEntryForSession(sid, {
          agentId: 'kory-manager',
          agentName: 'Kory',
          timestamp: Date.now(),
          type: 'content',
          text: '## Plan\nParent-only planned steps\n<!-- KORY_PLAN_OPEN -->',
          metadata: { sessionId: sid },
        });
      }, id);
      await expect(tab('Plan')).toHaveAttribute('aria-selected', 'true');
      await expect(
        page.locator('[data-view=plan]').getByText('Parent-only planned steps', { exact: true }),
      ).toBeVisible();
    });
    await test.step('open several files, drop and paste into tabs, and keep image zoom', async () => {
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), open('Open files…')]);
      await page.mouse.move(1100, 50);
      await chooser.setFiles([
        {
          name: 'Dock icon.png',
          mimeType: 'image/png',
          buffer: readFileSync('desktop/src-tauri/icons/dock-icon.png'),
        },
        {
          name: 'review.html',
          mimeType: 'text/html',
          buffer: Buffer.from('<h1>Review the change</h1>'),
        },
      ]);
      await expect(tab('Dock icon.png')).toHaveAttribute('aria-selected', 'true');
      const image = page.getByRole('region', { name: 'Dock icon.png' });
      await expect(image).toContainText('1024 × 1024');
      await shot('files');
      await image.getByRole('button', { name: 'Zoom in' }).click();
      await expect(image.getByRole('button', { name: 'Fit to panel' })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      await tab('review.html').click();
      await expect(page.locator('.file-view pre')).toHaveText('<h1>Review the change</h1>');
      await tab('Dock icon.png').click();
      await expect(image.getByRole('button', { name: 'Fit to panel' })).toHaveAttribute(
        'aria-pressed',
        'false',
      );

      const dataTransfer = await page.evaluateHandle(() => {
        const data = new DataTransfer();
        data.items.add(new File(['Dropped file'], 'checklist.txt', { type: 'text/plain' }));
        return data;
      });
      await page.locator('.workspace-bar').dispatchEvent('dragover', { dataTransfer });
      await expect(page.getByText('Open files in tabs')).toBeVisible();
      await page.locator('.workspace-bar').dispatchEvent('drop', { dataTransfer });
      await expect(page.getByText('Dropped file')).toBeVisible();
      await dataTransfer.dispose();
      await tab('checklist.txt').focus();
      await page.evaluate(() => {
        const clipboardData = new DataTransfer();
        clipboardData.items.add(
          new File(['Pasted file'], 'clipboard.md', { type: 'text/markdown' }),
        );
        document.activeElement?.dispatchEvent(
          new ClipboardEvent('paste', {
            clipboardData,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await expect(page.getByText('Pasted file')).toBeVisible();
      for (const name of ['clipboard.md', 'checklist.txt', 'review.html', 'Dock icon.png']) {
        await tab(name).hover();
        await page.getByRole('button', { name: 'Close ' + name, exact: true }).click();
        await expect(tab(name)).toHaveCount(0);
      }
      await expect(page.locator('.file-view')).toHaveCount(0);
      await expect(main).toHaveText('Build a weekly calendar view');
    });

    await open('New browser tab');
    await page.getByRole('textbox', { name: 'Website address' }).fill('localhost:4180');
    await shot('browser');
    await open('New browser tab');
    await expect(page.getByRole('textbox', { name: 'Website address' })).toHaveValue('');
    await expect(tab('Browser')).toHaveCount(2);
    await page.route('https://docs.example.test/**', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<h1>Calendar docs</h1>',
      }),
    );
    await page.getByRole('textbox', { name: 'Website address' }).fill('docs.example.test');
    await page.getByRole('button', { name: 'Go', exact: true }).click();
    await expect(
      page.frameLocator('iframe[title="Website preview"]').getByText('Calendar docs'),
    ).toBeVisible();
    await expect(tab('docs.example.test')).toHaveAttribute('aria-selected', 'true');
    await tab('Browser').click();
    await expect(page.getByRole('textbox', { name: 'Website address' })).toHaveValue(
      'localhost:4180',
    );
    const globalNotes = page.getByRole('button', {
      name: 'Notes',
      exact: true,
    });
    await globalNotes.click();
    await expect(add).toBeHidden();
    await globalNotes.click();
    await expect(page.getByRole('textbox', { name: 'Website address' })).toHaveValue(
      'localhost:4180',
    );
    await main.click();
    await page.locator('.git-toggle').click();
    await expect(page.getByRole('button', { name: 'Advanced view' })).toBeVisible();
    await shot('quick');
    await page.getByRole('button', { name: 'Advanced view' }).click();
    await expect(page.getByRole('button', { name: 'View diff for calendar.ts' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Git changes' })).toContainText('daysShown');
    const separator = page.getByRole('separator', {
      name: 'Resize workspace panel',
    });
    const before = Number(await separator.getAttribute('aria-valuenow'));
    await separator.press('ArrowLeft');
    await expect(separator).toHaveAttribute('aria-valuenow', String(before + 24));
    await shot('changes');
    if (process.env.KORY_UI_SHOTS) {
      await page
        .locator('.workspace-bar')
        .screenshot({ path: join(process.env.KORY_UI_SHOTS, 'strip.png') });
    }
    await page.getByRole('button', { name: 'Full view', exact: true }).click();
    await expect(page.getByTestId('chat-feed')).toBeHidden();
    await page.mouse.move(800, 660);
    await expect(page.getByRole('button', { name: 'Stage hunk' })).toBeVisible();
    await shot('full');
    await test.step('actual comment and hunk operations on disposable Git fixture', async () => {
      const modified = readFileSync(calendar, 'utf8');
      await page.getByRole('button', { name: 'Comment on new line 1', exact: true }).click();
      await page.getByLabel('Review comment').fill('Fixture: check the calendar range');
      await page.getByRole('button', { name: 'Add comment', exact: true }).click();
      await expect(page.getByTestId('review-comment')).toContainText(
        'Fixture: check the calendar range',
      );
      await expect(page.getByRole('button', { name: 'Send 1 comment to agent' })).toBeEnabled();
      const comments = await (await api.get(`/api/sessions/${id}/review-comments`)).json();
      expect(comments.data.comments[0]).toMatchObject({
        filePath: 'calendar.ts',
        line: 1,
        status: 'open',
      });
      await page.getByRole('button', { name: 'Resolve comment' }).click();
      await expect(page.getByTestId('review-comment')).toContainText('Resolved');
      await page.getByRole('button', { name: 'Stage hunk' }).click();
      await expect
        .poll(() => git('diff', '--cached', '--', 'calendar.ts'))
        .toContain('+export const daysShown = 7;');
      await page.getByRole('button', { name: 'Unstage hunk' }).click();
      await expect.poll(() => git('diff', '--cached', '--', 'calendar.ts').trim()).toBe('');
      expect(readFileSync(calendar, 'utf8')).toBe(modified);
      await page.getByRole('button', { name: 'Revert hunk' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Revert hunk' }).click();
      await expect
        .poll(() => readFileSync(calendar, 'utf8'))
        .toContain('export const daysShown = 1;');
      expect(git('diff', '--', 'calendar.ts').trim()).toBe('');
      writeFileSync(calendar, modified);
      await page.getByRole('button', { name: 'Refresh changes' }).click();
      await page.getByRole('button', { name: 'View diff for calendar.ts' }).click();
    });
    await page.getByRole('button', { name: 'Stage calendar.ts', exact: true }).click();
    await expect(
      page.getByRole('button', { name: 'Unstage calendar.ts', exact: true }),
    ).toBeVisible();
    expect(git('diff', '--cached', '--name-only').trim()).toBe('calendar.ts');
    await page.getByRole('button', { name: 'Unstage calendar.ts', exact: true }).click();
    await expect(
      page.getByRole('button', { name: 'Stage calendar.ts', exact: true }),
    ).toBeVisible();
    expect(git('diff', '--cached', '--name-only').trim()).toBe('');
    await page.getByRole('button', { name: 'Exit full view' }).click();
    await expect(page.getByTestId('chat-feed')).toBeVisible();
    await open('View changes');
    await expect(tab('Changes')).toHaveCount(1);
    await open('New side chat');
    await expect(page.getByRole('region', { name: 'Side chat' })).toBeVisible();
    await expect(main).toHaveText('Build a weekly calendar view');
    await shot('side');
    let savedSideId: string | undefined;
    let temporarySideId: string | undefined;
    await test.step('side chat Full View is owned by each pane', async () => {
      const first = await page.evaluate(async (parent) => {
        const { sessionStore } = await import('/src/lib/stores/sessions.svelte.ts');
        return sessionStore.sessions.find((chat) => chat.forkedFromSessionId === parent)?.id;
      }, id);
      expect(first).toBeTruthy();
      savedSideId = first;
      const inherited = (await (await api.get(`/api/sessions/${first}`)).json()).data;
      expect(inherited.composerControls).toEqual({
        ...parentControls,
        revision: 1,
      });
      await expect(page.locator(`[data-session-id="${first}"]`)).toHaveCount(0);
      await expect(page.getByText('Temporary side chat', { exact: true })).toBeVisible();
      const side = page.getByRole('region', { name: 'Side chat' });
      await page.evaluate(async (parent) => {
        const { feedStore } = await import('/src/lib/stores/feed.svelte.ts');
        feedStore.addFeedEntryForSession(parent, {
          agentId: 'kory-manager',
          agentName: 'Kory',
          timestamp: Date.now(),
          type: 'content',
          text: '## Plan\nParent refreshed without stealing pane\n<!-- KORY_PLAN_OPEN -->',
          metadata: { sessionId: parent },
        });
      }, id);
      await expect(tab('Side chat')).toHaveAttribute('aria-selected', 'true');
      await expect(side.getByRole('log', { name: 'Side chat messages' })).toBeVisible();
      expect(
        await page.evaluate(async (sid) => {
          const { sessionStore } = await import('/src/lib/stores/sessions.svelte.ts');
          return sessionStore.setInteractionMode(sid, 'plan');
        }, first),
      ).toBe(true);
      await page.evaluate(async (sid) => {
        const { feedStore } = await import('/src/lib/stores/feed.svelte.ts');
        feedStore.addFeedEntryForSession(sid!, {
          agentId: 'kory-manager',
          agentName: 'Kory',
          timestamp: Date.now(),
          type: 'content',
          text: '## Plan\nChild-only planned steps\n<!-- KORY_PLAN_OPEN -->',
          metadata: { sessionId: sid },
        });
      }, first);
      const sidePlan = side.locator('[aria-label="Side chat plan"]');
      await expect(sidePlan.getByText('Child-only planned steps', { exact: true })).toBeVisible();
      await expect(
        sidePlan.getByText('Parent refreshed without stealing pane', {
          exact: true,
        }),
      ).toHaveCount(0);
      await expect(sidePlan.getByText('Release checklist', { exact: true })).toHaveCount(0);
      await side.getByRole('button', { name: 'Back to side chat' }).click();
      await expect(side.getByRole('log', { name: 'Side chat messages' })).toBeVisible();

      await side.getByRole('button', { name: 'More composer actions' }).click();
      await side.getByRole('menuitem', { name: 'New checklist' }).click();
      await expect(side.getByText('Release checklist', { exact: true })).toHaveCount(0);
      await side.getByRole('button', { name: 'New checklist', exact: true }).click();
      await expect(side.getByLabel('Checklist scope')).toHaveValue('session');
      await side.getByLabel('New checklist title').fill('Child private checklist');
      await side.getByLabel('New checklist title').press('Enter');
      await expect(side.getByText('Child private checklist', { exact: true })).toBeVisible();

      await side.getByRole('button', { name: 'Hide checklists' }).click();
      await side.getByRole('button', { name: 'More composer actions' }).click();
      await side.getByRole('button', { name: 'Attach workflow' }).click();
      const childWorkflow = page.getByTestId('workflow-composer-panel');
      await expect(childWorkflow.getByLabel('Workflow scope')).toHaveValue('session');
      await expect(
        childWorkflow.getByText('Parent private workflow evidence', {
          exact: true,
        }),
      ).toHaveCount(0);
      await childWorkflow
        .getByLabel('Task', { exact: true })
        .fill('Child private workflow evidence');
      await childWorkflow.getByRole('button', { name: 'Start workflow' }).click();
      await expect(childWorkflow).toContainText('Child private workflow evidence');
      await childWorkflow.getByRole('button', { name: 'Close workflows' }).click();

      await page.getByRole('button', { name: 'Full view', exact: true }).click();
      await expect(page.getByTestId('chat-feed')).toBeHidden();
      await open('New side chat');
      await expect(tab('Side chat')).toHaveCount(2);
      await expect(page.getByTestId('chat-feed')).toBeVisible();
      await tab('Side chat').first().click();
      await expect(page.getByRole('button', { name: 'Exit full view' })).toBeVisible();
      await expect(page.getByTestId('chat-feed')).toBeHidden();
      await page.getByRole('button', { name: 'Exit full view' }).click();
      await tab('Side chat').last().click();
      const second = await page.evaluate(
        async ({ parent, first }) => {
          const { sessionStore } = await import('/src/lib/stores/sessions.svelte.ts');
          return sessionStore.sessions.find(
            (chat) => chat.forkedFromSessionId === parent && chat.id !== first,
          )?.id;
        },
        { parent: id, first },
      );
      expect(second).toBeTruthy();
      temporarySideId = second;
      await expect(page.locator(`[data-session-id="${second}"]`)).toHaveCount(0);
      await page
        .locator('.tool-tab.selected')
        .getByRole('button', { name: 'Close Side chat' })
        .click();
      await expect(tab('Side chat')).toHaveCount(1);
      await expect(page.locator(`[data-session-id="${second}"]`)).toHaveCount(0);
      expect((await (await api.get(`/api/sessions/${second}`)).json()).data.temporarySideChat).toBe(
        true,
      );
      await tab('Side chat').click();
      await page.getByRole('button', { name: 'Save to sidebar' }).click();
      await expect(page.locator(`[data-session-id="${first}"]`)).toBeVisible();
      const saved = (await (await api.get(`/api/sessions/${first}`)).json()).data;
      expect(saved.temporarySideChat).toBeUndefined();
      expect(saved.composerControls).toEqual(inherited.composerControls);
      expect(saved.id).toBe(first);
    });
    await page.getByLabel('Message side chat').fill('Review this change');
    writeFileSync(join(project, 'month.ts'), 'export const months = 12;\n');
    await tab('Changes').click();
    await expect(page.getByRole('button', { name: 'View diff for month.ts' })).toBeVisible();
    await tab('Side chat').click();
    await expect(page.getByLabel('Message side chat')).toHaveValue('Review this change');
    await page
      .locator('.tool-tab.selected')
      .getByRole('button', { name: 'Close Side chat' })
      .click();
    await expect(tab('Side chat')).toHaveCount(0);
    await expect(page.locator(`[data-session-id="${savedSideId}"]`)).toBeVisible();
    await expect(main).toHaveAttribute('aria-selected', 'true');
    await expect(
      page
        .getByRole('region', { name: 'Checklists' })
        .getByText('Release checklist', { exact: true }),
    ).toBeVisible();
    await expect(page.getByText('Child private checklist', { exact: true })).toHaveCount(0);
    await expect(
      page.getByText('Parent private workflow evidence', { exact: false }),
    ).toBeVisible();
    await expect(page.getByText('Child private workflow evidence', { exact: false })).toHaveCount(
      0,
    );
    await open('Open note');
    await expect(page.getByRole('button', { name: 'New note', exact: true }).first()).toBeVisible();
    await shot('notes');
    await page.locator('[data-view=notes] .new-note-action').click();
    await expect(page.getByPlaceholder('Note title...')).toHaveValue('Untitled');
    await expect(tab('Untitled')).toHaveAttribute('aria-selected', 'true');
    await open('Open terminal');
    const terminal = page.getByTestId('terminal-panel');
    await expect(terminal).toBeVisible();
    await expect(terminal.getByRole('tab', { name: /Terminal 1/ })).toBeVisible();
    const xterm = terminal.locator('.xterm');
    await expect(xterm).toBeVisible();
    await xterm.click();
    await page.keyboard.type('printf harness-pty-proof > terminal-proof.txt');
    await page.keyboard.press('Enter');
    await expect
      .poll(() => {
        try {
          return readFileSync(join(project, 'terminal-proof.txt'), 'utf8');
        } catch {
          return '';
        }
      })
      .toBe('harness-pty-proof');
    await shot('terminal');
    // Native CLI launch has a separate opt-in synthetic-only E2E fixture.

    await page.setViewportSize({ width: 610, height: 780 });
    await expect(page.getByTestId('chat-feed')).toBeHidden();
    await expect(tab('Terminal')).toBeInViewport({ ratio: 0.98 });
    await shot('small');
    await page.getByRole('button', { name: 'Return to main chat' }).click();
    await expect(page.getByTestId('chat-feed')).toBeVisible();
    await expect(main).toHaveAttribute('aria-selected', 'true');
    await expect(main).toBeInViewport({ ratio: 0.98 });
    await page.reload();
    await waitForAppShell(page);
    await expect(page.locator(`[data-session-id="${savedSideId}"]`)).toBeVisible();
    await expect(page.locator(`[data-session-id="${temporarySideId}"]`)).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    if (!page.isClosed()) await shot('end').catch(() => {});
    try {
      await page.close();
      await api.post('/api/workspace/close');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
