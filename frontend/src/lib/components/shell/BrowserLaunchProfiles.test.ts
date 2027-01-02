import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WorkspaceBrowser from './WorkspaceBrowser.svelte';
import { launchKey, readLaunchProfiles, startPage } from './browser-launch-profiles';

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }));
vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: () => native }));
const machineState = vi.hoisted(() => ({
  status: null as {
    accountWideDeviceAccess: boolean;
    local: { id: string };
    peers: Array<{ id: string; kind: string; name: string; online: boolean }>;
  } | null,
  paired: [] as Array<{ id: string; name: string; online: boolean }>,
}));
vi.mock('$lib/stores/devices.svelte', () => ({ deviceStore: machineState }));
vi.mock('$lib/stores/compute-nodes.svelte', () => ({
  computeNodesStore: { pairedNodes: () => machineState.paired },
}));
const props = { tabId: 'test-tab', active: true, ontitle: vi.fn() };

beforeEach(() => {
  machineState.status = null;
  machineState.paired = [];
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('accepts only explicit web start pages without credentials, fragments or parameters', () => {
  expect(startPage('https://example.org/path')).toBe('https://example.org/path');
  expect(startPage('http://localhost:4000')).toBe('http://localhost:4000/');
  for (const input of [
    'localhost:5173',
    'example.org',
    'file:///sample',
    'http://ipc.localhost',
    'https://name:pass@example.org',
    'https://example.org/#secret',
    'https://example.org/?secret',
    'https://example.org/;secret',
    'https://example.org/%3Ftoken',
    'https://example.org/%23token',
  ]) {
    expect(startPage(input)).toBeNull();
  }
  localStorage.setItem(
    launchKey(),
    JSON.stringify([{ id: 'bad', name: 'Bad link', url: 'https://sample.example/?token=abc' }]),
  );
  expect(readLaunchProfiles()).toEqual([]);
});

it('saves, renames and deletes manual start pages without navigating', async () => {
  const settings = 'Browser profiles';
  const picker = 'Browser profile';
  const view = render(WorkspaceBrowser, props);
  await fireEvent.input(view.getByLabelText('Website address'), {
    target: { value: 'https://example.org/?secret=abc' },
  });
  await fireEvent.click(view.getByLabelText(settings));
  expect(view.getByLabelText('Start page')).toHaveValue('');
  await fireEvent.click(view.getByRole('button', { name: 'New profile' }));
  await fireEvent.input(view.getByLabelText('Profile name'), { target: { value: 'Dashboard' } });
  await fireEvent.input(view.getByLabelText('Start page'), {
    target: { value: 'https://example.org/#secret' },
  });
  expect(view.getByText('Save profile')).toBeDisabled();
  expect(localStorage.getItem(launchKey())).toBeNull();
  await fireEvent.input(view.getByLabelText('Start page'), {
    target: { value: 'https://example.org/home' },
  });
  await fireEvent.click(view.getByText('Save profile'));
  expect(readLaunchProfiles()).toEqual([
    { id: expect.any(String), name: 'Dashboard', url: 'https://example.org/home' },
  ]);
  expect(localStorage.getItem(launchKey())).not.toContain('secret');
  await fireEvent.click(view.getByText('Close'));
  expect(view.queryByTitle('Website preview')).toBeNull();
  await fireEvent.click(view.getByLabelText(settings));
  expect(view.getByLabelText('Start page')).toHaveValue('');
  await fireEvent.click(view.getByRole('combobox', { name: picker }));
  await fireEvent.click(await view.findByRole('option', { name: 'Dashboard' }));
  expect(view.getByLabelText('Start page')).toHaveValue('https://example.org/home');
  await fireEvent.input(view.getByLabelText('Profile name'), {
    target: { value: 'Team dashboard' },
  });
  await fireEvent.click(view.getByText('Save profile'));
  expect(readLaunchProfiles()).toHaveLength(1);
  expect(readLaunchProfiles()[0].name).toBe('Team dashboard');
  await fireEvent.click(view.getByLabelText('Delete profile'));
  await fireEvent.click(within(await view.findByRole('alertdialog')).getByText('Delete profile'));
  expect(readLaunchProfiles()).toEqual([]);
  expect(view.queryByTitle('Website preview')).toBeNull();
  expect(props.ontitle).not.toHaveBeenCalled();
});

it('hides a native page while editing, never copies a private URL and opens only on request', async ({
  onTestFinished,
}) => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  native.listen.mockResolvedValue(vi.fn());
  native.invoke.mockImplementation(async (name) =>
    name === 'list_installed_browsers' ? [] : undefined,
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 420, 300),
  );
  const previous = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  onTestFinished(() => {
    if (previous) Object.defineProperty(document, 'elementFromPoint', previous);
    else Reflect.deleteProperty(document, 'elementFromPoint');
  });
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    value: () => document.querySelector('.viewport'),
  });
  const view = render(WorkspaceBrowser, {
    ...props,
    initialUrl: 'https://example.org/?token=private',
  });
  const actions = () =>
    native.invoke.mock.calls
      .filter(([cmd]) => cmd === 'workspace_browser')
      .map(([, args]) => args.action);
  await waitFor(() => expect(actions()[0]?.type).toBe('navigate'));
  await fireEvent.click(view.getByLabelText('Browser profiles'));
  await waitFor(() => expect(actions().at(-1)?.type).toBe('hide'));
  const field = view.getByLabelText('Start page');
  expect(field).toHaveValue('');
  await fireEvent.input(field, { target: { value: 'https://example.org/public' } });
  expect(actions().filter((action) => action.type === 'navigate')).toHaveLength(1);
  await fireEvent.click(view.getByText('Open'));
  await waitFor(() =>
    expect(actions().at(-1)).toMatchObject({ type: 'navigate', url: 'https://example.org/public' }),
  );
  expect(localStorage.getItem(launchKey())).toBeNull();
});

it('shows existing machine choices without launching or implying remote support', async () => {
  machineState.status = {
    accountWideDeviceAccess: true,
    local: { id: 'local-desktop' },
    peers: [
      { id: 'local-desktop', kind: 'desktop', name: 'Local copy', online: true },
      { id: 'node', kind: 'desktop', name: 'Linked desktop', online: true },
      { id: 'phone', kind: 'phone', name: 'Phone', online: true },
    ],
  };
  machineState.paired = [{ id: 'node', name: 'Compute offline', online: false }];
  const view = render(WorkspaceBrowser, props);
  await fireEvent.click(view.getByLabelText('Browser profiles'));
  expect(view.getByText(/sandboxed web preview\. Use the desktop/)).toBeTruthy();
  const picker = view.getByRole('combobox', { name: 'Browser machine' });
  await fireEvent.click(picker);
  expect(view.getByRole('option', { name: /Linked desktop/ })).toBeDisabled();
  expect(view.getByRole('option', { name: /Compute offline/ })).toBeDisabled();
  expect(view.queryByRole('option', { name: /Local copy|Phone/ })).toBeNull();
  expect(
    native.invoke.mock.calls.filter(
      ([command, params]) => command !== 'workspace_browser' || params?.action?.type !== 'close',
    ),
  ).toEqual([]);
  expect(readLaunchProfiles()).toEqual([]);
});

it('does not list linked desktops when linked-device access is disabled', async () => {
  machineState.status = {
    accountWideDeviceAccess: false,
    local: { id: 'local' },
    peers: [{ id: 'peer', kind: 'desktop', name: 'Hidden peer', online: true }],
  };
  const view = render(WorkspaceBrowser, props);
  await fireEvent.click(view.getByLabelText('Browser profiles'));
  await fireEvent.click(view.getByRole('combobox', { name: 'Browser machine' }));
  expect(view.queryByText('Hidden peer')).toBeNull();
  expect(view.getByRole('option', { name: /This machine/ })).toBeEnabled();
});
