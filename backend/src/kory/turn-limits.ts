/** True when a turn was ended by Kory's own time limit rather than by a person. */
export function isTurnTimeLimit(signal: AbortSignal): boolean {
  return signal.aborted && (signal.reason as { name?: string } | undefined)?.name === 'TimeoutError';
}

/** Drop the opaque CLI account id from text shown to a person. */
export function withoutAccountIds(text: string): string {
  return text.replace(/\b[a-z0-9]+-account:[A-Za-z0-9_-]+:/gi, '');
}
