// Integrated terminal state, keyed by (sessionId, terminalId).
//
// REST owns the terminal list and the scrollback; the socket carries live
// output (`terminal.output`), exits (`terminal.exit`) and the client's
// keystrokes/resizes (`terminal.input` / `terminal.resize`). A view attaches a
// sink through `attach()`, which restores from scrollback and then applies live
// chunks in sequence order (see terminal-stream.ts). Every mutation names its
// chat explicitly; nothing defaults to the open chat.

import {
  TERMINAL_MAX_COLS,
  TERMINAL_MAX_PER_CHAT,
  TERMINAL_MAX_ROWS,
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_ROWS,
  type TerminalExitPayload,
  type TerminalInfo,
  type TerminalOutputPayload,
  type TerminalScope,
  type TerminalScrollback,
  type WSMessage,
} from '@koryphaios/shared';
import { TerminalStream, type TerminalSink, type TerminalStreamOptions } from './terminal-stream';

export interface TerminalStoreDeps {
  /** JSON request against the backend for one chat; resolves the parsed body or throws
   *  an error carrying `status`. */
  request<T>(sessionId: string, path: string, init?: RequestInit): Promise<T>;
  /** Write one client command over the socket; false when it is not open. */
  send(message: Record<string, unknown>): boolean;
  /** Make sure this socket is subscribed to the chat (terminal output is per subscriber). */
  subscribeSession?(sessionId: string): void;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
}

export interface CreateTerminalOptions {
  scope?: TerminalScope;
  cols?: number;
  rows?: number;
  name?: string;
  preset?: 'manual-freebuff';
}

export interface ManualFreebuffReadiness {
  mode: 'manual-terminal';
  command: 'freebuff';
  installedOnBackendPath: boolean;
  managedAutomationSupported: false;
}

/** Keystrokes are UTF-8; the server caps one message at 16 KiB, so 4096 code points always fit. */
const INPUT_CHUNK_CODE_POINTS = 4096;
const NAMES_STORAGE_KEY = 'koryphaios-terminal-names';

export function terminalKey(sessionId: string, terminalId: string): string {
  return `${sessionId}\u0000${terminalId}`;
}

export function splitTerminalInput(data: string, size = INPUT_CHUNK_CODE_POINTS): string[] {
  if (data.length <= size) return data ? [data] : [];
  const points = Array.from(data);
  const chunks: string[] = [];
  for (let i = 0; i < points.length; i += size) chunks.push(points.slice(i, i + size).join(''));
  return chunks;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

function loadNames(storage: TerminalStoreDeps['storage']): Record<string, string> {
  try {
    const raw = storage?.getItem(NAMES_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.fromEntries(
        Object.entries(parsed as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      );
    }
  } catch {
    // Unavailable or corrupt storage: names fall back to the server's.
  }
  return {};
}

export function createTerminalStore(deps: TerminalStoreDeps) {
  let lists = $state<Record<string, TerminalInfo[]>>({});
  let active = $state<Record<string, string>>({});
  let loading = $state<Record<string, boolean>>({});
  let errors = $state<Record<string, string>>({});
  let creating = $state<Record<string, boolean>>({});
  let names = $state<Record<string, string>>(loadNames(deps.storage));
  const streams = new Map<string, TerminalStream>();
  const lastSize = new Map<string, string>();
  const loadGeneration = new Map<string, number>();
  const manualReturnPending = new Set<string>();
  const earlyExits = new Map<string, Partial<TerminalInfo>>();

  function persistNames(): void {
    try {
      deps.storage?.setItem(NAMES_STORAGE_KEY, JSON.stringify(names));
    } catch {
      // A rename still applies for this app run.
    }
  }

  function setList(sessionId: string, next: TerminalInfo[]): void {
    lists = { ...lists, [sessionId]: next };
    const current = active[sessionId];
    if (!current || !next.some((t) => t.id === current)) {
      const fallback = next[next.length - 1]?.id;
      const { [sessionId]: _dropped, ...rest } = active;
      active = fallback ? { ...rest, [sessionId]: fallback } : rest;
    }
  }

  function updateInfo(sessionId: string, terminalId: string, patch: Partial<TerminalInfo>): void {
    const list = lists[sessionId];
    if (!list) return;
    const index = list.findIndex((t) => t.id === terminalId);
    if (index < 0) return;
    const next = [...list];
    next[index] = { ...next[index], ...patch };
    lists = { ...lists, [sessionId]: next };
  }

  function setError(sessionId: string, message: string | null): void {
    if (message) errors = { ...errors, [sessionId]: message };
    else if (errors[sessionId]) {
      const { [sessionId]: _dropped, ...rest } = errors;
      errors = rest;
    }
  }

  async function load(sessionId: string): Promise<TerminalInfo[]> {
    if (!sessionId) return [];
    deps.subscribeSession?.(sessionId);
    const generation = (loadGeneration.get(sessionId) ?? 0) + 1;
    loadGeneration.set(sessionId, generation);
    loading = { ...loading, [sessionId]: true };
    try {
      const body = await deps.request<{ terminals?: TerminalInfo[] }>(
        sessionId,
        `/api/terminals?sessionId=${encodeURIComponent(sessionId)}`,
      );
      if (loadGeneration.get(sessionId) !== generation) return lists[sessionId] ?? [];
      const terminals = Array.isArray(body.terminals) ? body.terminals : [];
      setList(sessionId, terminals);
      setError(sessionId, null);
      return terminals;
    } catch (error) {
      if (loadGeneration.get(sessionId) === generation) {
        setError(sessionId, error instanceof Error ? error.message : 'Could not load terminals');
      }
      return lists[sessionId] ?? [];
    } finally {
      if (loadGeneration.get(sessionId) === generation)
        loading = { ...loading, [sessionId]: false };
    }
  }

  async function create(
    sessionId: string,
    options: CreateTerminalOptions = {},
  ): Promise<TerminalInfo | null> {
    if (!sessionId) return null;
    if ((lists[sessionId]?.length ?? 0) >= TERMINAL_MAX_PER_CHAT) {
      setError(sessionId, `A chat can have at most ${TERMINAL_MAX_PER_CHAT} terminals.`);
      return null;
    }
    if (creating[sessionId]) return null;
    deps.subscribeSession?.(sessionId);
    creating = { ...creating, [sessionId]: true };
    try {
      const body = await deps.request<{ terminal: TerminalInfo }>(sessionId, '/api/terminals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          scope: options.scope ?? 'chat',
          ...(options.cols
            ? {
                cols: clamp(options.cols, TERMINAL_MIN_COLS, TERMINAL_MAX_COLS),
              }
            : {}),
          ...(options.rows
            ? {
                rows: clamp(options.rows, TERMINAL_MIN_ROWS, TERMINAL_MAX_ROWS),
              }
            : {}),
          ...(options.name ? { name: options.name.slice(0, 60) } : {}),
          ...(options.preset ? { preset: options.preset } : {}),
        }),
      });
      const key = terminalKey(sessionId, body.terminal.id);
      const terminal = { ...body.terminal, ...earlyExits.get(key) };
      earlyExits.delete(key);
      const previous = active[sessionId];
      if (previous) manualReturnPending.delete(terminalKey(sessionId, previous));
      // An outstanding pre-create list must not overwrite this new terminal.
      loadGeneration.set(sessionId, (loadGeneration.get(sessionId) ?? 0) + 1);
      loading = { ...loading, [sessionId]: false };
      const list = (lists[sessionId] ?? []).filter((t) => t.id !== terminal.id);
      setList(sessionId, [...list, terminal]);
      active = { ...active, [sessionId]: terminal.id };
      if (options.preset === 'manual-freebuff') {
        manualReturnPending.add(key);
      }
      setError(sessionId, null);
      return terminal;
    } catch (error) {
      setError(sessionId, error instanceof Error ? error.message : 'Could not open a terminal');
      return null;
    } finally {
      creating = { ...creating, [sessionId]: false };
      for (const key of earlyExits.keys()) {
        if (key.startsWith(terminalKey(sessionId, ''))) earlyExits.delete(key);
      }
    }
  }

  async function manualFreebuffReadiness(
    sessionId: string,
  ): Promise<ManualFreebuffReadiness | null> {
    try {
      const result = await deps.request<ManualFreebuffReadiness>(
        sessionId,
        `/api/terminals/freebuff-readiness?sessionId=${encodeURIComponent(sessionId)}`,
      );
      return result.mode === 'manual-terminal' && result.command === 'freebuff' ? result : null;
    } catch {
      return null; // PATH status is a hint, not permission or managed readiness.
    }
  }

  /** Return to an ordinary project shell once, only for the still-selected
   * manual CLI's natural exit. A hidden panel does not launch anything. */
  function takeManualExitReturn(sessionId: string, terminalId: string): boolean {
    return (
      active[sessionId] === terminalId &&
      !!lists[sessionId]?.some(
        (terminal) =>
          terminal.id === terminalId &&
          terminal.preset === 'manual-freebuff' &&
          terminal.status === 'exited',
      ) &&
      manualReturnPending.delete(terminalKey(sessionId, terminalId))
    );
  }

  function forget(sessionId: string, terminalId: string): void {
    const key = terminalKey(sessionId, terminalId);
    manualReturnPending.delete(key);
    earlyExits.delete(key);
    streams.get(key)?.detach();
    streams.delete(key);
    lastSize.delete(key);
    if (names[key]) {
      const { [key]: _dropped, ...rest } = names;
      names = rest;
      persistNames();
    }
  }

  async function close(sessionId: string, terminalId: string): Promise<boolean> {
    manualReturnPending.delete(terminalKey(sessionId, terminalId));
    try {
      await deps.request(
        sessionId,
        `/api/terminals/${encodeURIComponent(terminalId)}?sessionId=${encodeURIComponent(sessionId)}`,
        { method: 'DELETE' },
      );
    } catch (error) {
      const status = (error as { status?: number }).status;
      // Already gone on the server: drop the tab anyway.
      if (status !== 404) {
        setError(
          sessionId,
          error instanceof Error ? error.message : 'Could not close the terminal',
        );
        return false;
      }
    }
    forget(sessionId, terminalId);
    setList(
      sessionId,
      (lists[sessionId] ?? []).filter((t) => t.id !== terminalId),
    );
    return true;
  }

  function rename(sessionId: string, terminalId: string, name: string): void {
    const key = terminalKey(sessionId, terminalId);
    const trimmed = name.trim().slice(0, 60);
    if (!trimmed) {
      const { [key]: _dropped, ...rest } = names;
      names = rest;
    } else {
      names = { ...names, [key]: trimmed };
    }
    persistNames();
  }

  function displayName(terminal: Pick<TerminalInfo, 'id' | 'sessionId' | 'name'>): string {
    return names[terminalKey(terminal.sessionId, terminal.id)] ?? terminal.name;
  }

  function fetchScrollback(sessionId: string, terminalId: string): Promise<TerminalScrollback> {
    return deps
      .request<{ scrollback: TerminalScrollback }>(
        sessionId,
        `/api/terminals/${encodeURIComponent(terminalId)}/scrollback?sessionId=${encodeURIComponent(sessionId)}`,
      )
      .then((body) => body.scrollback);
  }

  /** Bind a screen to a terminal. Restores from scrollback; returns the detach function. */
  function attach(
    sessionId: string,
    terminalId: string,
    sink: TerminalSink,
    options: TerminalStreamOptions = {},
  ): { ready: Promise<void>; detach: () => void; resync: () => Promise<void> } {
    const key = terminalKey(sessionId, terminalId);
    streams.get(key)?.detach();
    deps.subscribeSession?.(sessionId);
    const stream = new TerminalStream(() => fetchScrollback(sessionId, terminalId), options);
    streams.set(key, stream);
    const ready = stream.attach(sink);
    return {
      ready,
      resync: () => stream.resync(),
      detach: () => {
        stream.detach();
        if (streams.get(key) === stream) streams.delete(key);
      },
    };
  }

  function write(sessionId: string, terminalId: string, data: string): boolean {
    if (!sessionId || !terminalId || !data) return false;
    let ok = true;
    for (const chunk of splitTerminalInput(data)) {
      const sent = deps.send({
        type: 'terminal.input',
        sessionId,
        terminalId,
        data: chunk,
      });
      if (!sent) {
        deps.subscribeSession?.(sessionId);
        void deps
          .request(sessionId, `/api/terminals/${encodeURIComponent(terminalId)}/input`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId, data: chunk }),
          })
          .catch(() => {
            // Best-effort REST fallback when socket is temporarily closed.
          });
      }
      ok = sent && ok;
    }
    return ok;
  }

  function resize(sessionId: string, terminalId: string, cols: number, rows: number): boolean {
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) return false;
    const c = clamp(cols, TERMINAL_MIN_COLS, TERMINAL_MAX_COLS);
    const r = clamp(rows, TERMINAL_MIN_ROWS, TERMINAL_MAX_ROWS);
    const key = terminalKey(sessionId, terminalId);
    const size = `${c}x${r}`;
    if (lastSize.get(key) === size) return true;
    const sent = deps.send({
      type: 'terminal.resize',
      sessionId,
      terminalId,
      cols: c,
      rows: r,
    });
    if (sent) {
      lastSize.set(key, size);
      updateInfo(sessionId, terminalId, { cols: c, rows: r });
    } else {
      deps.subscribeSession?.(sessionId);
      void deps
        .request(sessionId, `/api/terminals/${encodeURIComponent(terminalId)}/resize`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId, cols: c, rows: r }),
        })
        .then(() => {
          lastSize.set(key, size);
          updateInfo(sessionId, terminalId, { cols: c, rows: r });
        })
        .catch(() => {
          // Best-effort REST fallback when socket is temporarily closed.
        });
    }
    return sent;
  }

  function handleOutput(msg: WSMessage): void {
    const sessionId = msg.sessionId;
    const payload = msg.payload as Partial<TerminalOutputPayload> | undefined;
    if (!sessionId || !payload || typeof payload.terminalId !== 'string') return;
    if (typeof payload.seq !== 'number' || typeof payload.data !== 'string') return;
    streams.get(terminalKey(sessionId, payload.terminalId))?.onOutput(payload.seq, payload.data);
  }

  function handleExit(msg: WSMessage): void {
    const sessionId = msg.sessionId;
    const payload = msg.payload as Partial<TerminalExitPayload> | undefined;
    if (!sessionId || !payload || typeof payload.terminalId !== 'string') return;
    const patch: Partial<TerminalInfo> = {
      status: 'exited',
      exitCode: payload.exitCode ?? null,
      signal: payload.signal ?? null,
      exitedAt: msg.timestamp ?? Date.now(),
    };
    if (lists[sessionId]?.some((terminal) => terminal.id === payload.terminalId)) {
      updateInfo(sessionId, payload.terminalId, patch);
    } else if (creating[sessionId] && earlyExits.size < TERMINAL_MAX_PER_CHAT * 16) {
      earlyExits.set(terminalKey(sessionId, payload.terminalId), patch);
    }
  }

  /** The socket reopened: live output may have been lost, so every view refetches. */
  function handleReconnect(): void {
    for (const key of streams.keys()) {
      const [sessionId] = key.split('\u0000');
      lastSize.delete(key);
      deps.subscribeSession?.(sessionId);
    }
    for (const stream of streams.values()) void stream.resync();
    for (const sessionId of Object.keys(lists)) void load(sessionId);
  }

  /** The chat was deleted or unsubscribed for good. */
  function dropSession(sessionId: string): void {
    for (const terminal of lists[sessionId] ?? []) forget(sessionId, terminal.id);
    for (const key of [...streams.keys()]) {
      if (key.startsWith(`${sessionId}\u0000`)) {
        streams.get(key)?.detach();
        streams.delete(key);
      }
    }
    const { [sessionId]: _l, ...restLists } = lists;
    lists = restLists;
    const { [sessionId]: _a, ...restActive } = active;
    active = restActive;
    setError(sessionId, null);
  }

  return {
    terminals(sessionId: string): TerminalInfo[] {
      return lists[sessionId] ?? [];
    },
    activeTerminalId(sessionId: string): string | null {
      return active[sessionId] ?? null;
    },
    setActive(sessionId: string, terminalId: string): void {
      if (lists[sessionId]?.some((t) => t.id === terminalId)) {
        const previous = active[sessionId];
        if (previous && previous !== terminalId)
          manualReturnPending.delete(terminalKey(sessionId, previous));
        active = { ...active, [sessionId]: terminalId };
      }
    },
    isLoading(sessionId: string): boolean {
      return loading[sessionId] === true;
    },
    isCreating(sessionId: string): boolean {
      return creating[sessionId] === true;
    },
    canCreate(sessionId: string): boolean {
      return (lists[sessionId]?.length ?? 0) < TERMINAL_MAX_PER_CHAT && !creating[sessionId];
    },
    error(sessionId: string): string | null {
      return errors[sessionId] ?? null;
    },
    clearError(sessionId: string): void {
      setError(sessionId, null);
    },
    load,
    create,
    manualFreebuffReadiness,
    takeManualExitReturn,
    close,
    rename,
    displayName,
    attach,
    write,
    resize,
    handleOutput,
    handleExit,
    handleReconnect,
    dropSession,
    /** Test seam: the live stream for a terminal, if a view is attached. */
    streamFor(sessionId: string, terminalId: string): TerminalStream | undefined {
      return streams.get(terminalKey(sessionId, terminalId));
    },
  };
}

export type TerminalStore = ReturnType<typeof createTerminalStore>;
