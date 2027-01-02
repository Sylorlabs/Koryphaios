import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@koryphaios/shared';

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  sessions: [] as Session[],
  forkSession: vi.fn(async () => 'fork-new'),
  mergeFork: vi.fn(async () => true),
  openSession: vi.fn(() => true),
  focus: vi.fn(),
}));

vi.mock('$lib/api.svelte', async () => {
  const actual = await vi.importActual<typeof import('$lib/api.svelte')>('$lib/api.svelte');
  return { apiFetch: mocks.apiFetch, parseJsonResponse: actual.parseJsonResponse };
});
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/stores/toast.svelte', () => ({ toastStore: { error: vi.fn(), success: vi.fn() } }));
vi.mock('$lib/stores/sessions.svelte', () => ({
  sessionStore: {
    get sessions() {
      return mocks.sessions;
    },
    getSession: (id: string) => mocks.sessions.find((s) => s.id === id),
    forkSession: mocks.forkSession,
    mergeFork: mocks.mergeFork,
    openSession: mocks.openSession,
  },
}));
vi.mock('$lib/stores/message-focus.svelte', () => ({
  messageFocusStore: { request: mocks.focus },
}));

import ChatHeader from './ChatHeader.svelte';
import ChatSchedulesPanel from './ChatSchedulesPanel.svelte';
import { scheduleStore } from '$lib/stores/schedules.svelte';
import { pendingResumeStore } from '$lib/stores/pending-resume.svelte';

function chat(id: string, title: string, extra: Partial<Session> = {}): Session {
  return {
    id,
    title,
    workingDirectory: '/tmp/project',
    messageCount: 3,
    totalTokensIn: 0,
    totalTokensOut: 0,
    totalCost: 0,
    createdAt: 1,
    updatedAt: 2,
    ...extra,
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

const source = chat('source', 'Release planning');
const fork = chat('fork-1', 'Release planning (fork)', {
  forkedFromSessionId: 'source',
  forkedFromMessageId: 'msg-7',
  forkedAt: new Date(2026, 10, 24, 10, 5).getTime(),
});

beforeEach(() => {
  vi.clearAllMocks();
  scheduleStore.reset();
  pendingResumeStore.reset();
  mocks.sessions = [source, fork];
  mocks.apiFetch.mockImplementation(async (url: string) => {
    if (url.endsWith('/pending-resume')) return json({ ok: true, pendingResume: null });
    if (url.startsWith('/api/schedules')) {
      return json({
        ok: true,
        data: [
          {
            id: 'sch-1',
            sessionId: 'source',
            target: 'new_chat',
            schedule: { kind: 'daily', time: '09:00', weekdays: [1, 2, 3, 4, 5] },
            prompt: 'Summarize overnight CI',
            status: 'active',
            nextRunAt: Date.now() + 3_600_000,
            lastRunAt: null,
            lastChatId: null,
            runCount: 2,
            createdAt: 1,
          },
        ],
      });
    }
    if (url === '/api/schedules/sch-1') {
      return json({
        ok: true,
        data: {
          id: 'sch-1',
          sessionId: 'source',
          target: 'new_chat',
          schedule: { kind: 'daily', time: '09:00', weekdays: [1, 2, 3, 4, 5] },
          prompt: 'Summarize overnight CI',
          status: 'cancelled',
          nextRunAt: 0,
          runCount: 2,
          createdAt: 1,
        },
      });
    }
    return json({ ok: false }, 404);
  });
});

afterEach(() => cleanup());

async function openMenu(title: string) {
  await fireEvent.click(screen.getByRole('button', { name: `Chat menu for ${title}` }));
  return screen.getByRole('menu', { name: `Actions for ${title}` });
}

describe('ChatHeader menu', () => {
  it('forks the whole chat at its latest finished point', async () => {
    render(ChatHeader, { props: { session: source } });
    const menu = await openMenu('Release planning');
    await fireEvent.click(within(menu).getByRole('menuitem', { name: /Fork chat/ }));
    expect(mocks.forkSession).toHaveBeenCalledWith('source');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('closes the menu with Escape and returns focus to the trigger', async () => {
    render(ChatHeader, { props: { session: source } });
    const menu = await openMenu('Release planning');
    await fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Chat menu for Release planning' }),
    );
  });

  it('keeps Fork chat in the chat menu without duplicating the workspace scheduled tasks action', async () => {
    render(ChatHeader, { props: { session: source } });
    const menu = await openMenu('Release planning');
    expect(within(menu).getByRole('menuitem', { name: /Fork chat/ })).toBeVisible();
    expect(within(menu).queryByRole('menuitem', { name: /Scheduled tasks/ })).toBeNull();
  });

  it('renders scheduled tasks as an embedded region, fetches only its chat and cancels a row', async () => {
    render(ChatSchedulesPanel, { props: { sessionId: source.id, chatTitle: source.title } });
    const panel = await screen.findByRole('region', { name: 'Scheduled tasks' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      '/api/schedules?sessionId=source&includeInactive=1',
    );
    const row = await within(panel).findByTestId('schedule-row');
    expect(row.textContent).toContain('Summarize overnight CI');
    expect(row.textContent).toContain('Weekdays');
    expect(row.textContent).toContain('New chat each run');
    expect(row.textContent).toContain('Next run');
    await fireEvent.click(
      within(panel).getByRole('button', { name: 'Cancel scheduled task: Summarize overnight CI' }),
    );
    expect(mocks.apiFetch).toHaveBeenCalledWith('/api/schedules/sch-1', { method: 'DELETE' });
    await vi.waitFor(() => expect(row.textContent).toContain('Cancelled'));
  });
});

describe('ForkLineageBar', () => {
  it('shows nothing for an original chat', () => {
    render(ChatHeader, { props: { session: source } });
    expect(screen.queryByTestId('fork-lineage-bar')).toBeNull();
  });

  it('links to the source message and merges back in the chosen mode', async () => {
    render(ChatHeader, { props: { session: fork } });
    const bar = screen.getByTestId('fork-lineage-bar');
    expect(bar.textContent).toContain('Forked from');

    await fireEvent.click(within(bar).getByRole('button', { name: 'Release planning' }));
    expect(mocks.openSession).toHaveBeenCalledWith('source');
    expect(mocks.focus).toHaveBeenCalledWith('source', 'msg-7');

    await fireEvent.click(within(bar).getByRole('button', { name: /Merge back/ }));
    const menu = screen.getByRole('menu', { name: 'Merge this fork back' });
    await fireEvent.click(within(menu).getByRole('menuitem', { name: /Merge the new messages/ }));
    expect(mocks.mergeFork).toHaveBeenCalledWith('fork-1', 'messages');
  });

  it('offers a summary merge too', async () => {
    render(ChatHeader, { props: { session: fork } });
    await fireEvent.click(screen.getByRole('button', { name: /Merge back/ }));
    await fireEvent.click(screen.getByRole('menuitem', { name: /Merge a summary/ }));
    expect(mocks.mergeFork).toHaveBeenCalledWith('fork-1', 'summary');
  });

  it('shows Merged instead of the merge action once merged', () => {
    render(ChatHeader, { props: { session: { ...fork, forkMergedAt: Date.now() } } });
    expect(screen.getByTestId('fork-merged-badge').textContent).toContain('Merged');
    expect(screen.queryByRole('button', { name: /Merge back/ })).toBeNull();
  });

  it('disables merging when the source chat is gone', () => {
    mocks.sessions = [fork];
    render(ChatHeader, { props: { session: fork } });
    expect(screen.getByRole('button', { name: /Merge back/ })).toBeDisabled();
    expect(screen.getByTestId('fork-lineage-bar').textContent).toContain('no longer available');
  });
});
