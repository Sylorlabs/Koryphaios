// Blocking-operation tracer for Koryphaios backend.
//
// Event-loop lag is measured continuously by `runtime/loop-lag.ts` (the
// histogram monitor wired into server bootstrap and reported by the health
// endpoint). What a lag histogram cannot tell you is *which* synchronous
// operation was running when the loop wedged — this module wraps the known
// synchronous-heavy operations with before/after log lines so the file log
// shows exactly which operation was in progress when the block began.

import { serverLog } from '../logger';

/**
 * Wrap a synchronous or async operation with before/after log lines so the
 * file log shows exactly which operation was in progress if the event loop
 * blocks during its execution.
 *
 * Usage:
 *   const result = await traceBlockingOp('getGraphData', () => getGraphData());
 */
export async function traceBlockingOp<T>(
  label: string,
  fn: () => T | Promise<T>,
  options: { logLevel?: 'debug' | 'info' | 'warn' } = {},
): Promise<T> {
  const level = options.logLevel ?? 'debug';
  const start = Date.now();
  serverLog[level]({ op: label }, 'BLOCKING_OP_START');
  try {
    const result = await fn();
    const elapsed = Date.now() - start;
    if (elapsed > 500) {
      serverLog.warn(
        { op: label, elapsedMs: elapsed },
        'BLOCKING_OP_SLOW — operation took longer than expected',
      );
    } else {
      serverLog[level]({ op: label, elapsedMs: elapsed }, 'BLOCKING_OP_END');
    }
    return result;
  } catch (err: unknown) {
    const elapsed = Date.now() - start;
    serverLog.error(
      { op: label, elapsedMs: elapsed, err: err instanceof Error ? err.message : String(err) },
      'BLOCKING_OP_ERROR',
    );
    throw err;
  }
}
