import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TerminalInfo } from '@koryphaios/shared';

const backend = vi.hoisted(() => ({
  tables: {} as Record<string, TerminalInfo[]>,
  nextId: 1,
  calls: [] as {
    sessionId: string;
    path: string;
    method: string;
    body?: unknown;
  }[],
}));

vi.mock('$lib/utils/api-json', () => ({
  ApiRequestError: class extends Error {},
  requestSessionJson: vi.fn(async (sessionId: string, path: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    backend.calls.push({
      sessionId,
      path,
      method,
      ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
    });
    const url = new URL(path, 'http://x');
    if (url.pathname === '/api/terminals/freebuff-readiness' && method === 'GET')
      return {
        mode: 'manual-terminal',
        command: 'freebuff',
        installedOnBackendPath: true,
        managedAutomationSupported: false,
      };
    if (url.pathname === '/api/terminals' && method === 'GET')
      return { ok: true, terminals: backend.tables[sessionId] ?? [] };
    if (url.pathname === '/api/terminals' && method === 'POST') {
      const body = JSON.parse(String(init.body));
      const id = `t${backend.nextId++}`;
      const terminal: TerminalInfo = {
        id,
        sessionId,
        scope: body.scope,
        preset: body.preset,
        name: body.preset === 'manual-freebuff' ? 'Freebuff terminal' : `zsh ${id}`,
        cwd: '/w',
        shell: 'zsh',
        cols: 80,
        rows: 24,
        status: 'running',
        exitCode: null,
        signal: null,
        createdAt: 1,
        exitedAt: null,
        lastSeq: 0,
      };
      (backend.tables[sessionId] ??= []).push(terminal);
      return { ok: true, terminal };
    }
    if (method === 'DELETE') {
      const id = url.pathname.split('/').pop();
      backend.tables[sessionId] = (backend.tables[sessionId] ?? []).filter((t) => t.id !== id);
      return { ok: true };
    }
    return {
      ok: true,
      scrollback: {
        terminalId: 'x',
        fromSeq: 1,
        throughSeq: 0,
        data: '',
        truncated: false,
      },
    };
  }),
}));

import TerminalPanel from './TerminalPanel.svelte';
import FakeTerminalView from './__fixtures__/FakeTerminalView.svelte';
import { formatShortcut, setPlatformForTesting } from '$lib/utils/platform';

let n = 0;
let sessionId = '';
beforeEach(() => {
  sessionId = `term-${++n}`;
  backend.calls = [];
  setPlatformForTesting('linux');
});
afterEach(() => setPlatformForTesting(null));

describe('TerminalPanel', () => {
  it('opens a first terminal for a chat that has none', async () => {
    render(TerminalPanel, { props: { sessionId, View: FakeTerminalView } });
    expect(await screen.findByRole('tab', { name: /zsh/ })).toBeTruthy();
    const post = backend.calls.find((c) => c.method === 'POST');
    expect(post).toMatchObject({ sessionId, path: '/api/terminals' });
    expect(screen.getAllByTestId('fake-terminal-view')).toHaveLength(1);
  });

  it('adds, switches, renames and closes tabs', async () => {
    render(TerminalPanel, {
      props: { sessionId, View: FakeTerminalView, hasProjectFolder: true },
    });
    await screen.findByRole('tab', { name: /zsh/ });
    await fireEvent.click(screen.getByRole('button', { name: 'Project shell' }));
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(2));
    const [first, second] = screen.getAllByRole('tab');
    expect(second.getAttribute('aria-selected')).toBe('true');
    expect(second.textContent).toContain('project');

    await fireEvent.click(first);
    expect(first.getAttribute('aria-selected')).toBe('true');
    const views = screen.getAllByTestId('fake-terminal-view');
    expect(views.map((v) => v.getAttribute('data-visible'))).toEqual(['true', 'false']);

    await fireEvent.dblClick(first);
    const input = screen.getByRole('textbox', { name: 'Terminal name' });
    await fireEvent.input(input, { target: { value: 'server' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('tab', { name: /server/ })).toBeTruthy();

    await fireEvent.click(screen.getByRole('button', { name: 'Close server' }));
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(1));
    expect(
      backend.calls.some((c) => c.method === 'DELETE' && c.path.includes(`sessionId=${sessionId}`)),
    ).toBe(true);
  });

  it('explicitly opens native Freebuff in the selected project shell without a managed-provider call', async () => {
    render(TerminalPanel, {
      props: { sessionId, View: FakeTerminalView, hasProjectFolder: true },
    });
    await screen.findByRole('tab', { name: /zsh/ });
    expect(backend.calls.some((call) => call.path.includes('freebuff'))).toBe(false);
    await fireEvent.click(screen.getByRole('button', { name: 'Freebuff terminal' }));
    const newTab = await screen.findByRole('tab', {
      name: /Freebuff terminal/,
    });
    expect(newTab.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText(/Native interactive terminal, not a managed agent/)).toBeTruthy();
    expect(
      backend.calls.find(
        (call) =>
          call.method === 'POST' &&
          (call.body as { preset?: string })?.preset === 'manual-freebuff',
      )?.body,
    ).toMatchObject({ sessionId, scope: 'project', preset: 'manual-freebuff' });
    expect(backend.calls.every((call) => !call.path.includes('/providers/'))).toBe(true);
    expect(backend.calls.filter((call) => call.path.endsWith('/input'))).toHaveLength(0);
  });

  it('labels copy and paste with platform-formatted chords', async () => {
    render(TerminalPanel, { props: { sessionId, View: FakeTerminalView } });
    await screen.findByRole('tab', { name: /zsh/ });
    expect(screen.getByRole('button', { name: 'Copy selection' }).getAttribute('title')).toBe(
      `Copy selection (${formatShortcut('Mod+Shift+C')})`,
    );
    expect(screen.getByRole('button', { name: 'Paste' }).getAttribute('title')).toBe(
      `Paste (${formatShortcut('Mod+Shift+V')})`,
    );
  });
});
