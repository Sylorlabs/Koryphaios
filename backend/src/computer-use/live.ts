import type { ComputerTarget } from '@koryphaios/shared';
import { onComputerUseStop } from './control';

/**
 * What the chat needs to show while Koryphaios is driving the desktop: which
 * window it is using, what it just did, and where its own cursor is. This is
 * display state for the in-chat preview, never authority — every action still
 * passes the tool, permission and native guards.
 *
 * One physical desktop, so one activity. An activity that has not been touched
 * for a while is over: a chat must not keep claiming computer use is in effect
 * after the agent stopped.
 */
const ACTIVE_TTL_MS = 20_000;

export interface ComputerLiveActivity {
  sessionId: string;
  target: ComputerTarget;
  action: string;
  /** Window-relative position of the agent's own cursor; the person's pointer is untouched. */
  cursor?: { x: number; y: number };
  updatedAt: number;
}

export interface ComputerLiveSnapshot {
  active: boolean;
  sessionId?: string;
  target?: ComputerTarget;
  action?: string;
  cursor?: { x: number; y: number };
  updatedAt: number;
}

let activity: ComputerLiveActivity | null = null;

export interface ComputerLiveUpdate {
  sessionId: string;
  target: ComputerTarget;
  action: string;
  cursor?: { x: number; y: number };
}

/** Remember the latest action so the chat can show it. Stale cursors are kept only for the same window. */
export function noteComputerActivity(input: ComputerLiveUpdate, now = Date.now()): void {
  const previous = activity;
  const cursor =
    input.cursor ??
    (previous &&
    previous.target.appId === input.target.appId &&
    previous.target.windowId === input.target.windowId
      ? previous.cursor
      : undefined);
  activity = {
    sessionId: input.sessionId,
    target: input.target,
    action: input.action,
    ...(cursor ? { cursor } : {}),
    updatedAt: now,
  };
}

export function endComputerActivity(): void {
  activity = null;
}

export function computerLiveSnapshot(now = Date.now()): ComputerLiveSnapshot {
  const current = activity;
  if (!current || now - current.updatedAt > ACTIVE_TTL_MS) {
    activity = null;
    return { active: false, updatedAt: 0 };
  }
  return {
    active: true,
    sessionId: current.sessionId,
    target: current.target,
    action: current.action,
    ...(current.cursor ? { cursor: current.cursor } : {}),
    updatedAt: current.updatedAt,
  };
}

/** Stop is global: the preview must not outlive the control it observes. */
onComputerUseStop(endComputerActivity);
