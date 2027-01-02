import { getInstalledContext } from '../runtime/context-access';
import { laneRun } from '../runtime/lanes';
import { stopComputerSession } from './session-stop';
import { computerLiveSnapshot } from './live';

let accent: string | undefined;
let openChat: { sessionId: string; requestedAt: number } | undefined;

export function setComputerAccent(value: unknown): boolean {
  if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) return false;
  accent = value;
  return true;
}

export function computerIndicatorContext() {
  return { accent };
}

// Only accept a click from the panel for the current target. The native
// controller never supplies the session ID, and cannot select an arbitrary chat.
function targetOwner(appId: unknown, windowId: unknown) {
  if (typeof appId !== 'string' || !appId || typeof windowId !== 'string' || !windowId) return;
  return computerLiveSnapshot(Date.now(), undefined, { appId, windowId }).sessionId;
}

export function requestComputerChat(appId: unknown, windowId: unknown, owner?: string): void {
  // The optional owner comes from the authenticated pairing, never page input.
  const sessionId = owner ?? targetOwner(appId, windowId);
  if (!sessionId) return;
  const requestedAt = Date.now();
  openChat = { sessionId, requestedAt };
  // Hidden windows suspend polling. This notification only wakes the reader,
  // which checks the authenticated, short-lived request before raising the app.
  try {
    getInstalledContext().wsManager.broadcast({
      type: 'session.computer_use_open',
      sessionId,
      timestamp: requestedAt,
      payload: {},
    });
  } catch {
    // Polling still works when no WebSocket manager is available.
  }
}

export function requestComputerStop(appId: unknown, windowId: unknown): boolean {
  const sessionId = targetOwner(appId, windowId);
  if (!sessionId) return false;
  laneRun('computer-use-panel-stop', async () => stopComputerSession(sessionId));
  return true;
}

export function readComputerChatRequest() {
  return openChat && Date.now() - openChat.requestedAt < 10_000 ? openChat : undefined;
}
