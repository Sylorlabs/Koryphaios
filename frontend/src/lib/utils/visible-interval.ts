/**
 * Polling that cannot pile up: a tick is skipped while the previous one is still
 * waiting on the backend, and while the window is hidden. Returning to the
 * window runs one tick at once, so nothing shown is older than the interval.
 * Returns the function that stops it.
 */
export function visibleInterval(task: () => unknown, intervalMs: number): () => void {
  let running = false;
  let missed = false;
  const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
  const tick = async () => {
    if (hidden()) {
      missed = true;
      return;
    }
    if (running) return;
    running = true;
    missed = false;
    try {
      await task();
    } catch (error) {
      console.debug('Poll failed:', error instanceof Error ? error.message : String(error));
    } finally {
      running = false;
    }
  };
  const onVisible = () => {
    if (missed && !hidden()) void tick();
  };
  const timer = setInterval(() => void tick(), intervalMs);
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
  return () => {
    clearInterval(timer);
    if (typeof document !== 'undefined')
      document.removeEventListener('visibilitychange', onVisible);
  };
}
