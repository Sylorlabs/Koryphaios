// The app's terminal store, wired to the backend and the socket via the
// realtime bus. Kept separate from terminals.svelte.ts so the store logic can be
// exercised with a fake transport.

import { requestSessionJson } from '$lib/utils/api-json';
import { createTerminalStore } from './terminals.svelte';
import {
  onRealtimeEvent,
  onRealtimeReconnect,
  sendRealtimeCommand,
  subscribeRealtimeSession,
} from './realtime-bus';
import { onSessionUnsubscribed } from './session-subscriptions';

function browserStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export const terminalStore = createTerminalStore({
  request: (sessionId, path, init) => requestSessionJson(sessionId, path, init),
  send: (message) => sendRealtimeCommand(message),
  subscribeSession: (sessionId) => subscribeRealtimeSession(sessionId),
  storage: browserStorage(),
});

onRealtimeEvent('terminal.output', (msg) => terminalStore.handleOutput(msg));
onRealtimeEvent('terminal.exit', (msg) => terminalStore.handleExit(msg));
onRealtimeReconnect(() => terminalStore.handleReconnect());
onSessionUnsubscribed((sessionId) => terminalStore.dropSession(sessionId));
