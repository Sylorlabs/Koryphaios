import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  openSession: vi.fn(() => true),
  currentPath: '/tmp/alpha' as string | null,
}));

vi.mock('$lib/api.svelte', async () => {
  const actual = await vi.importActual<typeof import('$lib/api.svelte')>('$lib/api.svelte');
  return { apiFetch: mocks.apiFetch, parseJsonResponse: actual.parseJsonResponse };
});
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/stores/toast.svelte', () => ({ toastStore: { error: vi.fn(), success: vi.fn() } }));
vi.mock('$lib/stores/project.svelte', () => ({
  projectStore: {
    get currentPath() {
      return mocks.currentPath;
    },
  },
  projectDisplayName: (path: string) => path.split('/').at(-1) ?? path,
}));
vi.mock('$lib/stores/sessions.svelte', () => {
  const sessions = [
    { id: 'a1', title: 'Alpha chat', workingDirectory: '/tmp/alpha' },
    { id: 'b1', title: 'Beta chat', workingDirectory: '/tmp/beta' },
  ];
  return {
    sessionStore: {
      getSession: (id: string) => sessions.find((s) => s.id === id),
      openSession: mocks.openSession,
    },
  };
});

import ScheduledTasksSettings from './ScheduledTasksSettings.svelte';
import { scheduleStore } from '$lib/stores/schedules.svelte';

function row(id: string, sessionId: string, prompt: string) {
  return {
    id,
    sessionId,
    target: 'same_chat',
    schedule: { kind: 'interval', intervalMs: 1_800_000 },
    prompt,
    status: 'active',
    nextRunAt: Date.now() + 60_000,
    lastRunAt: null,
    lastChatId: null,
    runCount: 0,
    createdAt: 1,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  scheduleStore.reset();
  mocks.currentPath = '/tmp/alpha';
  mocks.apiFetch.mockResolvedValue(
    new Response(
      JSON.stringify({
        ok: true,
        data: [row('s-a', 'a1', 'Watch alpha deploys'), row('s-b', 'b1', 'Watch beta deploys')],
      }),
    ),
  );
});

afterEach(() => cleanup());

describe('ScheduledTasksSettings', () => {
  it('lists the current project’s schedules with their chat, and opens the chat', async () => {
    render(ScheduledTasksSettings);
    expect(screen.getByRole('heading', { name: 'Scheduled tasks' })).toBeVisible();
    const rows = await screen.findAllByTestId('schedule-row');
    // Finished/cancelled schedules are shown by default (inactivity visible).
    expect(mocks.apiFetch).toHaveBeenCalledWith('/api/schedules?includeInactive=1');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain('Watch alpha deploys');
    expect(rows[0]!.textContent).toContain('Every 30 minutes');

    await fireEvent.click(within(rows[0]!).getByRole('button', { name: 'Alpha chat' }));
    expect(mocks.openSession).toHaveBeenCalledWith('a1');
  });

  it('hides finished and cancelled schedules when the switch is turned off', async () => {
    render(ScheduledTasksSettings);
    await screen.findAllByTestId('schedule-row');
    await fireEvent.click(screen.getByRole('switch', { name: 'Show finished and cancelled' }));
    await vi.waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledWith('/api/schedules'));
  });
});
