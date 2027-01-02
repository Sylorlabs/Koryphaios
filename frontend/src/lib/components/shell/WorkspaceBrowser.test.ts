import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { browserAddress, type BrowserPage } from './workspace-browser';
import WorkspaceBrowser from './WorkspaceBrowser.svelte';

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(), open: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }));
vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: () => native }));
vi.mock('@tauri-apps/plugin-shell', () => ({ open: native.open }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('accepts HTTPS and local dev servers, excluding app protocols and credentials', () => {
  expect(browserAddress('example.org')?.href).toBe('https://example.org/');
  expect(browserAddress('localhost:5173/example')?.href).toBe('http://localhost:5173/example');
  for (const url of [
    'javascript:alert(1)',
    'javascript:1',
    'file:///test',
    'ws://example.org',
    'https://u:p@example.org',
    'http://ipc.localhost',
  ]) {
    expect(browserAddress(url)).toBeNull();
  }
});

it('uses a sandboxed web preview with an external fallback in non-desktop browsers', async () => {
  // Keep happy-dom from loading a real site.
  vi.spyOn(HTMLIFrameElement.prototype, 'setAttribute').mockImplementation(function (
    this: HTMLIFrameElement,
    key,
    value,
  ) {
    if (key !== 'src') Element.prototype.setAttribute.call(this, key, value);
  });
  const view = render(WorkspaceBrowser, {
    tabId: 'a',
    active: true,
    ontitle: vi.fn(),
  });
  expect(view.getByText(/Web preview/)).toBeTruthy();
  await fireEvent.input(view.getByLabelText('Website address'), {
    target: { value: 'https://example.org' },
  });
  await fireEvent.click(view.getByLabelText('Go'));
  expect(view.getByTitle('Website preview').getAttribute('sandbox')).toBe(
    'allow-scripts allow-forms',
  );
  expect(view.getByText('Open in a new tab').getAttribute('href')).toBe('https://example.org/');
  expect(native.invoke).not.toHaveBeenCalled();
});

it('offers an installed browser before opening any site in the private tab', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  native.listen.mockResolvedValue(vi.fn());
  native.invoke.mockResolvedValueOnce([{ id: 'external', name: 'Example', isDefault: true }]);
  const view = render(WorkspaceBrowser, { tabId: 'private', active: true, ontitle: vi.fn() });
  expect(view.getByText(/browse privately here\. Sign in on the site/)).toBeTruthy();
  expect(await view.findByText(/choose an installed browser/)).toBeTruthy();
  await fireEvent.input(view.getByLabelText('Website address'), {
    target: { value: 'example.org' },
  });
  await fireEvent.click(view.getByRole('combobox'));
  await fireEvent.click(await view.findByText('Example'));
  expect(native.invoke.mock.calls).toEqual([
    ['list_installed_browsers'],
    ['open_in_installed_browser', { browserId: 'external', url: 'https://example.org/' }],
  ]);
});

it('uses a distinct native child, follows redirects, opens externally, hides and closes it', async ({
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
  const off = vi.fn();
  native.listen.mockResolvedValue(off);
  native.invoke.mockImplementation(async (name) =>
    name === 'list_installed_browsers'
      ? [{ id: 'one', name: 'Example', isDefault: true }]
      : undefined,
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(10, 40, 500, 300),
  );
  const ontitle = vi.fn();
  const props = { tabId: 'a', active: true, initialUrl: 'example.org', ontitle };
  const view = render(WorkspaceBrowser, props);
  const host = view.container.querySelector('.viewport');
  const previous = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  onTestFinished(() => {
    if (previous) Object.defineProperty(document, 'elementFromPoint', previous);
    else Reflect.deleteProperty(document, 'elementFromPoint');
  });
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => host });
  const actions = () =>
    native.invoke.mock.calls
      .filter(([name]) => name === 'workspace_browser')
      .map(([, args]) => args);
  await waitFor(() => expect(actions()[0]?.action.type).toBe('navigate'));
  const id = actions()[0].id;
  const page = (payload: BrowserPage) => native.listen.mock.calls[0][1]({ payload });
  page({ id: 'other', url: 'https://different.org', loading: false });
  expect(ontitle).not.toHaveBeenCalledWith('different.org');
  page({ id, url: 'https://redirect.org', loading: false });
  expect(ontitle).toHaveBeenCalledWith('redirect.org');
  await fireEvent.click(view.getByRole('combobox'));
  await waitFor(() => expect(actions().at(-1)?.action.type).toBe('hide'));
  await fireEvent.click(await view.findByText('Example'));
  expect(native.invoke).toHaveBeenCalledWith('open_in_installed_browser', {
    browserId: 'one',
    url: 'https://redirect.org/',
  });
  await waitFor(() => expect(actions().at(-1)?.action.type).toBe('layout'));
  await view.rerender({ ...props, active: false });
  await waitFor(() => expect(actions().at(-1)?.action.type).toBe('hide'));
  await view.rerender(props);
  await waitFor(() => expect(actions().at(-1)?.action.type).toBe('layout'));
  view.unmount();
  await waitFor(() => expect(actions().at(-1)).toEqual({ id, action: { type: 'close' } }));
  expect(off).toHaveBeenCalled();
});

it('opens the OS default browser only after an explicit valid user action, even with no browser inventory', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  native.listen.mockResolvedValue(vi.fn());
  native.invoke.mockRejectedValueOnce(new Error('Synthetic inventory unavailable'));
  native.open.mockResolvedValue(undefined);
  const view = render(WorkspaceBrowser, { tabId: 'default', active: true, ontitle: vi.fn() });
  const open = view.getByRole('button', { name: 'Open in default browser' });
  expect(open).toBeDisabled();
  expect(native.open).not.toHaveBeenCalled();
  await fireEvent.input(view.getByLabelText('Website address'), { target: { value: 'file:///private' } });
  await fireEvent.click(open);
  expect(view.getByRole('alert')).toHaveTextContent('valid website address');
  expect(native.open).not.toHaveBeenCalled();
  await fireEvent.input(view.getByLabelText('Website address'), { target: { value: 'https://example.org/' } });
  await fireEvent.click(open);
  await waitFor(() => expect(native.open).toHaveBeenCalledExactlyOnceWith('https://example.org/'));
  expect(native.invoke.mock.calls.map(([name]) => name)).toEqual(['list_installed_browsers']);
});
