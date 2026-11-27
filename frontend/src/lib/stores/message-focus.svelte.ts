// A request to scroll one chat to one persisted message, e.g. a fork's link to
// the message it was taken from. The transcript consumes it once that chat's
// feed holds the row with that id; rows are matched by message id, never text.

export interface MessageFocusRequest {
  sessionId: string;
  messageId: string;
  requestedAt: number;
}

let pending = $state.raw<MessageFocusRequest | null>(null);

/** How long an unfulfilled request is kept (the message may be in an older page). */
export const MESSAGE_FOCUS_TTL_MS = 15_000;

export const messageFocusStore = {
  get pending(): MessageFocusRequest | null {
    return pending;
  },
  request(sessionId: string, messageId: string, now = Date.now()): void {
    if (!sessionId || !messageId) return;
    pending = { sessionId, messageId, requestedAt: now };
  },
  /** The request for this chat, if it is still fresh. */
  pendingFor(sessionId: string, now = Date.now()): MessageFocusRequest | null {
    const current = pending;
    if (!current || current.sessionId !== sessionId) return null;
    if (now - current.requestedAt > MESSAGE_FOCUS_TTL_MS) return null;
    return current;
  },
  /** Mark a request handled. Only clears the request it was given. */
  complete(request: MessageFocusRequest): void {
    if (pending === request) pending = null;
  },
  clear(): void {
    pending = null;
  },
};
