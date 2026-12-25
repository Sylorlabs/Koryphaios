// Turn deadlines that do not count the time a chat spends waiting on its user.
//
// A provider's turn timeout exists to end a hung agent. An agent parked on a
// question is not hung, so every clock for that chat stops while the question is
// open and resumes with the time it had left.

import { laneWrap } from './lanes';

interface Clock {
  pause(): void;
  resume(): void;
}

interface ChatWait {
  waiting: number;
  clocks: Set<Clock>;
}

// Entries exist only while a chat has an open wait or a live clock.
const chats = new Map<string, ChatWait>();

function chatWait(sessionId: string): ChatWait {
  let chat = chats.get(sessionId);
  if (!chat) {
    chat = { waiting: 0, clocks: new Set() };
    chats.set(sessionId, chat);
  }
  return chat;
}

function release(sessionId: string, chat: ChatWait): void {
  if (chat.waiting === 0 && chat.clocks.size === 0) chats.delete(sessionId);
}

/** Mark a chat as waiting on its user. Call the returned function once answered. */
export function beginUserWait(sessionId: string): () => void {
  const chat = chatWait(sessionId);
  if (chat.waiting++ === 0) for (const clock of chat.clocks) clock.pause();
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    if (--chat.waiting === 0) for (const clock of chat.clocks) clock.resume();
    release(sessionId, chat);
  };
}

export interface TurnTimeout {
  /** Start the full duration again (idle timeouts). */
  reset(): void;
  clear(): void;
}

/** A `setTimeout` that does not run while `sessionId` waits on its user. */
export function turnTimeout(
  sessionId: string | undefined,
  ms: number,
  onExpire: () => void,
): TurnTimeout {
  const expire = laneWrap('provider.turn-timeout', onExpire);
  const chat = sessionId ? chatWait(sessionId) : undefined;
  let remaining = ms;
  let startedAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;

  const clock: Clock & TurnTimeout = {
    pause() {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      remaining = Math.max(0, remaining - (Date.now() - startedAt));
    },
    resume() {
      if (done || timer !== undefined) return;
      startedAt = Date.now();
      timer = setTimeout(() => {
        clock.clear();
        expire();
      }, remaining);
      timer.unref?.();
    },
    reset() {
      clock.pause();
      done = false;
      remaining = ms;
      if (chat) chat.clocks.add(clock);
      if (!chat?.waiting) clock.resume();
    },
    clear() {
      clock.pause();
      done = true;
      if (chat && sessionId) {
        chat.clocks.delete(clock);
        release(sessionId, chat);
      }
    },
  };
  clock.reset();
  return clock;
}

export interface IdleTurnTimeoutOptions {
  /** Optional absolute bound on the whole turn. Omitted means none. */
  ceilingMs?: number;
  /** When this returns true at expiry the turn is kept alive (e.g. a tool call is still open). */
  deferWhile?: () => boolean;
  /** Like deferWhile, but only for the absolute ceiling: keep the ceiling alive while true. */
  ceilingDeferWhile?: () => boolean;
  /** A policy cap (sandbox max runtime) that activity must not extend. */
  fixed?: boolean;
}

/** Stands in for "no limit" where a deadline value is required. */
export const NO_TURN_LIMIT_MS = 24 * 60 * 60_000;

/**
 * A turn deadline that measures silence, not elapsed time. `reset()` on every
 * piece of provider output restarts the idle clock, so a healthy turn (and the
 * sub-agents it spawned) is no longer cut off at a fixed five minutes, while a
 * hung child still ends after `idleMs` of nothing. A turn that keeps emitting is
 * never cut off unless a ceiling is passed. `reset()` after `clear()` is a no-op, so a late event
 * cannot revive a finished turn's timer.
 */
export function idleTurnTimeout(
  sessionId: string | undefined,
  idleMs: number,
  onExpire: () => void,
  options: IdleTurnTimeoutOptions = {},
): TurnTimeout {
  if (options.fixed) {
    const fixed = turnTimeout(sessionId, idleMs, onExpire);
    return { reset() {}, clear: () => fixed.clear() };
  }
  let finished = false;
  let idle: TurnTimeout | undefined;
  let ceiling: TurnTimeout | undefined;
  const end = () => {
    if (finished) return;
    finished = true;
    ceiling?.clear();
    idle?.clear();
    onExpire();
  };
  if (options.ceilingMs) {
    ceiling = turnTimeout(sessionId, options.ceilingMs, () => {
      if (options.ceilingDeferWhile?.()) {
        ceiling?.reset();
        return;
      }
      end();
    });
  }
  idle = turnTimeout(sessionId, idleMs, () => {
    if (options.deferWhile?.()) {
      idle?.reset();
      return;
    }
    end();
  });
  return {
    reset() {
      if (!finished) idle?.reset();
    },
    clear() {
      finished = true;
      ceiling?.clear();
      idle?.clear();
    },
  };
}
