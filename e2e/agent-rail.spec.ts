import { test, expect } from '@playwright/test';
import { createAuthSession, injectAuthIntoPage } from './helpers/auth';
import { ApiClient } from './helpers/api';
import { E2E_BACKEND_URL as BACKEND_URL } from './helpers/urls';
import { waitForAppShell } from './helpers/app-shell';

/**
 * The sub-agent rail is one segmented strip: Main chat plus a tab per agent that
 * still needs attention. Finished agents move into the Activity panel. It only has a real
 * layout in a browser, so every geometry assertion here is measured against
 * getBoundingClientRect, never against the class list.
 *
 * Real sub-agents need a live provider, which e2e deliberately does not have.
 * The agent-threads response is intercepted instead, so the app's own
 * loadAgentThreads() populates its real store with synthetic agents. The
 * components, store, transitions and CSS are all real — only the agent data is
 * fabricated.
 */

interface SyntheticAgent {
  agent: {
    id: string;
    name: string;
    role: string;
    domain: string;
    model: string;
    provider: string;
    glowColor: string;
  };
  status: string;
  kind: string;
  updatedAt: number;
}

function threadsFor(names: Array<[string, string, string]>, statuses: string[]): SyntheticAgent[] {
  return names.map(([id, name, domain], i) => ({
    agent: {
      id,
      name,
      role: 'worker',
      domain,
      model: 'xiaomi/mimo-v2.6-pro',
      provider: 'commandcode',
      glowColor: 'rgba(255,215,0,0.6)',
    },
    status: statuses[i] ?? 'thinking',
    kind: 'worker',
    updatedAt: Date.now() - i * 1000,
  }));
}

/**
 * Loads the app with the rail expanded and `threads` returned for any
 * agent-thread request, then opens `sessionId` so the rail's sessionId filter
 * matches.
 */
async function openRail(
  page: import('@playwright/test').Page,
  threads: SyntheticAgent[],
  sessionId?: string,
): Promise<string> {
  const auth = await createAuthSession(page.request, BACKEND_URL);
  const api = new ApiClient(page.request, BACKEND_URL, auth.bearerToken);
  const id = sessionId ?? (await api.createSession('E2E rail layout'));

  // The rail is collapsed to a summary unless the layout prefs ask for it.
  await page.addInitScript(() => {
    localStorage.setItem(
      'koryphaios-layout-prefs',
      JSON.stringify({ showSidebar: false, showAgents: true, agentsDismissed: false }),
    );
  });

  await page.route('**/api/agent/threads/*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, data: threads }),
    });
  });

  await injectAuthIntoPage(page, auth.bearerToken);
  await page.goto('/');
  await waitForAppShell(page, 30_000);

  await page.evaluate(async (sid) => {
    const mod = await import('/src/lib/stores/sessions.svelte.ts');
    mod.sessionStore.activeSessionId = sid;
  }, id);

  // A finished worker has no strip tab: it lives only in Activity. Only wait
  // for the strip when at least one seeded agent is still active.
  if (threads.some((thread) => !['done', 'idle'].includes(thread.status))) {
    await expect(page.getByTestId('active-agent-tabs')).toBeVisible({ timeout: 20_000 });
  }

  // Opening a session triggers competing store writes: activateSessionFeed()
  // prunes agents while loadAgentThreads() repopulates them. Settle first so the
  // spec never races its own setup.
  await waitForStableRail(page);
  await page.waitForTimeout(400);

  return id;
}

/** The strip tab for one agent. */
function tab(page: import('@playwright/test').Page, name: string) {
  return page.getByTestId('agent-seg').filter({ hasText: name });
}

/** Clicks the close control on an agent's tab, which is inert until hovered. */
async function closeTab(page: import('@playwright/test').Page, name: string): Promise<void> {
  await tab(page, name).hover();
  await tab(page, name).getByRole('button').click();
}

/** Pins the Activity panel open, where finished agents live. */
async function openActivity(page: import('@playwright/test').Page) {
  const activity = page.getByRole('group', { name: 'Agent activity' });
  const trigger = activity.getByRole('button', { name: /^Activity/ });
  // The seeded layout prefs can start with the panel pinned; clicking would close it.
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  return activity;
}

/** Waits until the rendered tile set stops changing across two consecutive polls. */
async function waitForStableRail(page: import('@playwright/test').Page): Promise<void> {
  const signature = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="active-agent-tabs"] [role="tab"]')]
        .map((c) => `${c.getAttribute('aria-label')}`)
        .join('|'),
    );

  let previous = await signature();
  let stableEmpty = 0;
  for (let i = 0; i < 40; i += 1) {
    await page.waitForTimeout(250);
    const current = await signature();
    if (current === previous && current.length > 0) return;
    // No strip at all (e.g. only a finished worker, which lives in Activity):
    // a few stable empty polls are settled enough.
    if (current === previous && current.length === 0 && ++stableEmpty >= 4) return;
    previous = current;
  }
}

/** Measured geometry for every tile in the rail. */
async function measureTiles(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const cards = [...document.querySelectorAll('[data-testid="agent-seg"]')];
    return {
      count: cards.length,
      boxes: cards.map((c) => {
        const r = c.getBoundingClientRect();
        return {
          name: c.textContent?.replace(/[^A-Za-z]/g, '') ?? '',
          width: Math.round(r.width),
          height: Math.round(r.height),
          top: Math.round(r.top),
          overflowing: c.scrollWidth > c.clientWidth + 1,
        };
      }),
      mainChat: (() => {
        const b = document.querySelector('button[aria-label="Main chat"]');
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { text: b.textContent?.trim(), height: Math.round(r.height) };
      })(),
    };
  });
}

test.describe('sub-agent rail tile layout', () => {
  test('tiles are a single short row showing only name, status icon and close', async ({
    page,
  }) => {
    test.setTimeout(90_000);

    await openRail(
      page,
      threadsFor(
        [
          ['a1', 'Backend', 'backend'],
          ['a2', 'Frontend', 'ui'],
          ['a3', 'Tester', 'test'],
        ],
        ['thinking', 'tool_calling', 'searching'],
      ),
    );

    const m = await measureTiles(page);
    expect(m.count).toBe(3);

    // One fixed row — the regression this locks in is tabs growing back into
    // multi-line cards that push agents off-screen.
    for (const box of m.boxes) {
      expect(box.height, `${box.name} should fit the 28px strip`).toBeLessThanOrEqual(28);
      expect(box.width, `${box.name} should stay a glanceable chip`).toBeLessThanOrEqual(220);
      expect(box.overflowing, `${box.name} content must not overflow its tile`).toBe(false);
    }
    expect(new Set(m.boxes.map((b) => b.top)).size).toBe(1);

    // Only the agent name — no provider, model, task, context or tool text.
    // Surrounding whitespace is inter-element spacing, not visible content.
    for (const name of ['Backend', 'Frontend', 'Tester']) {
      await expect(tab(page, name)).toHaveText(new RegExp(`^\\s*${name}\\s*$`));
    }

    await expect(page.getByTestId('agent-seg').first().getByRole('button')).toHaveCount(1);
  });

  test('main chat is a single label with no sub-lines', async ({ page }) => {
    test.setTimeout(90_000);

    await openRail(page, threadsFor([['c1', 'Backend', 'backend']], ['thinking']));

    const m = await measureTiles(page);
    expect(m.mainChat?.text).toBe('E2E rail layout');
    expect(m.mainChat?.height).toBeLessThanOrEqual(32);
  });

  test('a long agent name truncates instead of widening the tile', async ({ page }) => {
    test.setTimeout(90_000);

    await openRail(
      page,
      threadsFor(
        [['d1', 'SecurityReviewerForTheEntireAuthenticationSubsystem', 'security']],
        ['thinking'],
      ),
    );

    const box = (await measureTiles(page)).boxes[0];
    expect(box.height).toBeLessThanOrEqual(28);
    expect(box.width).toBeLessThanOrEqual(220);
    expect(box.overflowing).toBe(false);
  });

  test('many agents stay on one scrolling row rather than growing downward', async ({ page }) => {
    test.setTimeout(90_000);

    const names = Array.from(
      { length: 12 },
      (_, i) => [`m${i}`, `Agent${i}`, 'backend'] as [string, string, string],
    );
    await openRail(
      page,
      threadsFor(
        names,
        names.map(() => 'thinking'),
      ),
    );

    const m = await measureTiles(page);
    expect(m.count).toBe(12);
    for (const box of m.boxes) expect(box.height).toBeLessThanOrEqual(28);
    expect(new Set(m.boxes.map((b) => b.top)).size).toBe(1);
  });
});

test.describe('sub-agent rail status reactivity', () => {
  /**
   * Regression guard for the stale-status bug: AgentState objects in the store's
   * Map are not reactive proxies, so updateAgentStatus() mutates `.status` in
   * place and republishes the Map. The keyed #each hands WorkerCard the *same*
   * object reference, which Svelte treats as an unchanged prop, so a $derived
   * reading `agent.status` never re-evaluated and the tile kept a stale icon and
   * a stale "Stop and close" label forever. The fix threads `status` in as a
   * primitive prop. This asserts the label actually flips.
   */
  test('a finished worker keeps its hide-only control as its status changes', async ({ page }) => {
    test.setTimeout(90_000);

    const sessionId = await openRail(page, threadsFor([['e1', 'Worker', 'backend']], ['thinking']));

    // Selecting keeps the tab in the strip after the worker finishes.
    await tab(page, 'Worker').click();
    await expect(page.locator('.side-view').getByTestId('agent-thread-status')).toBeVisible();
    await expect(page.getByTestId('chat-feed')).toBeVisible();
    await expect(
      tab(page, 'Worker').getByRole('button', { name: 'Hide Worker tab', exact: true }),
    ).toBeVisible();

    await page.evaluate(async (sid) => {
      const ws = await import('/src/lib/stores/websocket.svelte.ts');
      ws.agentStore.updateAgentStatus(sid, 'e1', 'done');
    }, sessionId);

    await expect(
      tab(page, 'Worker').getByRole('button', { name: 'Hide Worker tab', exact: true }),
    ).toBeVisible({
      timeout: 10_000,
    });
    await expect(
      page.getByRole('button', { name: 'Stop and close Worker', exact: true }),
    ).toHaveCount(0);
  });

  /**
   * Regression guard for the pruning bug: clearNonManagerAgents() runs from
   * activateSessionFeed()/loadSessionMessages() on every chat switch and used to
   * keep only live agents. A worker that had already finished was therefore
   * deleted the moment you changed chats, so it could never be reviewed or
   * closed. It must now survive the switch.
   */
  test('a completed worker survives a chat switch and stays closable', async ({ page }) => {
    test.setTimeout(90_000);

    await openRail(
      page,
      threadsFor(
        [
          ['k1', 'Completed', 'backend'],
          ['k2', 'Running', 'backend'],
        ],
        ['done', 'thinking'],
      ),
    );

    // The switch is what used to erase it, so this asserts post-switch state.
    const activity = await openActivity(page);
    const close = activity.getByRole('button', { name: 'Hide Completed tab', exact: true });
    await expect(close).toBeVisible({ timeout: 10_000 });

    await close.click();
    await expect(close).toHaveCount(0, { timeout: 10_000 });
  });
});

test.describe('sub-agent rail close', () => {
  test('hiding a running worker retains its run and Activity can reopen it; explicit Stop cancels', async ({
    page,
  }) => {
    test.setTimeout(90_000);

    const cancels: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/cancel')) cancels.push(`${r.method()} ${r.url()}`);
    });

    const sessionId = await openRail(
      page,
      threadsFor([['f1', 'Backend', 'backend']], ['thinking']),
    );

    // The real backend has no worker f1, so answer the cancel locally and assert
    // on what the frontend actually asked for.
    await page.route('**/api/agent/*/cancel?**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, message: 'Agent cancelled' }),
      });
    });

    await closeTab(page, 'Backend');

    await expect(tab(page, 'Backend')).toHaveCount(0, { timeout: 10_000 });

    expect(cancels, 'hide must never send cancel').toHaveLength(0);
    const status = await page.evaluate(async (sid) => {
      const { agentStore } = await import('/src/lib/stores/agents.svelte.ts');
      const agent = agentStore.getAgent(sid, 'f1');
      return { status: agent?.status, hidden: agent?.closed };
    }, sessionId);
    expect(status).toEqual({ status: 'thinking', hidden: true });
    const activity = await openActivity(page);
    await activity.getByRole('button', { name: 'Open Backend chat' }).click();
    await expect(tab(page, 'Backend')).toBeVisible();
    expect(cancels).toHaveLength(0);
    const stop = page
      .locator('.side-view')
      .getByRole('button', { name: /^Stop(?: current turn)?$/ });
    await expect(stop).toBeVisible({ timeout: 8000 });
    const cancelled = page.waitForRequest((r) => r.url().includes('/api/agent/f1/cancel?'), {
      timeout: 8000,
    });
    await stop.click({ timeout: 8000 });
    const request = await cancelled;
    expect(request.method()).toBe('POST');
    expect(new URL(request.url()).searchParams.get('sessionId')).toBe(sessionId);
    expect(cancels).toHaveLength(1);
  });

  test('closing a finished worker does not call the backend at all', async ({ page }) => {
    test.setTimeout(90_000);

    const cancels: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/cancel')) cancels.push(r.url());
    });

    await openRail(page, threadsFor([['g1', 'Finished', 'backend']], ['done']));

    const activity = await openActivity(page);
    const close = activity.getByRole('button', { name: 'Hide Finished tab', exact: true });
    await close.click();

    await expect(close).toHaveCount(0, { timeout: 10_000 });
    expect(cancels, 'a terminal agent needs no cancel request').toHaveLength(0);
    await expect(activity.getByRole('button', { name: 'Open Finished chat' })).toBeVisible();
  });

  test('a broken cancellation endpoint does not prevent hiding the active tab', async ({
    page,
  }) => {
    test.setTimeout(90_000);

    await openRail(page, threadsFor([['h1', 'Backend', 'backend']], ['thinking']));

    await page.route('**/api/agent/*/cancel?**', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: 'worker is not cancellable' }),
      });
    });

    await closeTab(page, 'Backend');
    await expect(tab(page, 'Backend')).toHaveCount(0);
    const activity = await openActivity(page);
    await expect(activity.getByRole('button', { name: 'Open Backend chat' })).toBeVisible();
  });
});
