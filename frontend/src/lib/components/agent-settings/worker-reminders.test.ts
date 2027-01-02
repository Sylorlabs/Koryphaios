import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import AgentSettings from '../AgentSettings.svelte';
import { apiFetch } from '$lib/api.svelte';
import { DEFAULT_AGENT_SETTINGS } from '$lib/stores/agent-settings.svelte';

vi.mock('$lib/api.svelte', async (original) => ({
  ...(await original<typeof import('$lib/api.svelte')>()),
  apiFetch: vi.fn(),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

it('saves completion timing and shows batch size only for counted reminders', async () => {
  const saved: Record<string, unknown>[] = [];
  const settings = { ...DEFAULT_AGENT_SETTINGS };
  vi.mocked(apiFetch).mockImplementation(async (url, init) => {
    if (String(url).includes('/api/agent/settings') && init?.method === 'PUT') {
      const patch = JSON.parse(String(init.body));
      Object.assign(settings, patch);
      saved.push(patch);
    }
    return Response.json({ ok: true, data: settings });
  });
  render(AgentSettings);
  await fireEvent.click(screen.getByRole('button', { name: /Agents & coordination/ }));
  const control = screen.getByRole('combobox', { name: 'Completion reminders' });
  expect(control.textContent).toContain('After each sub-agent');
  expect(screen.queryByRole('spinbutton', { name: 'Results per reminder' })).toBeNull();
  await fireEvent.click(control);
  await fireEvent.click(screen.getByRole('option', { name: 'After a set number' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Increase Results per reminder' }));
  await fireEvent.click(control);
  await fireEvent.click(screen.getByRole('option', { name: 'When all finish' }));
  expect(screen.queryByRole('spinbutton', { name: 'Results per reminder' })).toBeNull();
  expect(saved).toEqual([
    { workerCompletionNotification: 'count' },
    { workerCompletionCount: 3 },
    { workerCompletionNotification: 'all_done' },
  ]);
});
