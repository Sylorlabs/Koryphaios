import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { apiFetch } from '$lib/api.svelte';
import { projectStore } from '$lib/stores/project.svelte';
import { DEFAULT_AGENT_SETTINGS } from '$lib/stores/agent-settings.svelte';
import AgentSettings from '../AgentSettings.svelte';

vi.mock('$lib/api.svelte', async (original) => ({
  ...(await original<typeof import('$lib/api.svelte')>()),
  apiFetch: vi.fn(),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
  projectStore.clearWorkspace();
  vi.clearAllMocks();
});

it('role editor pins project identity, ignores an old response, and never carries dirty text across projects', async () => {
  projectStore.clearWorkspace();
  projectStore.setProject('/fixture/alpha');
  let resolveAlpha!: (response: Response) => void;
  const stalled = new Promise<Response>((done) => {
    resolveAlpha = done;
  });
  let alphaLoads = 0;
  const notes: Record<string, Record<string, string>> = {
    '/fixture/alpha': { manager: 'alpha-only', review: 'legacy alpha review' },
    '/fixture/beta': { manager: 'beta-only', review: 'legacy beta review' },
  };
  const data = (root: string) =>
    Response.json({
      ok: true,
      data: { projectRoot: root, notes: notes[root], sharedLegacy: true },
    });
  const saves: Array<Record<string, unknown>> = [];
  vi.mocked(apiFetch).mockImplementation(async (url, init) => {
    const path = String(url);
    if (path.includes('/settings/role-notes')) {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        saves.push(body);
        notes[body.projectRoot] = { ...notes[body.projectRoot], [body.role]: body.content };
        return data(body.projectRoot);
      }
      const root = new URL(path, 'http://localhost').searchParams.get('projectRoot')!;
      if (root === '/fixture/alpha' && alphaLoads++ === 0) return stalled;
      return data(root);
    }
    return Response.json({ ok: true, data: DEFAULT_AGENT_SETTINGS });
  });
  render(AgentSettings);
  await fireEvent.click(screen.getByRole('button', { name: /Agents & coordination/ }));
  const region = screen.getByRole('region', { name: 'Role guidance' });
  await fireEvent.click(within(region).getByRole('button', { name: /^Manager(?:\s|$)/ }));
  const editor = () => within(region).getByRole('textbox', { name: 'Manager guidance' });
  expect(editor()).toBeDisabled();
  projectStore.setProject('/fixture/beta');
  await tick();
  await waitFor(() => expect(editor()).toHaveValue('beta-only'));
  resolveAlpha(data('/fixture/alpha'));
  await tick();
  expect(editor()).toHaveValue('beta-only');
  await fireEvent.input(editor(), { target: { value: 'beta draft' } });
  projectStore.setProject('/fixture/alpha');
  await tick();
  await waitFor(() => expect(editor()).toHaveValue('alpha-only'));
  expect(within(region).getByRole('button', { name: 'Save Manager guidance' })).toBeDisabled();
  projectStore.setProject('/fixture/beta');
  await tick();
  await waitFor(() => expect(editor()).toHaveValue('beta draft'));
  await fireEvent.click(within(region).getByRole('button', { name: 'Save Manager guidance' }));
  await waitFor(() => expect(saves).toHaveLength(1));
  expect(saves[0]).toEqual({
    projectRoot: '/fixture/beta',
    role: 'manager',
    expected: 'beta-only',
    content: 'beta draft',
  });
  expect(notes['/fixture/alpha'].manager).toBe('alpha-only');
});
