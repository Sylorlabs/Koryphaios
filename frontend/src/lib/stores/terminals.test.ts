import { describe, expect, it, vi } from 'vitest';
import { TERMINAL_MAX_PER_CHAT, type TerminalInfo, type WSMessage } from '@koryphaios/shared';
import { createTerminalStore, splitTerminalInput } from './terminals.svelte';

function info(sessionId: string, id: string, extra: Partial<TerminalInfo> = {}): TerminalInfo {
  return {
    id,
    sessionId,
    scope: 'chat',
    name: `Terminal ${id}`,
    cwd: '/work',
    shell: '/bin/zsh',
    cols: 80,
    rows: 24,
    status: 'running',
    exitCode: null,
    signal: null,
    createdAt: 1,
    exitedAt: null,
    lastSeq: 0,
    ...extra,
  };
}

/** A fake backend: terminal tables per chat plus scrollback per terminal. */
function setup() {
  const tables: Record<string, TerminalInfo[]> = {};
  const scrollbacks: Record<string, { throughSeq: number; data: string }> = {};
  let nextId = 1;
  const request = vi.fn(async (sessionId: string, path: string, init?: RequestInit) => {
    const url = new URL(path, 'http://x');
    const method = init?.method ?? 'GET';
    expect(
      url.searchParams.get('sessionId') ?? JSON.parse(String(init?.body ?? '{}')).sessionId,
    ).toBe(sessionId);
    if (url.pathname === '/api/terminals/freebuff-readiness' && method === 'GET')
      return {
        mode: 'manual-terminal',
        command: 'freebuff',
        installedOnBackendPath: true,
        managedAutomationSupported: false,
      };
    if (url.pathname === '/api/terminals' && method === 'GET')
      return { ok: true, terminals: tables[sessionId] ?? [] };
    if (url.pathname === '/api/terminals' && method === 'POST') {
      const body = JSON.parse(String(init?.body));
      const terminal = info(sessionId, `t${nextId++}`, {
        scope: body.scope,
        preset: body.preset,
      });
      (tables[sessionId] ??= []).push(terminal);
      return { ok: true, terminal };
    }
    const scroll = url.pathname.match(/^\/api\/terminals\/([^/]+)\/scrollback$/);
    if (scroll) {
      const sb = scrollbacks[`${sessionId}/${scroll[1]}`] ?? {
        throughSeq: 0,
        data: '',
      };
      return {
        ok: true,
        scrollback: {
          terminalId: scroll[1],
          fromSeq: 1,
          truncated: false,
          ...sb,
          data: btoa(sb.data),
        },
      };
    }
    const del = url.pathname.match(/^\/api\/terminals\/([^/]+)$/);
    if (del && method === 'DELETE') {
      const list = tables[sessionId] ?? [];
      if (!list.some((t) => t.id === del[1]))
        throw Object.assign(new Error('Terminal not found'), { status: 404 });
      tables[sessionId] = list.filter((t) => t.id !== del[1]);
      return { ok: true };
    }
    throw new Error(`unexpected ${method} ${path}`);
  });
  const sent: Record<string, unknown>[] = [];
  let socketOpen = true;
  const subscribeSession = vi.fn();
  const store = createTerminalStore({
    request: request as never,
    send: (message) => {
      if (!socketOpen) return false;
      sent.push(message);
      return true;
    },
    subscribeSession,
    storage: null,
  });
  return {
    store,
    request,
    sent,
    tables,
    scrollbacks,
    subscribeSession,
    setSocketOpen: (open: boolean) => (socketOpen = open),
  };
}

function output(sessionId: string, terminalId: string, seq: number, data: string): WSMessage {
  return {
    type: 'terminal.output',
    sessionId,
    payload: { terminalId, seq, data: btoa(data) },
    timestamp: 1,
  } as WSMessage;
}

function screen() {
  let out = '';
  return {
    sink: {
      reset: () => (out = ''),
      write: (b: Uint8Array) => (out += new TextDecoder().decode(b)),
    },
    get text() {
      return out;
    },
  };
}

describe('terminal store', () => {
  it('lists, creates and activates terminals per chat and subscribes the socket', async () => {
    const { store, subscribeSession, tables } = setup();
    tables.s1 = [info('s1', 'a')];
    await store.load('s1');
    expect(store.terminals('s1').map((t) => t.id)).toEqual(['a']);
    expect(store.activeTerminalId('s1')).toBe('a');
    expect(subscribeSession).toHaveBeenCalledWith('s1');

    const created = await store.create('s1', { scope: 'project' });
    expect(created?.scope).toBe('project');
    expect(store.activeTerminalId('s1')).toBe(created?.id);
    expect(store.terminals('s2')).toEqual([]);
  });

  it(`refuses a ninth terminal client-side (limit ${TERMINAL_MAX_PER_CHAT})`, async () => {
    const { store, request } = setup();
    for (let i = 0; i < TERMINAL_MAX_PER_CHAT; i++) await store.create('s1');
    const posts = request.mock.calls.filter(([, , init]) => init?.method === 'POST').length;
    expect(store.canCreate('s1')).toBe(false);
    expect(await store.create('s1')).toBeNull();
    expect(request.mock.calls.filter(([, , init]) => init?.method === 'POST').length).toBe(posts);
    expect(store.error('s1')).toMatch(/at most/);
  });

  it('returns to a shell once for the selected manual CLI exit, without sending input', async () => {
    const { store, request, sent } = setup();
    const created = await store.create('s1', {
      scope: 'project',
      preset: 'manual-freebuff',
    });
    expect(
      JSON.parse(
        String(
          request.mock.calls.find(
            ([, path, init]) => path === '/api/terminals' && init?.method === 'POST',
          )?.[2]?.body,
        ),
      ),
    ).toEqual({
      sessionId: 's1',
      scope: 'project',
      preset: 'manual-freebuff',
    });
    const id = created!.id;
    expect(store.takeManualExitReturn('s1', id)).toBe(false);
    store.handleExit({
      type: 'terminal.exit',
      sessionId: 's1',
      payload: { terminalId: id, exitCode: 0, signal: null },
      timestamp: 1,
    } as WSMessage);
    expect(store.takeManualExitReturn('s2', id)).toBe(false);
    expect(store.takeManualExitReturn('s1', id)).toBe(true);
    expect(store.takeManualExitReturn('s1', id)).toBe(false);
    expect(sent).toEqual([]);
  });

  it('does not steal another selected terminal after a manual CLI exit', async () => {
    const { store } = setup();
    const ordinary = await store.create('s1');
    const manual = await store.create('s1', {
      scope: 'project',
      preset: 'manual-freebuff',
    });
    store.setActive('s1', ordinary!.id);
    store.handleExit({
      type: 'terminal.exit',
      sessionId: 's1',
      payload: { terminalId: manual!.id, exitCode: 0, signal: null },
      timestamp: 1,
    } as WSMessage);
    store.setActive('s1', manual!.id);
    expect(store.takeManualExitReturn('s1', manual!.id)).toBe(false);
  });

  it('retains a fast manual exit that arrives before the create response', async () => {
    const { store, request, sent } = setup();
    const original = request.getMockImplementation()!;
    request.mockImplementationOnce(async (sessionId, path, init) => {
      const response = await original(sessionId, path, init);
      store.handleExit({
        type: 'terminal.exit',
        sessionId,
        payload: { terminalId: 't1', exitCode: 2, signal: null },
        timestamp: 7,
      } as WSMessage);
      return response;
    });
    const result = await store.create('s1', { scope: 'project', preset: 'manual-freebuff' });
    expect(result).toMatchObject({ status: 'exited', exitCode: 2 });
    expect(store.takeManualExitReturn('s1', 't1')).toBe(true);
    expect(store.takeManualExitReturn('s1', 't1')).toBe(false);
    expect(sent).toEqual([]);
  });

  it('sends input and resize commands naming the chat and terminal', async () => {
    const { store, sent } = setup();
    await store.create('s1');
    store.write('s1', 't1', 'ls\r');
    store.resize('s1', 't1', 120.4, 40);
    store.resize('s1', 't1', 120, 40); // unchanged size is not resent
    store.resize('s1', 't1', 9999, 0); // clamped to the contract
    expect(sent).toEqual([
      {
        type: 'terminal.input',
        sessionId: 's1',
        terminalId: 't1',
        data: 'ls\r',
      },
      {
        type: 'terminal.resize',
        sessionId: 's1',
        terminalId: 't1',
        cols: 120,
        rows: 40,
      },
      {
        type: 'terminal.resize',
        sessionId: 's1',
        terminalId: 't1',
        cols: 500,
        rows: 1,
      },
    ]);
  });

  it('splits a large paste into chunks that fit the server input cap', () => {
    const chunks = splitTerminalInput('😀'.repeat(5000));
    expect(chunks).toHaveLength(2);
    for (const chunk of chunks)
      expect(new TextEncoder().encode(chunk).length).toBeLessThanOrEqual(16 * 1024);
    expect(chunks.join('')).toBe('😀'.repeat(5000));
  });

  it('routes live output by (sessionId, terminalId) and never across chats', async () => {
    const { store, scrollbacks } = setup();
    await store.create('s1'); // t1
    await store.create('s2'); // t2
    scrollbacks['s1/t1'] = { throughSeq: 1, data: 'one:' };
    const a = screen();
    await store.attach('s1', 't1', a.sink).ready;
    expect(a.text).toBe('one:');

    store.handleOutput(output('s1', 't1', 2, 'live'));
    store.handleOutput(output('s2', 't1', 3, 'wrong chat'));
    store.handleOutput({
      type: 'terminal.output',
      payload: { terminalId: 't1', seq: 3, data: btoa('x') },
    } as WSMessage);
    expect(a.text).toBe('one:live');
  });

  it('refetches scrollback after a socket reconnect and resumes past throughSeq', async () => {
    const { store, scrollbacks, request } = setup();
    await store.create('s1');
    scrollbacks['s1/t1'] = { throughSeq: 2, data: 'ab' };
    const view = screen();
    await store.attach('s1', 't1', view.sink).ready;

    // While disconnected the shell kept writing.
    scrollbacks['s1/t1'] = { throughSeq: 5, data: 'abcde' };
    store.handleReconnect();
    await vi.waitFor(() => expect(view.text).toBe('abcde'));
    store.handleOutput(output('s1', 't1', 5, 'e')); // duplicate of snapshot content
    store.handleOutput(output('s1', 't1', 6, 'f'));
    expect(view.text).toBe('abcdef');
    expect(request.mock.calls.some(([, path]) => String(path).includes('/scrollback'))).toBe(true);
  });

  it('marks a terminal exited and drops a closed one even when the server already removed it', async () => {
    const { store, tables } = setup();
    await store.create('s1');
    await store.create('s1');
    store.handleExit({
      type: 'terminal.exit',
      sessionId: 's1',
      payload: { terminalId: 't1', exitCode: 0, signal: null },
      timestamp: 5,
    } as WSMessage);
    expect(store.terminals('s1')[0]).toMatchObject({
      status: 'exited',
      exitCode: 0,
    });

    tables.s1 = tables.s1.filter((t) => t.id !== 't2');
    expect(await store.close('s1', 't2')).toBe(true);
    expect(store.terminals('s1').map((t) => t.id)).toEqual(['t1']);
    expect(store.activeTerminalId('s1')).toBe('t1');
  });

  it('renames locally and reports when the socket is closed', async () => {
    const { store, setSocketOpen } = setup();
    const t = (await store.create('s1'))!;
    store.rename('s1', t.id, '  build  ');
    expect(store.displayName(t)).toBe('build');
    store.rename('s1', t.id, '');
    expect(store.displayName(t)).toBe(t.name);
    setSocketOpen(false);
    expect(store.write('s1', t.id, 'x')).toBe(false);
  });

  it('forgets a deleted chat', async () => {
    const { store } = setup();
    await store.create('s1');
    store.dropSession('s1');
    expect(store.terminals('s1')).toEqual([]);
    expect(store.activeTerminalId('s1')).toBeNull();
  });
});
