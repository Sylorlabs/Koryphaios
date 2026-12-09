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
