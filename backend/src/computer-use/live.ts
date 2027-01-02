import type { ComputerActionResult, ComputerTarget } from '@koryphaios/shared';
import { getInstalledContext } from '../runtime/context-access';
import { onComputerUseStop } from './control';

/**
 * What the chat needs to show while Koryphaios is driving the desktop: which
 * window it is using, what it just did, and where its own cursor is. This is
 * display state for the in-chat preview, never authority — every action still
 * passes the tool, permission and native guards.
 *
 * Native work shares one desktop activity. Each browser tab has its own
 * activity, so two independently controlled tabs can both show a notice.
 * Idle entries expire even if a client never saw a stop event.
 */
const ACTIVE_TTL_MS = 20_000;

export interface ComputerLiveActivity {
  sessionId: string;
  runId?: string;
  target: ComputerTarget;
  action: string;
  /** Window-relative position of the agent's own cursor; the person's pointer is untouched. */
  cursor?: { x: number; y: number };
  interference?: ComputerActionResult['interference'];
  updatedAt: number;
}

export type ComputerLiveSnapshot = {
  active: boolean;
  updatedAt: number;
} & Partial<ComputerLiveActivity>;

const activities = new Map<string, ComputerLiveActivity>();

export interface ComputerLiveUpdate {
  sessionId: string;
  target: ComputerTarget;
  action: string;
  cursor?: { x: number; y: number };
  interference?: ComputerActionResult['interference'];
}

/** Remember the latest action so the chat can show it. Stale cursors are kept only for the same window. */
export function noteComputerActivity(input: ComputerLiveUpdate, now = Date.now()): void {
  const key =
    input.target.scope === 'browser-tab'
      ? JSON.stringify([input.sessionId, input.target.windowId])
      : 'desktop';
  const previous = activities.get(key);
  let runId: string | undefined;
  try {
    runId = getInstalledContext().kory.activeAgentRun(input.sessionId, 'kory-manager');
  } catch {
    // Standalone adapters and test hosts do not always have a chat manager.
  }
  const cursor =
    input.cursor ??
    (previous?.sessionId === input.sessionId &&
    previous.runId === runId &&
    previous.target.appId === input.target.appId &&
    previous.target.windowId === input.target.windowId
      ? previous.cursor
      : undefined);
  activities.set(key, {
    sessionId: input.sessionId,
    ...(runId ? { runId } : {}),
    target: input.target,
    action: input.action,
    ...(cursor ? { cursor } : {}),
    ...(input.interference ? { interference: input.interference } : {}),
    updatedAt: now,
  });
}

export function endComputerActivity(sessionId?: string): void {
  for (const [key, activity] of activities) {
    if (!sessionId || activity.sessionId === sessionId) activities.delete(key);
  }
}

export function computerLiveActivities(now = Date.now()): ComputerLiveActivity[] {
  for (const [key, activity] of activities) {
    if (now - activity.updatedAt > ACTIVE_TTL_MS) activities.delete(key);
  }
  return [...activities.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function computerLiveSnapshot(
  now = Date.now(),
  sessionId?: string,
  target?: { appId: string | null; windowId: string | null },
): ComputerLiveSnapshot {
  const current = computerLiveActivities(now).find(
    (item) =>
      (!sessionId || item.sessionId === sessionId) &&
      (!target?.appId || item.target.appId === target.appId) &&
      (!target?.windowId || item.target.windowId === target.windowId),
  );
  return current ? { active: true, ...current } : { active: false, updatedAt: 0 };
}

/** Stop is global: the preview must not outlive the control it observes. */
onComputerUseStop(endComputerActivity);
