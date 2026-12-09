// A narrow seam between the WebSocket store and feature stores that only need
// a few event types (integrated terminal, review comments, pull request
// status). websocket.svelte.ts publishes into it and registers the sender; the
// feature stores subscribe here instead of importing the socket store, which
// keeps them free of the socket's import graph and testable with a fake.

import type { WSEventType, WSMessage } from '@koryphaios/shared';

type Listener = (msg: WSMessage) => void;

const listeners = new Map<WSEventType, Set<Listener>>();
const reconnectListeners = new Set<() => void>();
let sender: ((message: Record<string, unknown>) => boolean) | null = null;
let sessionSubscriber: ((sessionId: string) => void) | null = null;

/** Listen for one realtime event type. Returns the unsubscribe function. */
export function onRealtimeEvent(type: WSEventType, listener: Listener): () => void {
  let set = listeners.get(type);
  if (!set) {
    set = new Set();
    listeners.set(type, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
  };
}

/** Called by the socket store for every accepted message. */
export function publishRealtimeEvent(msg: WSMessage): void {
  const set = listeners.get(msg.type);
  if (!set) return;
  for (const listener of [...set]) {
    try {
      listener(msg);
    } catch (error) {
      console.error(`Realtime listener for ${msg.type} failed`, error);
    }
  }
}

/** Run after the socket (re)opens and has re-sent its session subscriptions. */
export function onRealtimeReconnect(listener: () => void): () => void {
  reconnectListeners.add(listener);
  return () => {
    reconnectListeners.delete(listener);
  };
}

export function publishRealtimeReconnect(): void {
  for (const listener of [...reconnectListeners]) {
    try {
      listener();
    } catch (error) {
      console.error('Realtime reconnect listener failed', error);
    }
  }
}

/** The socket store installs the function that writes a client command. */
export function setRealtimeSender(
  next: ((message: Record<string, unknown>) => boolean) | null,
): void {
  sender = next;
}

/** Send a client command over the open socket. False when it is not open. */
export function sendRealtimeCommand(message: Record<string, unknown>): boolean {
  return sender ? sender(message) : false;
}

/** The socket store installs its idempotent per-chat subscribe. */
export function setRealtimeSessionSubscriber(next: ((sessionId: string) => void) | null): void {
  sessionSubscriber = next;
}

/** Ask the socket to deliver this chat's session-scoped events (idempotent). */
export function subscribeRealtimeSession(sessionId: string): void {
  if (sessionId) sessionSubscriber?.(sessionId);
}

/** Test helper: drop every listener, the sender and the subscriber. */
export function resetRealtimeBusForTesting(): void {
  listeners.clear();
  reconnectListeners.clear();
  sender = null;
  sessionSubscriber = null;
}
