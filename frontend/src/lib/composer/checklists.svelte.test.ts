import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { expect, it, vi } from 'vitest';
import Host from './checklists-test-host.svelte';
import { checklistStore } from '$lib/stores/checklists.svelte';
const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('$lib/api.svelte', () => ({ apiFetch }));
vi.mock('$lib/stores/sessions.svelte', () => ({ sessionStore: { activeSessionId: 'main' } }));
vi.mock('$lib/stores/project.svelte', () => ({ projectStore: { currentPath: '/project' } }));
const row = (id: string, owner: string) => ({
  id,
  title: id,
  scope: 'session' as const,
  sessionId: owner,
  items: [],
  activity: [],
  createdAt: 1,
  updatedAt: 1,
});
it('routes a targeted palette event to exactly one composer and direct slash creation to its caller', async () => {
  apiFetch.mockResolvedValue({ json: async () => ({ ok: true, data: [] }) });
  await checklistStore.refresh();
  render(Host, { sessionId: 'main' });
  render(Host, { sessionId: 'side' });
  render(Host, { sessionId: 'side' });
  checklistStore.handleUpdated({ checklist: row('main-plan', 'main') });
  await tick();
  expect(screen.getByTestId('main').textContent).toBe('open:1');
  expect(screen.getAllByTestId('side').map((e) => e.textContent)).toEqual(['closed:0', 'closed:0']);
  apiFetch.mockResolvedValueOnce({
    json: async () => ({ ok: true, data: row('side-plan', 'side') }),
  });
  window.dispatchEvent(
    new CustomEvent('kory:checklist-action', {
      cancelable: true,
      detail: { title: 'child only', sessionId: 'side' },
    }),
  );
  await waitFor(() =>
    expect(apiFetch.mock.calls.filter((call) => call[1]?.method === 'POST')).toHaveLength(1),
  );
  expect(apiFetch.mock.calls.at(-1)?.[1]?.body).toBe(
    JSON.stringify({ title: 'child only', sessionId: 'side', scope: 'session' }),
  );
  apiFetch.mockResolvedValueOnce({
    json: async () => ({ ok: true, data: row('main-direct', 'main') }),
  });
  await fireEvent.click(screen.getByRole('button', { name: 'Create main' }));
  await waitFor(() =>
    expect(apiFetch.mock.calls.filter((call) => call[1]?.method === 'POST')).toHaveLength(2),
  );
  expect(apiFetch.mock.calls.at(-1)?.[1]?.body).toBe(
    JSON.stringify({ title: 'direct main', sessionId: 'main', scope: 'session' }),
  );
});
