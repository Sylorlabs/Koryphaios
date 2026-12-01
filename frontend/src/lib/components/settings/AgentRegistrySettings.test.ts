// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock, copyMock } = vi.hoisted(() => ({ fetchMock: vi.fn(), copyMock: vi.fn() }));

vi.mock('$lib/api.svelte', async () => {
  const actual = await vi.importActual<typeof import('$lib/api.svelte')>('$lib/api.svelte');
  return { ...actual, apiFetch: fetchMock };
});
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/utils/clipboard', () => ({ copyText: copyMock }));
vi.mock('$lib/stores/toast.svelte', () => ({
  toastStore: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

import AgentRegistrySettings from './AgentRegistrySettings.svelte';
import { agentRegistryStore } from '$lib/stores/agent-registry.svelte';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

let agents: Array<Record<string, unknown>> = [];
let builtins: Array<Record<string, unknown>> = [];
const listing = () => ({
  ok: true,
  data: {
    registry: {
      ok: true,
      url: 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json',
      fetchedAt: Date.now(),
      source: 'network',
    },
    agents,
    builtins,
  },
});

beforeEach(() => {
  fetchMock.mockReset();
  copyMock.mockReset();
  copyMock.mockResolvedValue(undefined);
  builtins = [];
  agents = [
    {
      id: 'mine',
      name: 'Mine',
      source: 'custom',
      status: 'probe-failed',
      providerName: 'acp:mine',
      command: '/opt/mine',
      args: ['acp'],
      envNames: ['MINE_TOKEN'],
      permissionProfile: 'bridge-only',
      cwdPolicy: 'workspace',
      probe: { ok: false, checkedAt: Date.now(), durationMs: 5, models: [], error: 'protocol 2' },
    },
    {
      id: 'goose',
      name: 'Goose',
      source: 'autodetect',
      status: 'available',
      command: '/usr/bin/goose',
      args: ['acp'],
      argsVerified: false,
    },
    {
      id: 'agoragentic-acp',
      name: 'Agoragentic',
      source: 'registry',
      status: 'not-added',
      description: 'A registry agent',
      registryId: 'agoragentic-acp',
      install: {
        kind: 'npx',
        command: 'npx',
        args: ['-y', 'agoragentic-mcp@1.3.0', '--acp'],
        instructions: 'Runs via npx: npx -y agoragentic-mcp@1.3.0 --acp',
      },
      command: 'npx',
      args: ['-y', 'agoragentic-mcp@1.3.0', '--acp'],
    },
  ];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/agents/registry')) return json(listing());
    if (url === '/api/agents/custom' && init?.method === 'POST') {
      return json({
        ok: true,
        data: {
          id: 'agoragentic',
          providerName: 'acp:agoragentic',
          status: 'ready',
          probe: {
            ok: true,
            checkedAt: Date.now(),
            durationMs: 9,
            models: ['fast'],
            protocolVersion: 1,
          },
        },
      });
    }
    if (url === '/api/agents/mine/probe') {
      return json({
        ok: true,
        data: { ok: true, checkedAt: Date.now(), durationMs: 9, models: [], protocolVersion: 1 },
      });
    }
    if (url === '/api/agents/custom/mine' && init?.method === 'DELETE') return json({ ok: true });
    return json({ ok: false, error: 'unexpected' }, 404);
  });
});

afterEach(async () => {
  cleanup();
  // The store is a module singleton: reset it to this file's fixture listing.
  fetchMock.mockImplementation(async () => json(listing()));
  await agentRegistryStore.load();
});

async function tab(name: RegExp) {
  await fireEvent.click(await screen.findByRole('radio', { name }));
}

async function openCustomForm() {
  await tab(/Custom/);
  await fireEvent.click(await screen.findByRole('button', { name: /Add an agent/ }));
  return screen.findByRole('form', { name: 'Add a custom agent' });
}

describe('Agents settings', () => {
  it('does not fetch until the pane is active', async () => {
    const view = render(AgentRegistrySettings, { active: false });
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
    await view.rerender({ active: true });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/agents/registry', {}, 30_000));
  });

  it('lists PATH candidates as suggestions with unverified arguments', async () => {
    render(AgentRegistrySettings, { active: true });
    await screen.findByText('Goose');
    const pane = await screen.findByTestId('agent-tab-installed');
    expect(within(pane).getByText('Goose')).toBeTruthy();
    expect(within(pane).getByText(/not verified/)).toBeTruthy();
    expect(screen.getByRole('radio', { name: /On this machine \(1\)/ })).toBeTruthy();
  });

  it('shows registry descriptions and copyable install commands, and Add only prefills the form', async () => {
    render(AgentRegistrySettings, { active: true });
    await tab(/Registry/);
    const pane = await screen.findByTestId('agent-tab-registry');
    expect(within(pane).getByText('A registry agent')).toBeTruthy();
    await fireEvent.click(
      within(pane).getByRole('button', { name: 'Copy install command for Agoragentic' }),
    );
    expect(copyMock).toHaveBeenCalledWith('npx -y agoragentic-mcp@1.3.0 --acp');
    await fireEvent.click(within(pane).getByRole('button', { name: 'Add Agoragentic' }));
    // Nothing was posted: Add moved to the form with the suggestion prefilled.
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/agents/custom')).toBe(false);
    const form = await screen.findByRole('form', { name: 'Add a custom agent' });
    expect((within(form).getByPlaceholderText('My agent') as HTMLInputElement).value).toBe(
      'Agoragentic',
    );
    expect(
      within(form)
        .getAllByTestId('agent-arg-chip')
        .map((chip) => chip.textContent?.trim()),
    ).toEqual(['-y', 'agoragentic-mcp@1.3.0', '--acp']);
    expect(within(form).getByText(/may download the agent/)).toBeTruthy();
  });

  it('adds a custom agent with secret env and shows the probe verdict', async () => {
    render(AgentRegistrySettings, { active: true });
    await tab(/Registry/);
    await fireEvent.click(
      within(await screen.findByTestId('agent-tab-registry')).getByRole('button', {
        name: 'Add Agoragentic',
      }),
    );
    const form = await screen.findByRole('form', { name: 'Add a custom agent' });
    await fireEvent.click(within(form).getByRole('button', { name: /Add variable/ }));
    const name = within(form).getByLabelText('Variable name');
    await fireEvent.input(name, { target: { value: 'AGO_TOKEN' } });
    const value = within(form).getByLabelText('Value for AGO_TOKEN') as HTMLInputElement;
    expect(value.type).toBe('password');
    await fireEvent.input(value, { target: { value: 's3cret' } });
    await fireEvent.click(within(form).getByRole('button', { name: /Add and probe/ }));
    await waitFor(() =>
      expect(screen.getByTestId('agent-probe-verdict').textContent).toContain('Passed · ACP v1'),
    );
    const post = fetchMock.mock.calls.find(([url]) => url === '/api/agents/custom')!;
    expect(JSON.parse(String((post[1] as RequestInit).body))).toEqual({
      label: 'Agoragentic',
      command: 'npx',
      args: ['-y', 'agoragentic-mcp@1.3.0', '--acp'],
      env: { AGO_TOKEN: 's3cret' },
      permissionProfile: 'bridge-only',
      cwdPolicy: 'workspace',
      registryId: 'agoragentic-acp',
      probe: true,
    });
  });

  it('refuses a loader variable before sending anything', async () => {
    render(AgentRegistrySettings, { active: true });
    const form = await openCustomForm();
    await fireEvent.input(within(form).getByPlaceholderText('My agent'), {
      target: { value: 'X' },
    });
    await fireEvent.input(within(form).getByPlaceholderText(/absolute path/), {
      target: { value: 'x-agent' },
    });
    await fireEvent.click(within(form).getByRole('button', { name: /Add variable/ }));
    await fireEvent.input(within(form).getByLabelText('Variable name'), {
      target: { value: 'LD_PRELOAD' },
    });
    await fireEvent.click(within(form).getByRole('button', { name: /Add and probe/ }));
    expect(screen.getByTestId('agent-form-error').textContent).toMatch(/LD_PRELOAD cannot be set/);
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/agents/custom')).toBe(false);
  });

  it('surfaces a 409 conflict from the server', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.startsWith('/api/agents/registry')
        ? json(listing())
        : json({ ok: false, error: 'Agent "x" already exists' }, 409),
    );
    render(AgentRegistrySettings, { active: true });
    const form = await openCustomForm();
    await fireEvent.input(within(form).getByPlaceholderText('My agent'), {
      target: { value: 'X' },
    });
    await fireEvent.input(within(form).getByPlaceholderText(/absolute path/), {
      target: { value: 'x-agent' },
    });
    await fireEvent.click(within(form).getByRole('button', { name: /Save without probe/ }));
    await waitFor(() =>
      expect(screen.getByTestId('agent-form-error').textContent).toBe('Agent "x" already exists'),
    );
  });

  it('shows status and last probe for added agents, re-probes, and removes after confirmation', async () => {
    render(AgentRegistrySettings, { active: true });
    await tab(/Custom/);
    const row = await screen.findByTestId('custom-agent-mine');
    expect(within(row).getByTestId('custom-agent-status').textContent).toBe('Probe failed');
    expect(within(row).getByTestId('custom-agent-probe').textContent).toContain(
      'Failed: protocol 2',
    );
    expect(within(row).getByText(/env: MINE_TOKEN/)).toBeTruthy();
    await fireEvent.click(within(row).getByRole('button', { name: 'Probe Mine' }));
    await waitFor(() =>
      expect(within(row).getByTestId('custom-agent-status').textContent).toBe('Ready'),
    );

    await fireEvent.click(within(row).getByRole('button', { name: 'Remove Mine' }));
    expect(
      fetchMock.mock.calls.some(
        ([, init]) => (init as RequestInit | undefined)?.method === 'DELETE',
      ),
    ).toBe(false);
    await fireEvent.click(within(row).getByRole('button', { name: 'Confirm remove' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/agents/custom/mine', { method: 'DELETE' }),
    );
  });

  it('shows built-in tools as already supported instead of asking to install them', async () => {
    builtins = [
      {
        provider: 'antigravity',
        name: 'Antigravity',
        installed: true,
        binaryPath: '/usr/bin/agy',
        registryIds: ['antigravity-acp'],
      },
    ];
    agents.push({
      id: 'antigravity-acp',
      name: 'Google Antigravity',
      source: 'registry',
      status: 'not-added',
      builtinProvider: 'antigravity',
      registryId: 'antigravity-acp',
      install: { kind: 'binary', instructions: 'Published as a platform binary.' },
    });
    await agentRegistryStore.load();
    render(AgentRegistrySettings, { active: true });
    const machine = await screen.findByTestId('builtin-agent-antigravity');
    expect(within(machine).getByText('Antigravity')).toBeTruthy();
    expect(within(machine).queryByRole('button', { name: /Add/ })).toBeNull();
    await tab(/Registry/);
    const section = await screen.findByTestId('agent-section-builtin');
    expect(within(section).getByText('Google Antigravity')).toBeTruthy();
    expect(within(section).getByText(/Nothing to add/)).toBeTruthy();
    expect(within(section).queryByRole('button', { name: 'Add Google Antigravity' })).toBeNull();
  });

  it('searches the registry by name and description, and clears', async () => {
    agents.push({
      id: 'zed-agent',
      name: 'Zed Agent',
      source: 'registry',
      status: 'not-added',
      description: 'Edits quickly',
    });
    await agentRegistryStore.load();
    render(AgentRegistrySettings, { active: true });
    await tab(/Registry/);
    const search = screen.getByLabelText('Search agents');
    await fireEvent.input(search, { target: { value: 'quickly' } });
    expect(screen.queryByText('Agoragentic')).toBeNull();
    expect(screen.getByText('Zed Agent')).toBeTruthy();
    await fireEvent.input(search, { target: { value: 'nothing-like-this' } });
    expect(screen.getByText(/No registry agent matches/)).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(screen.getByText('Agoragentic')).toBeTruthy();
  });

  it('cancels the add form and returns to the tab it came from', async () => {
    render(AgentRegistrySettings, { active: true });
    await tab(/Registry/);
    await fireEvent.click(await screen.findByRole('button', { name: 'Add Agoragentic' }));
    const form = await screen.findByRole('form', { name: 'Add a custom agent' });
    await fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('form', { name: 'Add a custom agent' })).toBeNull();
    expect(screen.getByTestId('agent-tab-registry')).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/agents/custom')).toBe(false);
  });

  it('cancels a running probe by aborting its request, without reporting an error', async () => {
    let signal: AbortSignal | undefined;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/agents/registry')) return json(listing());
      signal = init?.signal ?? undefined;
      return new Promise<Response>((_, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    });
    render(AgentRegistrySettings, { active: true });
    const form = await openCustomForm();
    await fireEvent.input(within(form).getByPlaceholderText('My agent'), {
      target: { value: 'X' },
    });
    await fireEvent.input(within(form).getByPlaceholderText(/absolute path/), {
      target: { value: 'x-agent' },
    });
    await fireEvent.click(within(form).getByRole('button', { name: /Add and probe/ }));
    await fireEvent.click(await within(form).findByRole('button', { name: 'Cancel probe' }));
    expect(signal?.aborted).toBe(true);
    expect(screen.queryByRole('form', { name: 'Add a custom agent' })).toBeNull();
    expect(screen.queryByTestId('agent-form-error')).toBeNull();
    expect(screen.queryByTestId('agent-probe-verdict')).toBeNull();
  });
});
