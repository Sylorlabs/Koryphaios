import { idleTurnTimeout } from '../runtime/user-wait';
import { providerLog } from '../logger';
import { wsBroker } from '../pubsub';
import type { WSMessage, RateLimitPayload } from '@koryphaios/shared';

/**
 * `AbortSignal.timeout` and `AbortSignal.any` post-date this project's DOM lib,
 * so they are reached through one typed view instead of `as any` per call site.
 */
interface AbortSignalStatics {
  timeout?: (ms: number) => AbortSignal;
  any?: (signals: AbortSignal[]) => AbortSignal;
}

const abortSignalStatics = AbortSignal as unknown as AbortSignalStatics;

/**
 * Returns an AbortSignal that aborts when either the given signal aborts or a timeout elapses.
 * Prevents LLM streams from hanging indefinitely when the provider is slow or unresponsive.
 */
export function withTimeoutSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutFn = abortSignalStatics.timeout;
  const timeoutSignal =
    typeof AbortSignal !== 'undefined' && typeof timeoutFn === 'function'
      ? timeoutFn(timeoutMs)
      : createTimeoutSignal(timeoutMs);

  if (!signal) return timeoutSignal;

  const anyFn = abortSignalStatics.any;
  if (typeof AbortSignal !== 'undefined' && typeof anyFn === 'function') {
    return anyFn([signal, timeoutSignal]);
  }

  const controller = new AbortController();
  const abort = (reason?: unknown) => {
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
  shouldRetry?: (error: unknown) => boolean;
  /** Provider name for rate limit notifications */
  providerName?: string;
  /** Model name for rate limit notifications */
  modelName?: string;
}

/** Reads a thrown value as a plain record, for errors carried by foreign SDKs. */
function asErrorRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/** A numeric HTTP status carried on an error-shaped value, if any. */
function errorStatus(value: unknown): number | undefined {
  const record = asErrorRecord(value);
  const status = record.status ?? record.statusCode;
  return typeof status === 'number' ? status : undefined;
}

/** The message carried on an error-shaped value, stringified when absent. */
function errorMessage(value: unknown): string {
  if (value instanceof Error) return value.message;
  const message = asErrorRecord(value).message;
  return typeof message === 'string' ? message : String(value);
}

const DEFAULT_OPTIONS: Required<Omit<RetryOptions, 'providerName' | 'modelName'>> & {
  providerName?: string;
  modelName?: string;
} = {
  maxRetries: 3,
  initialDelayMs: 1000,
  jitterFactor: 0.2,
  shouldRetry: (error: unknown) => {
    // Check for standard fetch errors or provider-specific error objects
    const status = errorStatus(error) ?? errorStatus(asErrorRecord(error).response);
    const message = errorMessage(error).toLowerCase();

    // 429: Too Many Requests (Rate Limit)
    // 500: Internal Server Error
    // 502: Bad Gateway
    // 503: Service Unavailable
    // 504: Gateway Timeout
    if (status === 429 || (status !== undefined && status >= 500 && status < 600)) {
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
      const errRecord = asErrorRecord(error);
      const headers = (asErrorRecord(errRecord.response).headers ?? errRecord.headers) as
        | (Record<string, unknown> & { get?: (key: string) => string | null })
        | undefined;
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
      const backoffMs = opts.initialDelayMs * Math.pow(2, attempt - 1);

      // Add jitter: +/- 20% of backoff
      // OpenCode uses +jitter, we'll do the same
      const jitterMs = backoffMs * opts.jitterFactor * Math.random();
      let delayMs = backoffMs + jitterMs;

      // If Retry-After was specified and is larger, use that (cap at 30s)
      if (retryAfterMs > delayMs) {
        delayMs = Math.min(retryAfterMs, 30_000);
      }

      const message = errorMessage(error);
      const lowered = message.toLowerCase();
      const isRateLimit =
        errRecord.status === 429 || lowered.includes('rate limit') || lowered.includes('quota');

      providerLog.warn(
        {
          attempt,
          maxRetries: opts.maxRetries,
          delayMs: Math.round(delayMs),
          error: message,
          isRateLimit,
        },
        'Retrying operation due to error',
      );

      // Emit rate limit event to WebSocket for UI notification
      if (isRateLimit) {
        const rateLimitPayload: RateLimitPayload = {
          provider: opts.providerName || 'unknown',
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
  const anyFn = abortSignalStatics.any;
  if (typeof AbortSignal !== 'undefined' && typeof anyFn === 'function') {
    return anyFn(list);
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
