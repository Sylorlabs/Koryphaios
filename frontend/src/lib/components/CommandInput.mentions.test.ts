// @vitest-environment jsdom
import { fireEvent, render, waitFor, within } from '@testing-library/svelte';
import type { ComponentProps } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { rememberTrustedImageModel } from '$lib/utils/image-input-fallback';
const { capture, discover, settings, session } = vi.hoisted(() => ({
  capture: vi.fn(),
  discover: vi.fn(),
  settings: { computerUse: { enabled: true } },
  session: { activeSessionId: 'chat-1', sessions: [] },
}));

vi.mock('$lib/api.svelte', () => ({
  apiFetch: (url: string, options: RequestInit) => {
    if (url.includes('/computer-use/apps')) return discover(url, options);
    if (url.includes('/computer-use/capture-window')) return capture(url, options);
    return Promise.resolve(new Response('{}'));
  },
  parseJsonResponse: (response: Response) => response.json(),
}));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('./icons/ProviderIcon.svelte', async () => ({
  default: (await import('lucide-svelte/icons/circle')).default,
}));
vi.mock('$lib/stores/websocket.svelte', () => ({
  wsStore: {
    providers: [{ name: 'openai', enabled: true, authenticated: true, models: ['test-model'] }],
    feed: [],
    setYoloMode: vi.fn(),
    beginManagerContextPreview: vi.fn(),
    contextUsage: null,
  },
}));
vi.mock('$lib/stores/sessions.svelte', () => ({ sessionStore: session }));
vi.mock('$lib/stores/project.svelte', () => ({ projectStore: { currentPath: null } }));
vi.mock('$lib/stores/goals.svelte', () => ({
  goalStore: { goals: [], loaded: true, refresh: vi.fn(), selectedGoalId: '' },
}));
vi.mock('$lib/stores/goal-display.svelte', () => ({
  goalDisplayStore: { composer: false, update: vi.fn() },
}));
vi.mock('$lib/utils/now-signal.svelte', () => ({
  useNow: () => ({ now: Date.now(), unsubscribe: vi.fn() }),
  useSecondClock: () => ({ now: Date.now(), unsubscribe: vi.fn() }),
}));
vi.mock('$lib/stores/agent-settings.svelte', () => ({
  agentSettingsStore: { settings, loadSettings: vi.fn() },
}));

import CommandInput from './CommandInput.svelte';

function composer(value = '', isRunning = false) {
  const onStop = vi.fn();
  const onSend = vi.fn<ComponentProps<typeof CommandInput>['onSend']>(() => true);
  const result = render(CommandInput, {
    onSend,
    onStop,
    isRunning,
    value,
    selectedModel: 'openai:test-model',
    disableModelPreviewRequests: true,
    draftKey: 'mentions',
    fileMentions: ['src/discord.ts', 'src/file.ts'],
  });
  return { ...result, onStop, onSend, input: result.container.querySelector('textarea')! };
}

const discord = {
  appId: 'macos:/Apps/Discord.app/Contents/MacOS/Discord',
  windowId: '44:1',
  title: 'Private messages',
};
const browser = {
  scope: 'browser-tab',
  appId: 'koryphaios.workspace-browser',
  windowId: 'tab-2',
  title: 'example.org',
};
const browserUrl = URL;
const createObjectURL = vi.fn(() => 'blob:window-preview');
const revokeObjectURL = vi.fn();

function targets(...items: object[]) {
  return Response.json({ ok: true, data: { targets: items } });
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  session.activeSessionId = 'chat-1';
  settings.computerUse.enabled = true;
  discover.mockReset().mockImplementation(async () => targets(discord, browser));
  capture.mockReset().mockImplementation(async () => new Response(null, { status: 503 }));
  createObjectURL.mockClear();
  revokeObjectURL.mockClear();
  vi.stubGlobal(
    'URL',
    class extends browserUrl {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = revokeObjectURL;
    },
  );
});

describe('computer mentions', () => {
  it('filters one authenticated snapshot and sends only the chosen identity', async () => {
    const { input, onSend, findByText } = composer();
    await fireEvent.input(input, { target: { value: 'Inspect\n@' } });
    await findByText('@Discord');
    await fireEvent.input(input, { target: { value: 'Inspect\n@dis' } });
    await findByText('@discord.ts');
    expect(discover).toHaveBeenCalledTimes(1);
    expect(discover).toHaveBeenCalledWith(
      '/api/v1/computer-use/apps?sessionId=chat-1',
      expect.objectContaining({ headers: { 'X-Koryphaios-Session': 'chat-1' } }),
    );
    await fireEvent.keyDown(input, { key: 'Enter' });
    const text =
      'Inspect\n@window{"appId":"macos:/Apps/Discord.app/Contents/MacOS/Discord","windowId":"44:1"}';
    await waitFor(() => expect(input.value).toBe(text + ' '));
    expect(onSend).not.toHaveBeenCalled();
    await fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    expect(onSend.mock.calls[0]?.at(0)).toBe(text);
  });

  it('distinguishes browser tabs from desktops and ignores duplicate identifiers', async () => {
    discover.mockResolvedValueOnce(
      targets(browser, browser, { ...discord, scope: 'desktop', title: 'example.org' }),
    );
    const { input, findByText, queryByText, queryByRole } = composer();
    await fireEvent.input(input, { target: { value: '@example' } });
    const tab = await findByText('@Koryphaios browser');
    expect(queryByText('@Discord')).toBeNull();
    expect(queryByRole('button', { name: /Preview .* window/ })).toBeNull();
    await fireEvent.click(tab);
    expect(input.value).toBe('@tab{"appId":"koryphaios.workspace-browser","windowId":"tab-2"} ');
  });

  it('labels paired personal tabs separately and retains their exact window ID', async () => {
    discover.mockResolvedValueOnce(
      targets(browser, {
        ...browser,
        appId: 'koryphaios.personal-browser',
        windowId: 'paired-3',
      }),
    );
    const { input, findByText } = composer();
    await fireEvent.input(input, { target: { value: '@example' } });
    await findByText('@Koryphaios browser');
    await fireEvent.click(await findByText('@Personal browser'));
    expect(input.value).toBe('@tab{"appId":"koryphaios.personal-browser","windowId":"paired-3"} ');
  });

  it('previews a matching window while typing and attaches only after confirmation', async () => {
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1q0AAAAASUVORK5CYII=';
    const response = new Response(null, { headers: { 'Content-Type': 'image/png' } });
    vi.spyOn(response, 'blob').mockResolvedValue(
      new Blob([Uint8Array.from(atob(png), (char) => char.charCodeAt(0))], { type: 'image/png' }),
    );
    let respond!: (value: Response) => void;
    capture.mockReturnValueOnce(new Promise<Response>((resolve) => (respond = resolve)));
    rememberTrustedImageModel(localStorage, 'openai:test-model');
    const { input, onSend, findByRole, queryByRole, queryByText } = composer();
    await fireEvent.input(input, {
      target: { value: 'Compare @ Discord here', selectionStart: 17, selectionEnd: 17 },
    });
    const previewButton = await findByRole('button', { name: 'Preview Discord window' });
    expect(queryByText('Discord screenshot', { exact: true })).not.toBeNull();
    expect(queryByText('Private messages', { exact: true })).toBeNull();
    await waitFor(() => expect(capture).toHaveBeenCalledOnce());
    const [url, request] = capture.mock.calls[0];
    expect(url).toBe('/api/v1/computer-use/capture-window');
    expect(request.method).toBe('POST');
    expect(request.headers['X-Koryphaios-Session']).toBe('chat-1');
    expect(JSON.parse(request.body)).toEqual({ appId: discord.appId, windowId: discord.windowId });
    respond(response);
    await waitFor(() =>
      expect(previewButton.querySelector('img')?.getAttribute('src')).toBe('blob:window-preview'),
    );
    expect(queryByRole('button', { name: /Remove .*window screenshot/ })).toBeNull();
    await fireEvent.click(previewButton);
    const dialog = await findByRole('dialog', { name: 'Discord window preview' });
    expect(within(dialog).getByRole('img').getAttribute('src')).toBe('blob:window-preview');
    await fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(queryByRole('dialog')).toBeNull());
    expect(input.value).toBe('Compare @ Discord here');
    expect(queryByRole('button', { name: /Remove .*window screenshot/ })).toBeNull();

    await fireEvent.click(previewButton);
    await fireEvent.click(await findByRole('button', { name: 'Attach window screenshot' }));
    const thumbnail = await findByRole('img', { name: 'Discord window screenshot' });
    expect(thumbnail.getAttribute('src')).toBe(`data:image/png;base64,${png}`);
    expect(queryByText('Screenshot window', { exact: true })).toBeNull();
    expect(queryByText('Discord', { exact: true })).toBeNull();
    expect(input.value).toBe('Compare here');
    expect(capture).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:window-preview');
    expect(onSend).not.toHaveBeenCalled();
    await fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    const [text, , , attachments] = onSend.mock.calls[0]!;
    expect(text).toBe('Compare here');
    expect(attachments).toEqual([
      { type: 'image', mimeType: 'image/png', data: png, name: 'window-screenshot-discord.png' },
    ]);
  });

  it('aborts an unfinished window preview on dismissal', async () => {
    capture.mockReturnValueOnce(new Promise(() => {}));
    const { input } = composer();
    await fireEvent.input(input, { target: { value: '@discord' } });
    await waitFor(() => expect(capture).toHaveBeenCalledOnce());
    await fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(capture.mock.calls[0][1].signal.aborted).toBe(true));
  });

  it('never discovers on draft restoration, when disabled, or for a linked machine', async () => {
    const { input } = composer('@discord');
    expect(discover).not.toHaveBeenCalled();
    settings.computerUse.enabled = false;
    await fireEvent.input(input, { target: { value: '@dis' } });
    settings.computerUse.enabled = true;
    session.activeSessionId = 'linked-other';
    await fireEvent.input(input, { target: { value: '@discord' } });
    expect(discover).not.toHaveBeenCalled();
  });

  it('discards discovery after dismissal and keeps file selection available if discovery fails', async () => {
    let resolve!: (value: Response) => void;
    discover.mockReturnValueOnce(new Promise<Response>((done) => (resolve = done)));
    const { input, findByText, queryByText, onStop } = composer('', true);
    await fireEvent.input(input, { target: { value: '@' } });
    await fireEvent.keyDown(input, { key: 'Escape' });
    expect(onStop).not.toHaveBeenCalled();
    expect(discover.mock.calls[0][1].signal.aborted).toBe(true);
    resolve(targets(discord));
    discover.mockRejectedValueOnce(new Error('unavailable'));
    await fireEvent.input(input, { target: { value: '@dis' } });
    await findByText(/Window discovery unavailable/);
    expect(queryByText('@Discord')).toBeNull();
    await fireEvent.keyDown(input, { key: 'Tab' });
    expect(input.value).toBe('@src/discord.ts ');
  });
});
