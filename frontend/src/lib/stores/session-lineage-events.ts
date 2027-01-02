// Realtime reducers for fork lineage and pending resume.
//
// All three events are session-bound (SESSION_SCOPED_EVENT_TYPES): the WS layer
// has already dropped any copy without a sessionId before this runs, and this
// module still refuses one, so nothing is ever attributed to the open chat.

import type { Session } from '@koryphaios/shared';
import { pendingResumeStore } from './pending-resume.svelte';

/** `session.forked`, published on the source chat. */
export interface SessionForkedEvent {
  sourceSessionId: string;
  forkMessageId: string | null;
  copiedMessageCount: number;
  session: Session;
}

/** `session.merged`, published on the source chat after the merge entry landed. */
export interface SessionMergedEvent {
  sourceSessionId: string;
  forkSessionId: string;
  mode: 'summary' | 'messages';
  messageId: string;
}

export interface LineageEventDeps {
  upsertSession: (session: Session) => void;
  /** Reload one chat's persisted history (a merge appended a row to it). */
  reloadHistory: (sessionId: string) => void;
}

export function applySessionLineageEvent(
  sessionId: string | undefined,
  type: string,
  payload: unknown,
  deps: LineageEventDeps,
): void {
  if (!sessionId) return;
  switch (type) {
    case 'session.forked': {
      const p = payload as Partial<SessionForkedEvent> | null;
      // The fork's own session.updated normally arrives first; this covers a
      // window that only subscribes to the source.
      if (p?.session?.id && p.session.forkedFromSessionId === sessionId) {
        deps.upsertSession(p.session);
      }
      return;
    }
    case 'session.merged': {
      const p = payload as Partial<SessionMergedEvent> | null;
      if (p?.sourceSessionId && p.sourceSessionId !== sessionId) return;
      deps.reloadHistory(sessionId);
      return;
    }
    case 'session.pending_resume':
      pendingResumeStore.applyEvent(sessionId, payload);
      return;
  }
}
