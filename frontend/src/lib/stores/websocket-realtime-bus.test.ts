import { describe, expect, it, vi } from 'vitest';
import type { WSMessage } from '@koryphaios/shared';

const state = vi.hoisted(() => ({
  activeSessionId: '',
  selectionGeneration: 0,
  demo: false,
  origin: '',
  request: null as null | ((path: string, init?: RequestInit) => Promise<any>),
  demoResult: undefined as Promise<void> | undefined,
}));
vi.mock('./sessions.svelte', () => ({
  sessionStore: {
    get activeSessionId() {
      return state.activeSessionId;
    },
    set activeSessionId(id: string) {
      if (id !== state.activeSessionId) state.selectionGeneration += 1;
      state.activeSessionId = id;
    },
    get selectionGeneration() {
      return state.selectionGeneration;
    },
    attachDeviceSession: vi.fn(),
    getMessageDisplayBoundary: () => undefined,
    fetchSessions: vi.fn(),
  },
}));
vi.mock('./auth.svelte', () => ({ authStore: { ensureSession: async () => true, token: 'test' } }));
vi.mock('$lib/utils/api-url', () => ({
  apiUrl: (path: string) => state.origin + path,
  getWsUrl: () => 'ws://localhost/ws',
}));
vi.mock('$lib/api.svelte', () => ({
  apiFetch: vi.fn(async (path: string, init?: RequestInit) =>
    state.request
      ? state.request(path, init)
      : { ok: true, json: async () => ({ ok: true, data: [] }) },
  ),
  parseJsonResponse: async (response: any) => response.json(),
}));
vi.mock('./providers.svelte', () => ({ providersStore: {}, loadProvidersFromApi: vi.fn() }));
vi.mock('./notes.svelte', () => ({ notesStore: {} }));
vi.mock('./goals.svelte', () => ({ goalStore: {} }));
vi.mock('./checklists.svelte', () => ({ checklistStore: {} }));
vi.mock('./toast.svelte', () => ({ toastStore: { error: vi.fn(), success: vi.fn() } }));
vi.mock('./run-state.svelte', () => ({
  runStateStore: {
    states: new Map(),
    applyEvent: vi.fn(() => true),
    startRun: vi.fn(),
    markUserStopped: vi.fn(),
    clearUserStopped: vi.fn(),
    getAgentStatusForSession: () => 'idle',
    markAgentStopped: vi.fn(),
    isRunning: () => false,
    isWaiting: () => false,
    isBusy: () => false,
  },
}));
vi.mock('$lib/demo-flags', () => ({
  get isDemoMode() {
    return state.demo;
  },
}));
vi.mock('$lib/demo-api', () => ({ resolveDemoReview: vi.fn(() => state.demoResult) }));
vi.mock('$lib/utils/chat-markdown', () => ({ renderChatMarkdown: (text: string) => text }));

import { defaultDesktopUiSettings } from '@koryphaios/shared';
import { experimentalStore } from './experimental.svelte';
import { theme } from './theme.svelte';
import { shortcutStore } from './shortcuts.svelte';
import { wsStore } from './websocket.svelte';
import { runStateStore } from './run-state.svelte';
import { onRealtimeEvent } from './realtime-bus';

describe('websocket store realtime bus forwarding', () => {
  it('hands terminal and review-loop events to the bus without run-phase handling', () => {
    const seen: WSMessage[] = [];
    const types = [
      'terminal.output',
      'terminal.exit',
      'session.review_comments',
      'session.provider_setup',
      'session.computer_use_open',
      'session.pull_request_status',
    ] as const;
    const offs = types.map((type) => onRealtimeEvent(type, (msg) => seen.push(msg)));
    for (const type of types) {
      wsStore.ingestLinkedMessage({
        type,
        sessionId: 's1',
        payload: { terminalId: 't1' },
        timestamp: 1,
      } as WSMessage);
    }
    expect(seen.map((m) => m.type)).toEqual([...types]);
    expect(runStateStore.applyEvent).not.toHaveBeenCalled();
    for (const off of offs) off();
  });

  it('drops a terminal event that has no sessionId before any store sees it', () => {
    const listener = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const off = onRealtimeEvent('terminal.output', listener);
    wsStore.ingestLinkedMessage({
      type: 'terminal.output',
      payload: { terminalId: 't1', seq: 1, data: '' },
      timestamp: 1,
    } as WSMessage);
    expect(listener).not.toHaveBeenCalled();
    off();
    warn.mockRestore();
  });
});

describe('desktop preference updates', () => {
  it('forwards provider-memory changes to listeners', () => {
    const listener = vi.fn();
    const off = onRealtimeEvent('desktop.settings.updated', listener);
    const message: WSMessage = {
      type: 'desktop.settings.updated',
      payload: { scope: 'providerMemory' },
      timestamp: 1,
    };
    try {
      wsStore.ingestLinkedMessage(message);
      expect(listener).toHaveBeenCalledExactlyOnceWith(message);
    } finally {
      off();
    }
  });

  it('reads updated limits from the authenticated API without trusting event values', async () => {
    const request = vi.fn(async () => Response.json({ ok: true, config: {globalDailyCents: 1234} }));
    state.request = request;
    try {
      wsStore.ingestLinkedMessage({
        type: 'system.info',
        payload: { message: 'Spend limits updated', config: { globalDailyCents: 999 } },
        timestamp: 1,
      } as WSMessage);
      await vi.waitFor(() => expect(experimentalStore.spendCapConfig.globalDailyCents).toBe(1234));
      expect(request).toHaveBeenCalledExactlyOnceWith('/api/spend-caps/config', undefined);
    } finally {
      state.request = null;
    }
  });

  it('refreshes the theme and applies persisted shortcut updates without reloading', () => {
    const refresh = vi.spyOn(theme, 'refresh').mockResolvedValue(undefined);
    const before = shortcutStore.list;
    try {
      wsStore.ingestLinkedMessage({
        type: 'desktop.settings.updated',
        payload: { scope: 'appearance' },
        timestamp: 1,
      } as WSMessage);
      expect(refresh).toHaveBeenCalledOnce();
      const settings = defaultDesktopUiSettings();
      settings.shortcuts.find((s) => s.id === 'toggle_terminal')!.keys = ['Mod', 'Shift', 'J'];
      wsStore.ingestLinkedMessage({
        type: 'desktop.ui.updated',
        payload: { settings },
        timestamp: 2,
      } as WSMessage);
      expect(shortcutStore.keys('toggle_terminal')).toEqual(['Mod', 'Shift', 'J']);
    } finally {
      refresh.mockRestore();
      shortcutStore.applyRemote(before);
    }
  });
});
