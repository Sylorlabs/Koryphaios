import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from './helpers/fixture';
import { waitForAppShell } from './helpers/app-shell';
import { controlledTurnProvider } from './helpers/controlled-turn';
import { resolvePlaywrightDbPath } from './helpers/db-path';
import { openSqlite } from './helpers/sqlite';
import type { Page } from '@playwright/test';
import type { ApiClient } from './helpers/api';

const A = 'Fixture task alpha';
const B = 'Fixture task beta';
const C = 'Fixture task gamma';
const D = 'Correction delta';
const manager = 'kory-manager';
const queuePath = (session: string, id = manager) =>
  '/api/agent/' + id + '/steering?sessionId=' + session;
type Queue = {
  revision: number;
  paused: boolean;
  activeRunId?: string;
  data: Array<{
    id: string;
    status: string;
    content: string;
    priority?: boolean;
    delivery?: string;
  }>;
};
async function submit(
  page: Page,
  content: string,
  action: 'Queue' | 'Steer' | 'Interrupt' | 'Send',
  agentId?: string,
) {
  const input = page.getByTestId('composer-input');
  await input.fill(content);
  const primary = page.getByTestId('composer-primary-action');
  const button =
    action === 'Queue' || action === 'Interrupt'
      ? page.getByRole('button', { name: action, exact: true })
      : primary;
  await expect(button).toBeEnabled();
  if (button === primary) await expect(button).toContainText(action);
  const sent = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname ===
        (agentId ? '/api/agent/' + agentId + '/message' : '/api/messages') &&
      r.request().method() === 'POST',
    { timeout: 8000 },
  );
  await button.click();
  const receipt = await sent;
  expect(receipt.ok(), 'Failed ' + action + ' ' + receipt.status()).toBe(true);
  const body = await receipt.json();
  expect(body.data.clientMessageId).toBeTruthy();
  return body.data;
}

async function openFixture(
  page: Page,
  api: ApiClient,
  workspace: string,
  model: string,
  title = 'New Session',
) {
  // A nonempty Git baseline also exercises private checkpoint creation.
  await writeFile(join(workspace, 'README.md'), 'Controlled turn fixture.');
  const git = (...args: string[]) => promisify(execFile)('git', ['-C', workspace, ...args]);
  await git('init', '-q');
  await git('add', '.');
  await git(
    '-c',
    'user.name=Kory fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '--allow-empty',
    '-qm',
    'Fixture',
  );
  const id = await api.createSession(title, workspace);
  await page.goto('/');
  await waitForAppShell(page, 30_000);
  await page.locator(`[data-session-id="${id}"] [data-chat-open]`).click({ timeout: 9000 });
  await page.locator('.model-picker-trigger').click({ timeout: 8000 });
  const list = page.getByTestId('model-picker-list');
  await page.getByRole('searchbox', { name: 'Search quick models' }).fill('delivery-fixture');
  await list.locator(`button[data-model-value="${model}"]`).click({ timeout: 8000 });
  return id;
}

test('a correction runs ahead of two ordinary messages after the last tool, once across reload', async ({
  authenticatedPage: page,
  api,
}) => {
  test.setTimeout(90_000);
  const workspace = await mkdtemp(join(tmpdir(), 'kory-turn-proof-'));
  await writeFile(join(workspace, 'alpha.txt'), 'alpha evidence');
  await writeFile(join(workspace, 'omega.txt'), 'omega evidence');
  const release = Promise.withResolvers<void>();
  const endpoint = await controlledTurnProvider(api, async (_visit, index) => {
    if (index === 0) return { tool: 'read_file', input: { path: 'alpha.txt' } };
    if (index === 1) {
      await release.promise;
      return { tool: 'read_file', input: { path: 'omega.txt' } };
    }
    return { text: 'Evidence round ' + index + ' complete.' };
  });
  // A snapshot must not trigger another snapshot read. Exercise mounts, events
  // and two full reloads with a bounded number of HTTP requests.
  const queueReads: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname === '/api/agent/kory-manager/steering')
      queueReads.push(url.searchParams.get('sessionId') ?? '');
  });
  const frames: Array<{ type: string; sessionId: string; payload?: Record<string, unknown> }> = [];
  page.on('websocket', (socket) =>
    socket.on('framereceived', ({ payload }) => {
      try {
        const frame = JSON.parse(String(payload));
        if (frame.type) frames.push(frame);
      } catch {
        /* heartbeat */
      }
    }),
  );
  try {
    const id = await openFixture(page, api, workspace, endpoint.model);
    const first = await submit(page, A, 'Send');
    expect(first.sessionId).toBe(id);
    expect(first.runId).toBeTruthy();
    await expect.poll(() => endpoint.visits.length, { timeout: 15000 }).toBe(2);
    expect(
      endpoint.visits[1]!.results.some((result) => result.content.includes('alpha evidence')),
    ).toBe(true);
    const b = await submit(page, B, 'Queue');
    const c = await submit(page, C, 'Queue');
    const d = await submit(page, D, 'Steer');
    expect(b.status).toBe('queued');
    expect(c.revision).toBeGreaterThan(b.revision);
    expect(d.delivery).toBe('unsupported');
    const waiting = await api.getJson<Queue>(queuePath(id));
    expect(waiting.data.map((row) => row.content)).toEqual([D, B, C]);
    await expect(page.getByTestId('steering-queue-row')).toHaveCount(3);
    await expect(
      page.getByTestId('steering-wait').getByText(/Live steering unavailable/),
    ).toBeVisible();
    const users = async () =>
      (await api.getMessages(id)).data.messages
        .filter((m) => m.role === 'user')
        .map((m) => m.content);
    expect(await users()).toEqual([A]);
    await page.reload();
    await waitForAppShell(page, 30_000);
    await expect(page.getByTestId('steering-queue-row')).toHaveCount(3);
    release.resolve();
    await expect
      .poll(async () => (await api.getJson<Queue>(queuePath(id))).data.length, { timeout: 25_000 })
      .toBe(0);
    await expect(page.getByText('Evidence round 5 complete.', { exact: true })).toBeVisible();
    expect(await users()).toEqual([A, D, B, C]);
    expect(endpoint.visits.map((v) => v.latest)).toEqual([A, A, A, D, B, C]);
    expect(
      endpoint.visits[2]!.results.some((result) => result.content.includes('omega evidence')),
    ).toBe(true);
    expect(endpoint.visits[4]!.history.join(' ')).not.toContain(C);
    const stream = frames.filter((f) => f.sessionId === id && f.type.startsWith('stream.'));
    // Reconnection while A is still active replays the in-flight call. Its
    // durable identity must stay the same across both connections.
    const calls = stream
      .filter((f) => f.type === 'stream.tool_call')
      .map((f) => f.payload?.toolCall as { id: string; name: string });
    expect(calls[0]?.name).toBe('rename_session');
    const renameIds = new Set(
      calls.filter((call) => call.name === 'rename_session').map((call) => call.id),
    );
    expect(renameIds.size).toBe(1);
    const stored = (await api.getMessages(id)).data.messages as {
      role: string;
      parts?: { kind: string; name?: string; callId?: string; isError?: boolean }[];
    }[];
    const parts = stored.filter((m) => m.role === 'assistant').flatMap((m) => m.parts ?? []);
    const toolParts = parts.filter((part) => part.kind === 'tool');
    expect(toolParts.map((part) => part.name)).toEqual([
      'rename_session',
      'read_file',
      'read_file',
    ]);
    expect(renameIds.has(toolParts[0]!.callId!)).toBe(true);
    expect(toolParts.some((part) => part.isError)).toBe(false);
    const db = openSqlite(resolvePlaywrightDbPath());
    try {
      const rows = (
        db.prepare(
          'SELECT status FROM agent_steering_commands WHERE session_id=? ORDER BY rowid',
        ) as unknown as { all(id: string): { status: string }[] }
      ).all(id);
      expect(rows.map((row) => row.status)).toEqual(['completed', 'completed', 'completed']);
    } finally {
      db.close();
    }
    await page.reload();
    await waitForAppShell(page, 30_000);
    for (const input of [A, B, C, D])
      await expect(
        page.getByRole('region', { name: 'Chat feed' }).getByText(input, { exact: true }),
      ).toHaveCount(1);
    await expect(page.getByTestId('steering-queue-row')).toHaveCount(0);
    expect(endpoint.errors).toEqual([]);
    expect(endpoint.visits).toHaveLength(6);
    const readCount = queueReads.filter((session) => session === id).length;
    expect(readCount).toBeGreaterThan(0);
    expect(readCount).toBeLessThan(25);
  } finally {
    release.resolve();
    await page.close().catch(() => undefined);
    await endpoint.close();
    await api.post('/api/workspace/close');
    await rm(workspace, { force: true, recursive: true });
  }
});
for (const operation of ['Stop', 'Interrupt'] as const) {
  test(
    operation + ' only ends the observed run and preserves queue order',
    async ({ authenticatedPage: page, api }) => {
      test.setTimeout(70000);
      const workspace = await mkdtemp(join(tmpdir(), 'kory-turn-handoff-'));
      const release = Promise.withResolvers<void>();
      const endpoint = await controlledTurnProvider(api, async (visit, index) => {
        if (index === 0) {
          await Promise.race([
            release.promise,
            new Promise<void>((resolve) =>
              visit.signal.addEventListener('abort', () => resolve(), { once: true }),
            ),
          ]);
          return { text: 'Revoked answer' };
        }
        return { text: 'Completed fixture ' + index };
      });
      try {
        const id = await openFixture(page, api, workspace, endpoint.model, 'Handoff ' + operation);
        const first = await submit(page, A, 'Send');
        expect(first.sessionId).toBe(id);
        const queue = () => api.getJson<Queue>(queuePath(id));
        await expect.poll(() => endpoint.visits.length).toBe(1);
        await submit(page, B, 'Queue');
        await submit(page, C, 'Queue');
        await expect(page.getByTestId('steering-queue-row')).toHaveCount(2);
        expect((await queue()).activeRunId).toBe(first.runId);
        if (operation === 'Stop') {
          await page.getByTestId('composer-primary-action').click();
          await expect(page.getByTestId('steering-wait-title')).toContainText('Queue paused (2)');
          await expect.poll(async () => (await queue()).activeRunId).toBeUndefined();
          await page.reload();
          await waitForAppShell(page, 30_000);
          await expect(page.getByTestId('steering-wait-title')).toContainText('Queue paused (2)');
          await submit(page, D, 'Send');
          await expect(page.getByText('Completed fixture 1', { exact: true })).toBeVisible();
          expect(endpoint.visits.map((v) => v.latest)).toEqual([A, D]);
          expect((await queue()).paused).toBe(true);
          expect((await queue()).data.map((c) => c.content)).toEqual([B, C]);
          await page.getByTestId('steering-wait').getByRole('button', { name: 'Resume' }).click();
        } else {
          await submit(page, D, 'Interrupt');
        }
        await expect(page.getByText('Completed fixture 3', { exact: true })).toBeVisible({
          timeout: 18000,
        });
        await expect.poll(async () => (await queue()).data.length).toBe(0);
        expect((await queue()).paused).toBe(false);
        expect(endpoint.visits.map((v) => v.latest)).toEqual([A, D, B, C]);
        expect(endpoint.visits[0]!.signal.aborted).toBe(true);
        const messages = (await api.getMessages(id)).data.messages;
        expect(messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
          A,
          D,
          B,
          C,
        ]);
        expect(messages.some((m) => m.content?.includes('Revoked answer'))).toBe(false);
        expect(endpoint.errors).toEqual([]);
      } finally {
        release.resolve();
        await page.close().catch(() => undefined);
        await endpoint.close();
        await api.post('/api/workspace/close');
        await rm(workspace, { force: true, recursive: true });
      }
    },
  );
}
test('a delegated worker finishes both tools and consumes its own correction before waiting tasks', async ({
  authenticatedPage: page,
  api,
}) => {
  test.setTimeout(80_000);
  const workspace = await mkdtemp(join(tmpdir(), 'kory-worker-proof-'));
  await writeFile(join(workspace, 'alpha.txt'), 'worker first evidence');
  await writeFile(join(workspace, 'omega.txt'), 'worker last evidence');
  const release = Promise.withResolvers<void>();
  const endpoint = await controlledTurnProvider(api, async (_visit, index) => {
    switch (index) {
      case 0:
        return {
          tool: 'delegate_to_worker',
          input: {
            task: 'Inspect both files in order',
            domain: 'general',
            wait: true,
            worktree: false,
          },
        };
      case 1:
        return { tool: 'read_file', input: { path: 'alpha.txt' } };
      case 2:
        await release.promise;
        return { tool: 'read_file', input: { path: 'omega.txt' } };
      case 3:
        return { text: 'Worker task complete.' };
      case 4:
        return { text: 'Manager task complete.' };
      default:
        return { text: 'Worker followup ' + index };
    }
  });
  try {
    await page.addInitScript(() =>
      localStorage.setItem(
        'koryphaios-layout-prefs',
        JSON.stringify({ showSidebar: true, showAgents: true, agentsDismissed: false }),
      ),
    );
    const id = await openFixture(page, api, workspace, endpoint.model, 'Worker ordering');
    await submit(page, A, 'Send');
    await expect.poll(() => endpoint.visits.length, { timeout: 15000 }).toBe(3);
    expect(
      endpoint.visits[2]!.results.some((r) => r.content.includes('worker first evidence')),
    ).toBe(true);
    const workers = await api.getJson<{
      data: { agent: { id: string; name: string }; busy: boolean }[];
    }>('/api/agent/threads/' + id);
    const worker = workers.data.find((t) => t.busy)?.agent;
    expect(worker).toBeDefined();
    await page
      .getByTestId('agent-seg')
      .filter({ hasText: worker!.name })
      .first()
      .click({ timeout: 8000 });
    await expect(page.getByTestId('agent-thread-status')).toBeVisible();
    const queue = () => api.getJson<Queue>(queuePath(id, worker!.id));
    expect((await queue()).activeRunId).toBeTruthy();
    await submit(page, B, 'Queue', worker!.id);
    await submit(page, C, 'Queue', worker!.id);
    const steer = await submit(page, D, 'Steer', worker!.id);
    expect(steer.delivery).toBe('unsupported');
    expect((await queue()).data.map((row) => row.content)).toEqual([D, B, C]);
    expect((await api.getJson<Queue>(queuePath(id))).data).toEqual([]);
    release.resolve();
    await expect.poll(async () => (await queue()).data.length, { timeout: 20000 }).toBe(0);
    expect(
      endpoint.visits[3]!.results.some((r) => r.content.includes('worker last evidence')),
    ).toBe(true);
    expect(endpoint.visits.slice(5).map((visit) => visit.latest)).toEqual([D, B, C]);
    const thread = await api.getJson<{ data: { role: string; content: string }[] }>(
      '/api/agent/' + worker!.id + '/thread?sessionId=' + id,
    );
    expect(thread.data.filter((row) => row.role === 'user').map((row) => row.content)).toEqual([
      D,
      B,
      C,
    ]);
    expect(
      (await api.getMessages(id)).data.messages
        .filter((m) => m.role === 'user')
        .map((m) => m.content),
    ).toEqual([A]);
    expect(endpoint.errors).toEqual([]);
  } finally {
    release.resolve();
    await page.close().catch(() => undefined);
    await endpoint.close();
    await api.post('/api/workspace/close');
    await rm(workspace, { force: true, recursive: true });
  }
});

test('a visual ask_user survives reload and returns just the chosen label to the model', async ({
  authenticatedPage: page,
  api,
}) => {
  test.setTimeout(60_000);
  const workspace = await mkdtemp(join(tmpdir(), 'kory-ask-user-'));
  const question = 'Which button should we use for publishing?';
  const choices = [
    { label: 'Solid', appearance: 'color:#13251f;background:#a5e3c4;border:0;border-radius:9px' },
    {
      label: 'Outline',
      appearance:
        'color:var(--color-text-primary);background:transparent;border:1px solid currentColor;border-radius:9px',
    },
    { label: 'Pill', appearance: 'color:#271e09;background:#f2d494;border:0;border-radius:99px' },
  ].map(({ label, appearance }) => ({
    label,
    previewHtml: `<style>button{font:600 14px system-ui;padding:10px 18px;cursor:pointer;${appearance}}button:active{transform:scale(.94)}</style><button>Publish ↗</button>`,
  }));
  const reply = 'I’ll use the outlined button.';
  const endpoint = await controlledTurnProvider(api, (_, index) =>
    index === 0 ? { tool: 'ask_user', input: { question, options: choices } } : { text: reply },
  );
  try {
    const id = await openFixture(page, api, workspace, endpoint.model, 'Publish button');
    await submit(
      page,
      'Show me three options for the Publish button and wait for my choice.',
      'Send',
    );
    const card = page.getByTestId('question-card');
    const frames = card.locator('.preview iframe');
    await expect(card.getByText(question, { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(frames).toHaveCount(3);
    expect(endpoint.visits[0]?.tools).toContain('ask_user');
    await page.reload();
    await waitForAppShell(page);
    await expect(card.getByText(question, { exact: true })).toBeVisible();
    await expect(frames).toHaveCount(3);
    for (const [index, choice] of choices.entries()) {
      const frame = frames.nth(index);
      await expect(frame).toHaveAttribute('sandbox', '');
      await expect(frame.contentFrame().getByRole('button')).toHaveText('Publish ↗');
      await expect(card.getByRole('button', { name: choice.label, exact: true })).toBeEnabled();
    }
    if (process.env.KORY_UI_SHOTS) {
      await card.screenshot({
        path: join(process.env.KORY_UI_SHOTS, 'visual-question.png'),
        animations: 'disabled',
      });
    }
    expect(endpoint.visits).toHaveLength(1);
    await card.getByRole('button', { name: 'Outline', exact: true }).click();
    await expect(card).toHaveCount(0);
    await expect(
      page.getByRole('region', { name: 'Chat feed' }).getByText(reply, { exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    expect(endpoint.visits).toHaveLength(2);
    const results = endpoint.visits[1]?.results ?? [];
    expect(results).toHaveLength(1);
    expect(JSON.parse(results[0]!.content)).toMatchObject({
      name: 'ask_user',
      callId: results[0]!.id,
      isError: false,
      output: 'User selected: Outline',
    });
    expect(results[0]!.content).not.toContain('previewHtml');
    expect(endpoint.errors).toEqual([]);
    // Final text can stream before the rewind checkpoint and terminal commit.
    await expect
      .poll(async () => (await api.getJson<Queue>(queuePath(id))).activeRunId)
      .toBeUndefined();
    expect((await api.getMessages(id)).data.messages.filter((m) => m.role === 'user')).toHaveLength(
      1,
    );
  } finally {
    await page.close().catch(() => undefined);
    await endpoint.close();
    await api.post('/api/workspace/close');
    await rm(workspace, { force: true, recursive: true });
  }
});
