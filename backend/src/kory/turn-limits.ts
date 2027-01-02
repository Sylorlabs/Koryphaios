const STEER_ABORT_MARKER = Symbol.for('koryphaios.abort.steered_by_user');

/** Build an AbortError reason marking that a turn was interrupted for a user steer, not a Stop click. */
export function createSteerAbortReason(): DOMException {
  const reason = new DOMException('Steered by user', 'AbortError');
  Object.defineProperty(reason, STEER_ABORT_MARKER, { value: true });
  return reason;
}

/** True when a turn was aborted because the user steered it with a new message. */
export function isSteeredByUserAbort(signal: AbortSignal): boolean {
  return (
    signal.aborted &&
    typeof signal.reason === 'object' &&
    signal.reason !== null &&
    (signal.reason as Record<symbol, unknown>)[STEER_ABORT_MARKER] === true
  );
}

/** True when a turn was ended by Kory's own time limit rather than by a person. */
export function isTurnTimeLimit(signal: AbortSignal): boolean {
  return signal.aborted && (signal.reason as { name?: string } | undefined)?.name === 'TimeoutError';
}

/** Drop the opaque CLI account id from text shown to a person. */
export function withoutAccountIds(text: string): string {
  return text.replace(/\b[a-z0-9]+-account:[A-Za-z0-9_-]+:/gi, '');
}
