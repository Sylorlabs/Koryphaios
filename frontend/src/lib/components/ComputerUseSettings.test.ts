import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultComputerUseSettings,
  suggestedComputerAppGrant,
  WORKSPACE_BROWSER_APP_ID,
} from '@koryphaios/shared';
import ComputerUseSettings from './ComputerUseSettings.svelte';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('$lib/api.svelte', () => ({
  apiFetch,
  parseJsonResponse: (response: Response) => response.json(),
}));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));

async function open(settings = defaultComputerUseSettings()) {
  const onchange = vi.fn().mockResolvedValue(true);
  const view = render(ComputerUseSettings, { settings, onchange });
  await fireEvent.click(screen.getByRole('button', { name: /Computer use App grants/ }));
  return { onchange, ...view };
}
async function choose(name: string, value: string) {
  await fireEvent.click(screen.getByRole('combobox', { name }));
  await fireEvent.click(screen.getByRole('option', { name: value }));
}
const respond = (data: unknown) =>
  new Response(JSON.stringify({ ok: true, data }), { status: 200 });

beforeEach(() => apiFetch.mockReset());
beforeEach(() => window.localStorage.removeItem('koryphaios-computer-use-safety-ack-v1'));
afterEach(cleanup);

describe('Computer-use settings', () => {
  it('starts available with no grants and never discovers apps on render or expansion', async () => {
    const { onchange } = await open();
    expect(
      screen.getByRole('switch', { name: 'Enable computer use' }).getAttribute('aria-checked'),
    ).toBe('true');
    expect(
      screen.getByText('No app grants. Agents cannot observe or control any app.'),
    ).toBeTruthy();
    expect(apiFetch).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('switch', { name: 'Enable computer use' }));
    expect(onchange).toHaveBeenCalledWith(expect.objectContaining({ enabled: false, apps: [] }));
  });

  it('remembers the safety acknowledgement across openings', async () => {
    await open();
    await fireEvent.click(screen.getByRole('button', { name: 'I understand' }));
    expect(screen.queryByRole('complementary', { name: 'Computer use safety notice' })).toBeNull();
    expect(window.localStorage.getItem('koryphaios-computer-use-safety-ack-v1')).toBe('1');

    cleanup();
    await open();
    expect(screen.queryByRole('complementary', { name: 'Computer use safety notice' })).toBeNull();
  });

  it('distinguishes the active runtime preset from the editor selection', async () => {
    const settings = defaultComputerUseSettings();
    render(ComputerUseSettings, { settings, activeTier: 'yolo', onchange: vi.fn() });
    await fireEvent.click(screen.getByRole('button', { name: /Computer use App grants/ }));
    expect(screen.getByText(/Active runtime preset:/).textContent).toContain('YOLO');
    await choose('Computer permission preset', 'Ask');
    expect(screen.getByText(/Active runtime preset:/).textContent).toContain('YOLO');
  });

  it('edits preset and role gates independently, including YOLO', async () => {
    const settings = defaultComputerUseSettings();
    const { onchange } = await open(settings);
    await choose('Computer permission preset', 'YOLO');
    await choose('Observe windows · YOLO', 'Allow');
    expect(onchange).toHaveBeenLastCalledWith({
      ...settings,
      byTier: { ...settings.byTier, yolo: { ...settings.byTier.yolo, observe: 'allow' } },
    });
    await choose('Computer agent role', 'Manager');
    await choose('Observe windows · Manager', 'Block');
    expect(onchange).toHaveBeenLastCalledWith({
      ...settings,
      byRole: { ...settings.byRole, manager: { ...settings.byRole.manager, observe: 'block' } },
    });
    expect(settings.byTier.yolo.observe).toBe('allow');
  });

  it('allows approval-tier and Critic role customization while keeping unimplemented capabilities blocked', async () => {
    const settings = defaultComputerUseSettings();
    settings.byTier.ask.interact = 'allow';
    settings.byRole.critic.manageWindows = 'allow';
    const { container } = await open(settings);
    await choose('Computer permission preset', 'Ask');
    await choose('Computer agent role', 'Critic');
    for (const name of [
      'Interact with windows · Ask',
      'Focus windows · Critic',
      'Read clipboard · Ask',
    ]) {
      const control = screen.getByRole('combobox', { name }) as HTMLButtonElement;
      expect(control.disabled).toBe(name === 'Read clipboard · Ask');
      if (name === 'Read clipboard · Ask') expect(control.textContent).toContain('Block');
    }
    expect(
      (
        screen.getByRole('combobox', {
          name: 'Observe windows · Critic',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
    expect(
      container.querySelector('select,input[type="checkbox"],input[type="number"]'),
    ).toBeNull();
  });

  it('checks status separately and displays honest platform limitations', async () => {
    await open();
    apiFetch.mockResolvedValueOnce(
      respond({
        platform: 'linux',
        available: false,
        capabilities: [],
        limitations: ['Wayland window capture is unsupported.'],
      }),
    );
    await fireEvent.click(screen.getByRole('button', { name: 'Check platform status' }));
    await screen.findByText('linux: Adapter unavailable');
    expect(screen.getByText('Wayland window capture is unsupported.')).toBeTruthy();
    expect(apiFetch).toHaveBeenCalledExactlyOnceWith('/api/v1/computer-use/status', {
      method: 'GET',
    });
  });

  it('explicitly discovers and deduplicates OS app identities; only a selected app gets preset grants', async () => {
    const { onchange } = await open();
    apiFetch.mockResolvedValueOnce(
      respond({
        targets: [
          { appId: 'com.example.editor', windowId: '1', title: 'Private document', pid: 42 },
          { appId: 'com.example.editor', windowId: '2', title: 'Other document', pid: 42 },
        ],
      }),
    );
    await fireEvent.click(screen.getByRole('button', { name: 'Discover running apps' }));
    await screen.findByRole('button', { name: 'Grant com.example.editor Guarded access' });
    expect(apiFetch).toHaveBeenCalledExactlyOnceWith('/api/v1/computer-use/apps?settings=1', {
      method: 'GET',
    });
    expect(
      screen.getAllByRole('button', { name: 'Grant com.example.editor Guarded access' }),
    ).toHaveLength(1);
    expect(screen.queryByText('Private document')).toBeNull();
    expect(onchange).not.toHaveBeenCalled();
    await fireEvent.click(
      screen.getByRole('button', { name: 'Grant com.example.editor Guarded access' }),
    );
    expect(onchange).toHaveBeenCalledWith(
      expect.objectContaining({
        apps: [
          {
            appId: 'com.example.editor',
            label: 'com.example.editor',
            capabilities: suggestedComputerAppGrant(defaultComputerUseSettings(), 'guarded'),
          },
        ],
      }),
    );
  });

  it('shows the capability names and lets an explicit browser grant use a friendly label', async () => {
    const { onchange } = await open();
    expect(screen.getByText('Observe windows')).toBeTruthy();
    expect(screen.getByText('Interact with windows')).toBeTruthy();
    apiFetch.mockResolvedValueOnce(
      respond({ targets: [{ appId: WORKSPACE_BROWSER_APP_ID, windowId: 'browser-1' }] }),
    );
    await fireEvent.click(screen.getByRole('button', { name: 'Discover running apps' }));
    expect(await screen.findByText('Built-in browser')).toBeTruthy();
    await fireEvent.click(
      screen.getByRole('button', { name: 'Grant Built-in browser Guarded access' }),
    );
    expect(onchange).toHaveBeenCalledWith(
      expect.objectContaining({
        apps: [
          {
            appId: WORKSPACE_BROWSER_APP_ID,
            label: 'Built-in browser',
            capabilities: suggestedComputerAppGrant(defaultComputerUseSettings(), 'guarded'),
          },
        ],
      }),
    );
  });

  it('shows real identified app and desktop fixtures immediately below discovery; explicit YOLO grant only selects one', async () => {
    const settings = defaultComputerUseSettings();
    const { onchange } = await open(settings);
    apiFetch.mockResolvedValueOnce(
      respond({
        targets: [
          {
            appId: 'macos:/Applications/Example.app/Contents/MacOS/Example',
            windowId: 'a',
            title: 'Private',
            pid: 21,
          },
          { appId: 'linux:/usr/bin/editor', windowId: 'b', title: 'Other', pid: 22 },
          {
            appId: 'desktop:macos:3',
            windowId: 'display:3',
            pid: 1,
            scope: 'desktop',
            title: 'Full screen',
          },
        ],
      }),
    );
    await fireEvent.click(screen.getByRole('button', { name: 'Discover running apps' }));
    const list = await screen.findByText('Discovered apps (3)');
    expect(screen.getByText('Example')).toBeTruthy();
    expect(screen.getByText('editor')).toBeTruthy();
    expect(screen.getByText('Full desktop · 3')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Discover running apps' }).compareDocumentPosition(list) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(onchange).not.toHaveBeenCalled();
    await choose('App grant preset', 'YOLO');
    await fireEvent.click(screen.getByRole('button', { name: 'Grant Example YOLO access' }));
    expect(onchange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        apps: [
          {
            appId: 'macos:/Applications/Example.app/Contents/MacOS/Example',
            label: 'Example',
            capabilities: suggestedComputerAppGrant(settings, 'yolo'),
          },
        ],
      }),
    );
    expect(settings.apps).toEqual([]);
    await choose('Computer agent role', 'Critic');
    expect(
      screen.getByRole('combobox', { name: 'Interact with windows · Critic' }).textContent,
    ).toContain('Preset default (allow)');
    await choose('Computer permission preset', 'Guarded');
    expect(
      screen.getByRole('combobox', { name: 'Interact with windows · Critic' }).textContent,
    ).toContain('Preset default (block)');
  });

  it('edits and removes a specific app grant without broadening other gates', async () => {
    const settings = defaultComputerUseSettings();
    settings.apps = [{ appId: 'com.example.editor', label: 'Editor', capabilities: {} }];
    const { onchange } = await open(settings);
    expect(
      screen.getByRole('combobox', { name: 'Observe windows · Editor' }).textContent,
    ).toContain('Block');
    await choose('Observe windows · Editor', 'Ask each action');
    expect(onchange).toHaveBeenLastCalledWith({
      ...settings,
      apps: [{ ...settings.apps[0], capabilities: { observe: 'ask' } }],
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Remove Editor grant' }));
    expect(onchange).toHaveBeenLastCalledWith({ ...settings, apps: [] });
  });

  it('can stop while disabled and does not claim delivered input was undone', async () => {
    const { onchange, rerender } = await open();
    const onstopped = vi.fn().mockResolvedValue(undefined);
    await rerender({ settings: defaultComputerUseSettings(), onchange, onstopped });
    apiFetch.mockResolvedValueOnce(respond({ cancelled: 1, enabled: false }));
    await fireEvent.click(screen.getByRole('button', { name: 'Stop computer actions' }));
    await screen.findByText(/Already-delivered input cannot be undone/);
    expect(apiFetch).toHaveBeenCalledExactlyOnceWith('/api/v1/computer-use/stop', {
      method: 'POST',
    });
    expect(onchange).not.toHaveBeenCalled();
    expect(onstopped).toHaveBeenCalledOnce();
  });

  it('keeps stop available while a settings save is in progress', async () => {
    const { rerender } = await open();
    await rerender({ settings: defaultComputerUseSettings(), saving: true, onchange: vi.fn() });
    expect(
      (screen.getByRole('switch', { name: 'Enable computer use' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('combobox', { name: 'Observe windows · Worker' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('button', { name: 'Stop computer actions' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('rejects malformed status and app payloads instead of rendering false support', async () => {
    await open();
    apiFetch.mockResolvedValueOnce(respond({}));
    await fireEvent.click(screen.getByRole('button', { name: 'Check platform status' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe('Invalid computer use status response'),
    );
    apiFetch.mockResolvedValueOnce(respond({ apps: [] }));
    await fireEvent.click(screen.getByRole('button', { name: 'Discover running apps' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        'Invalid computer use app discovery response',
      ),
    );
    expect(screen.queryByText('Discovered apps')).toBeNull();
  });

  it('surfaces API failures without reporting discovery or stop success', async () => {
    await open();
    apiFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: 'OS permission missing' }), { status: 403 }),
    );
    await fireEvent.click(screen.getByRole('button', { name: 'Discover running apps' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe('OS permission missing'),
    );
    expect(screen.queryByText('Discovered apps')).toBeNull();
    apiFetch.mockRejectedValueOnce(new Error('Backend unavailable'));
    await fireEvent.click(screen.getByRole('button', { name: 'Stop computer actions' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Backend unavailable'));
    expect(screen.queryByText(/Stop requested/)).toBeNull();
  });
});
