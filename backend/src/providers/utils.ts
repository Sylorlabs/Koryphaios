import { idleTurnTimeout, turnTimeout } from '../runtime/user-wait';
import { providerLog } from '../logger';
import { wsBroker } from '../pubsub';
import type { WSMessage, RateLimitPayload } from '@koryphaios/shared';

/**
 * Returns an AbortSignal that aborts when either the given signal aborts or a timeout elapses.
 * Prevents LLM streams from hanging indefinitely when the provider is slow or unresponsive.
 */
export function withTimeoutSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal =
    typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal
      ? (AbortSignal as any).timeout(timeoutMs)
      : createTimeoutSignal(timeoutMs);

  if (!signal) return timeoutSignal;

  if (typeof AbortSignal !== 'undefined' && 'any' in AbortSignal) {
    return (AbortSignal as any).any([signal, timeoutSignal]);
  }

  const controller = new AbortController();
  const abort = (reason?: any) => {
    try {
      controller.abort(reason);
    } catch (err: unknown) {
      // already aborted
      providerLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'AbortController already aborted',
      );
    }
  };
  signal.addEventListener('abort', () => abort(signal.reason), { once: true });
  timeoutSignal.addEventListener('abort', () => abort(timeoutSignal.reason), { once: true });
  return controller.signal;
}

function createTimeoutSignal(ms: number): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`Stream timed out after ${ms}ms`, 'TimeoutError'));
  }, ms);
  const signal = controller.signal;
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  return signal;
}

export interface RetryOptions {
  maxRetries?: number;
  initialDelayMs?: number;
  jitterFactor?: number;
  shouldRetry?: (error: any) => boolean;
  /** Provider name for rate limit notifications */
  providerName?: string;
  /** Model name for rate limit notifications */
  modelName?: string;
}

const DEFAULT_OPTIONS: Required<Omit<RetryOptions, 'providerName' | 'modelName'>> & {
  providerName?: string;
  modelName?: string;
} = {
  maxRetries: 3,
  initialDelayMs: 1000,
  jitterFactor: 0.2,
  shouldRetry: (error: any) => {
    // Check for standard fetch errors or provider-specific error objects
    const status = error?.status ?? error?.statusCode ?? error?.response?.status;
    const message = (error?.message || '').toLowerCase();

    // 429: Too Many Requests (Rate Limit)
    // 500: Internal Server Error
    // 502: Bad Gateway
    // 503: Service Unavailable
    // 504: Gateway Timeout
    if (status === 429 || (status >= 500 && status < 600)) {
      return true;
    }

    // Check message content for rate limit indicators if status is missing
    if (message.includes('rate limit') || message.includes('quota') || message.includes('429')) {
      return true;
    }

    return false;
  },
};

/**
 * Execute an async operation with exponential backoff and jitter.
 * Ported from OpenCode's robust retry logic.
 */
export async function withRetry<T>(
  operation: () => T | Promise<T>,
  options: RetryOptions = {},
): Promise<Awaited<T>> {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  let lastError: unknown;

  for (let attempt = 1; attempt <= opts.maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error: unknown) {
      lastError = error;

      if (attempt === opts.maxRetries || !opts.shouldRetry(error)) {
        throw error;
      }

      // Check for Retry-After header (standard in HTTP 429)
      let retryAfterMs = 0;
      // HTTP errors from various SDKs carry headers/status on the error object.
      // Narrow via record access — no `as any` needed.
      const errRecord = error as Record<string, unknown>;
      const headers = ((errRecord?.response as Record<string, unknown> | undefined)?.headers ??
        errRecord?.headers) as Record<string, unknown> & { get?: (key: string) => string | null };
      if (headers) {
        // Handle both Map-like and object-like headers
        const retryHeader =
          typeof headers.get === 'function' ? headers.get('retry-after') : headers['retry-after'];

        if (retryHeader && typeof retryHeader === 'string') {
          const seconds = parseInt(retryHeader, 10);
          if (!isNaN(seconds)) {
            retryAfterMs = seconds * 1000;
          }
        }
      }

      // Calculate backoff
      // 2000 * (2 ^ (attempt - 1))
      let backoffMs = opts.initialDelayMs * Math.pow(2, attempt - 1);

      // Add jitter: +/- 20% of backoff
      // OpenCode uses +jitter, we'll do the same
      const jitterMs = backoffMs * opts.jitterFactor * Math.random();
      let delayMs = backoffMs + jitterMs;

      // If Retry-After was specified and is larger, use that (cap at 30s)
      if (retryAfterMs > delayMs) {
        delayMs = Math.min(retryAfterMs, 30_000);
      }

      const isRateLimit =
        errRecord?.status === 429 ||
        (error instanceof Error ? error.message : String(error))
          .toLowerCase()
          .includes('rate limit') ||
        (error instanceof Error ? error.message : String(error)).toLowerCase().includes('quota');

      providerLog.warn(
        {
          attempt,
          maxRetries: opts.maxRetries,
          delayMs: Math.round(delayMs),
          error: error instanceof Error ? error.message : String(error),
          isRateLimit,
        },
        'Retrying operation due to error',
      );

      // Emit rate limit event to WebSocket for UI notification
      if (isRateLimit) {
        const rateLimitPayload: RateLimitPayload = {
          provider: (opts.providerName || 'unknown') as any,
          model: opts.modelName || 'unknown',
          retryAfterMs: Math.round(delayMs),
          attempt,
          maxRetries: opts.maxRetries,
        };
        const message: WSMessage<RateLimitPayload> = {
          type: 'provider.rate_limit',
          payload: rateLimitPayload,
          timestamp: Date.now(),
        };
        wsBroker.publish('custom', message);
      }

      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  throw lastError;
}

/**
 * Combines multiple AbortSignals into one that aborts when any of them aborts.
 * Mirrors `AbortSignal.any` with a manual fallback for runtimes that lack it.
 * `undefined` entries are skipped; returning an already-aborted-safe signal when
 * nothing is provided.
 */
export function mergeAbortSignals(...signals: Array<AbortSignal | undefined>): AbortSignal {
  const list = signals.filter((s): s is AbortSignal => s != null);
  if (list.length === 0) {
    return new AbortController().signal;
  }
  if (list.length === 1) return list[0]!;
  if (typeof AbortSignal !== 'undefined' && 'any' in AbortSignal) {
    return (AbortSignal as any).any(list);
  }
  const controller = new AbortController();
  const abort = (reason?: unknown) => {
    try {
      controller.abort(reason);
    } catch {
      // already aborted
    }
  };
  for (const s of list) {
    s.addEventListener('abort', () => abort(s.reason), { once: true });
  }
  return controller.signal;
}

/**
 * Returns a signal that aborts after `ms` of **inactivity**, not wall-clock
 * time. Unlike a hard stream timeout this never cuts an actively-producing
 * stream — it only aborts when the provider goes silent for the full window,
 * which guards against a hung provider without truncating legitimate long
 * generations. Call `reset()` on every stream event to keep the deadline
 * pushed forward, and `clear()` when the stream is done.
 */
export interface IdleAbortSignal {
  signal: AbortSignal;
  reset: () => void;
  clear: () => void;
}

export function createIdleAbortSignal(
  ms: number,
  sessionId?: string,
  /** True while work is in flight that is silent without being hung (a tool call). */
  deferWhile?: () => boolean,
): IdleAbortSignal {
  const controller = new AbortController();
  const expire = () => {
    controller.abort(new DOMException(`Stream idle timeout after ${ms}ms`, 'TimeoutError'));
  };
  // Time spent waiting on the user is not idleness.
  const deadline = idleTurnTimeout(sessionId, ms, expire, { deferWhile });
  return {
    signal: controller.signal,
    reset: deadline.reset,
    clear: deadline.clear,
  };
}
