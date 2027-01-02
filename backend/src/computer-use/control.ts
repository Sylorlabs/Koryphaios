/** Physical desktop operations share a lock. Independent browser tabs have their own locks. */
const tails = new Map<string, Promise<unknown>>();
const pending = new Map<AbortController, string | undefined>();
const stopListeners = new Set<() => void>();
const sessionStopListeners = new Set<(sessionId: string) => void>();

export function onSessionComputerUseStop(listener: (sessionId: string) => void): () => void {
  sessionStopListeners.add(listener);
  return () => sessionStopListeners.delete(listener);
}

export function onComputerUseStop(listener: () => void): () => void {
  stopListeners.add(listener);
  return () => stopListeners.delete(listener);
}

export function stopComputerUse(reason = 'Computer use stopped or permissions revoked'): number {
  const count = pending.size;
  for (const controller of pending.keys()) controller.abort(new Error(reason));
  for (const listener of stopListeners) listener();
  return count;
}

export function stopSessionComputerUse(sessionId: string, reason: string): void {
  for (const [controller, owner] of pending) {
    if (owner === sessionId) controller.abort(new Error(reason));
  }
  for (const listener of sessionStopListeners) listener(sessionId);
}

export function computerUsePendingCount(): number {
  return pending.size;
}

/** Cancellation returns promptly, but retains the lock until the native operation actually exits. */
export async function withComputerUseLock<T>(
  work: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
  timeoutMs = 30_000,
  scope: { lock?: string; sessionId?: string } = {},
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason ?? new Error('Computer use cancelled'));
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  pending.set(controller, scope.sessionId);
  const timer = setTimeout(() => controller.abort(new Error('Computer use timed out')), timeoutMs);
  const aborted = new Promise<never>((_, reject) => {
    if (controller.signal.aborted) reject(controller.signal.reason);
    else
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
        once: true,
      });
  });
  const lock = scope.lock ?? 'desktop';
  const operation = (tails.get(lock) ?? Promise.resolve()).then(async () => {
    controller.signal.throwIfAborted();
    return work(controller.signal);
  });
  const tail = operation.catch(() => undefined);
  tails.set(lock, tail);
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    // Keep aborted-but-still-running native operations visible to subsequent stops.
    awaitCleanup(tail, lock, controller);
  }
}

function awaitCleanup(tail: Promise<unknown>, lock: string, controller: AbortController): void {
  // The tail is fulfilled even when the operation failed.
  void tail.then(() => {
    pending.delete(controller);
    if (tails.get(lock) === tail) tails.delete(lock);
  });
}
