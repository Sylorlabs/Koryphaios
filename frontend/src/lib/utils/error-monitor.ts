// Frontend error monitoring. The transport is structural-plus-safe-metadata:
// console arguments, prompts, tool output, and response bodies never cross
// this persistence boundary. What does cross is the minimum that turns an
// opaque failure into a locatable defect: error names, code-shaped error
// messages (Svelte/Node error codes like `each_key_duplicate`), stack frame
// locations reduced to project-relative file names, and a coarse source lane
// (render/effect/event/io). Free-form text is reported as a byte count only.
//
// The local console is a different boundary: the real console methods receive
// the original arguments verbatim. Re-emitting the structural summary in place
// of the caller's arguments once hid a production boundary crash behind a
// shapeless object — the privacy boundary is the network, not the console.

const ERROR_LOG_ENDPOINT = '/api/debug/log-error';

export const MONITOR_MAX_BATCH_BYTES = 32 * 1024;
export const MONITOR_MAX_ENTRY_BYTES = 2 * 1024;
const MONITOR_MAX_BUFFER_ENTRIES = 32;
const MONITOR_MAX_DEPTH = 3;
const MONITOR_MAX_OBJECT_KEYS = 12;
const MONITOR_MAX_ARRAY_ITEMS = 12;
const MONITOR_MAX_NODES = 64;
const MONITOR_MAX_STACK_FRAMES = 8;

/** Which lane of the runtime likely produced the failure. Derived from stack
 *  frame function/file names only — never from message text. */
export type MonitorSource = 'render' | 'effect' | 'event' | 'io' | 'main-thread' | 'unknown';

export interface MonitorFrame {
  fn?: string;
  file?: string;
  line?: number;
  column?: number;
}

interface ErrorLog {
  timestamp: number;
  lastTimestamp?: number;
  /** Set when consecutive identical entries were coalesced: total sightings
   *  including the first (2 = seen twice). */
  repeatCount?: number;
  type: 'error' | 'warn' | 'unhandledrejection';
  message:
    | 'console.error'
    | 'console.warn'
    | 'window.error'
    | 'unhandledrejection'
    | 'renderer-stall';
  signature: string;
  source: MonitorSource;
  details: unknown;
}

interface ShapeState {
  nodes: number;
  seen: WeakSet<object>;
}

interface ErrorFingerprint {
  name?: string;
  code?: string;
  frame?: string;
}

let errorBuffer: ErrorLog[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let _originalError: typeof console.error;
let _originalWarn: typeof console.warn;
let _initialized = false;
let _stallInitialized = false;
let _stallTimer: ReturnType<typeof setInterval> | null = null;
let _lastFrameAt = 0;

// Store the real console methods on globalThis so they survive Vite HMR.
const _g = globalThis as unknown as {
  __koryOriginalConsoleError?: typeof console.error;
  __koryOriginalConsoleWarn?: typeof console.warn;
};

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function isErrorObject(value: object): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

// ─── Safe metadata extraction ──────────────────────────────────────────────
// "Safe" means the value is structurally incapable of carrying user content:
// identifier-shaped names/codes only. Free-form strings stay sealed.

// Error.name values are runtime identifiers (TypeError, AbortError, ZodError).
// Anything else — including crafted names with spaces — falls back to the
// builtin class check so a user-influenced name can never be forwarded.
const ERROR_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
// A whole-message error "code": lowercase snake (Svelte prod errors such as
// `each_key_duplicate`) or SCREAMING (ENOENT, ERR_MODULE_NOT_FOUND). Prose —
// anything with spaces or punctuation — is classified 'text' and sealed.
const MESSAGE_CODE_RE = /^(?:[a-z][a-z0-9]*(?:_[a-z0-9]+)+|[A-Z][A-Z0-9_]{2,})$/;
// Svelte 5 can also report a code as its docs URL; the fixed origin makes the
// tail safe to keep.
const SVELTE_ERROR_URL_RE = /^https:\/\/svelte\.dev\/e\/([a-z][a-z0-9_]{0,63})$/;
// Structured `error.code` fields are designed as identifiers (ENOENT,
// ERR_STREAM_DESTROYED), so a slightly wider alphabet is still safe there.
const ERROR_CODE_PROP_RE = /^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/;
// Function names from stack frames: identifiers, member paths and template
// markers only. Anything else is dropped rather than risk carrying data.
const SAFE_FN_RE = /^[\w$.<>[\]-]{1,80}$/;

function safeErrorType(value: Error): string {
  const builtins: ReadonlyArray<readonly [string, new (...args: never[]) => Error]> = [
    ['EvalError', EvalError],
    ['RangeError', RangeError],
    ['ReferenceError', ReferenceError],
    ['SyntaxError', SyntaxError],
    ['TypeError', TypeError],
    ['URIError', URIError],
  ];
  for (const [name, constructor] of builtins) {
    try {
      if (value instanceof constructor) return name;
    } catch {
      return 'Error';
    }
  }
  return 'Error';
}

function safeErrorName(value: Error): string {
  try {
    const name = value.name;
    if (typeof name === 'string' && ERROR_NAME_RE.test(name)) return name;
  } catch {
    // fall through to the builtin check
  }
  return safeErrorType(value);
}

function ownStringProp(value: object, property: string): string | undefined {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, property);
    return descriptor && 'value' in descriptor && typeof descriptor.value === 'string'
      ? descriptor.value
      : undefined;
  } catch {
    return undefined;
  }
}

/** Classify an error message without retaining it. `code` is kept verbatim —
 *  it is a runtime identifier by construction — while 'text' reports a byte
 *  count only, so user-influenced prose can never leave the machine. */
export function classifyErrorMessage(
  message: string | undefined,
): { class: 'empty' | 'code' | 'text'; code?: string } {
  if (!message) return { class: 'empty' };
  if (MESSAGE_CODE_RE.test(message)) return { class: 'code', code: message };
  const svelteCode = SVELTE_ERROR_URL_RE.exec(message);
  if (svelteCode) return { class: 'code', code: svelteCode[1] };
  return { class: 'text' };
}

function errorCodeProp(error: Error): string | undefined {
  const code = ownStringProp(error, 'code');
  return code !== undefined && ERROR_CODE_PROP_RE.test(code) ? code : undefined;
}

/** Reduce a stack frame URL to a location that identifies a source file
 *  without exposing the machine's directory layout: `node_modules/…` and
 *  `src/…` tails are kept whole, everything else collapses to its basename so
 *  a home or project folder name cannot leak. */
export function sanitizeStackUrl(raw: string | undefined): string | undefined {
  if (!raw || raw.startsWith('<')) return undefined;
  let path = raw.split(/[?#]/, 1)[0] ?? '';
  // Strip scheme + authority (vite dev origin, tauri://localhost, file:///…).
  path = path.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*/, '');
  if (!path) return undefined;
  const modulesAt = path.lastIndexOf('node_modules/');
  if (modulesAt >= 0) return path.slice(modulesAt);
  const srcAt = path.lastIndexOf('/src/');
  if (srcAt >= 0) return path.slice(srcAt + 1);
  if (path.startsWith('src/')) return path;
  const slash = path.lastIndexOf('/');
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  return base || undefined;
}

const V8_FN_FRAME_RE = /^at\s+(?:async\s+)?(.*?)\s*\((.*):(\d+):(\d+)\)\s*$/;
const V8_BARE_FRAME_RE = /^at\s+(?:async\s+)?(.*?):(\d+):(\d+)\s*$/;
const GECKO_FRAME_RE = /^(.*?)@(.*?):(\d+):(\d+)\s*$/;

/** Parse V8/SpiderMonkey stack text into sanitized frame locations. Frames
 *  without a file location (native code, anonymous eval) carry no diagnostic
 *  value and are dropped. */
export function parseStackFrames(stack: string | undefined): MonitorFrame[] | undefined {
  if (!stack) return undefined;
  const frames: MonitorFrame[] = [];
  for (const rawLine of stack.split('\n')) {
    const line = rawLine.trim();
    let fn: string | undefined;
    let loc: string | undefined;
    let row = '';
    let col = '';
    let m = V8_FN_FRAME_RE.exec(line);
    if (m) {
      fn = m[1];
      loc = m[2];
      row = m[3];
      col = m[4];
    } else if ((m = V8_BARE_FRAME_RE.exec(line))) {
      loc = m[1];
      row = m[2];
      col = m[3];
    } else if ((m = GECKO_FRAME_RE.exec(line))) {
      fn = m[1] || undefined;
      loc = m[2];
      row = m[3];
      col = m[4];
    } else {
      continue;
    }
    const file = sanitizeStackUrl(loc);
    if (!file) continue;
    const cleanFn = fn?.replace(/^(?:new|async)\s+/, '');
    frames.push({
      ...(cleanFn && SAFE_FN_RE.test(cleanFn) ? { fn: cleanFn } : {}),
      file,
      line: Number(row),
      column: Number(col),
    });
    if (frames.length >= MONITOR_MAX_STACK_FRAMES) break;
  }
  return frames.length > 0 ? frames : undefined;
}

// Lane hints over frame function/file names. Order matters: a svelte
// `render_effect` is reactive machinery, and `invoke_error_boundary` is the
// render pipeline, not an event listener.
const SOURCE_HINTS: ReadonlyArray<readonly [MonitorSource, RegExp]> = [
  ['effect', /effect|reaction|derived|invalidate|schedule|flush/i],
  [
    'render',
    /render|mount|branch|each|block|snippet|template|hydrat|boundary|component|svelte_internal|internal\/client|anchor|append|\.svelte$/i,
  ],
  ['event', /event|click|listen|dispatch|delegate|pointer|keyboard|mouse|press/i],
  ['io', /fetch|socket|xhr|websocket|http|request|response|apifetch|api\.svelte|stream/i],
];

/** The nearest lane to the throw: first stack frame that classifies wins. */
export function classifyMonitorSource(frames: MonitorFrame[] | undefined): MonitorSource {
  if (!frames) return 'unknown';
  for (const frame of frames) {
    const hay = `${frame.fn ?? ''} ${frame.file ?? ''}`;
    for (const [source, re] of SOURCE_HINTS) {
      if (re.test(hay)) return source;
    }
  }
  return 'unknown';
}

/** Read a standard Error string field. `message`/`stack` are lazy accessors
 *  on V8 until first read, so the descriptor check used elsewhere would miss
 *  them; these two are safe standard fields, not arbitrary getters. */
function errorStringField(error: Error, property: 'message' | 'stack'): string | undefined {
  try {
    const value = error[property];
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

function summarizeError(error: Error, depth: number, state: ShapeState): Record<string, unknown> {
  let cause: PropertyDescriptor | undefined;
  try {
    cause = Object.getOwnPropertyDescriptor(error, 'cause');
  } catch {
    cause = undefined;
  }
  const message = errorStringField(error, 'message');
  const stack = errorStringField(error, 'stack');
  const messageInfo = classifyErrorMessage(message);
  const frames = parseStackFrames(stack);
  const code = errorCodeProp(error);
  return {
    type: 'error',
    name: safeErrorName(error),
    ...(code ? { errorCode: code } : {}),
    messageClass: messageInfo.class,
    ...(messageInfo.code ? { messageCode: messageInfo.code } : {}),
    messageBytes: message === undefined ? 0 : utf8Bytes(message),
    stackBytes: stack === undefined ? 0 : utf8Bytes(stack),
    ...(frames ? { frames } : {}),
    source: classifyMonitorSource(frames),
    ...(cause && 'value' in cause
      ? { cause: summarizeMonitorValue(cause.value, depth + 1, state) }
      : {}),
  };
}

/** Return a bounded structural description without retaining any string value,
 * object key, free-form Error message/stack text, or getter result. Errors
 * additionally carry the safe metadata above (name, code, frame locations). */
export function summarizeMonitorValue(
  value: unknown,
  depth = 0,
  state: ShapeState = { nodes: 0, seen: new WeakSet() },
): unknown {
  if (value === null) return { type: 'null' };
  if (typeof value === 'string') return { type: 'string', bytes: utf8Bytes(value) };
  if (typeof value === 'number') {
    return {
      type: 'number',
      finite: Number.isFinite(value),
    };
  }
  if (typeof value === 'boolean') return { type: 'boolean' };
  if (typeof value === 'undefined') return { type: 'undefined' };
  if (typeof value === 'bigint') return { type: 'bigint', digits: value.toString().length };
  if (typeof value === 'symbol') return { type: 'symbol' };
  if (typeof value === 'function') return { type: 'function' };
  if (depth >= MONITOR_MAX_DEPTH) return { type: 'max-depth' };
  if (state.nodes >= MONITOR_MAX_NODES) return { type: 'node-limit' };

  const object = value as object;
  if (state.seen.has(object)) return { type: 'circular' };
  state.seen.add(object);
  state.nodes += 1;

  if (isErrorObject(object)) {
    return summarizeError(object, depth, state);
  }
  if (ArrayBuffer.isView(value)) {
    return { type: 'binary-view', bytes: value.byteLength };
  }
  if (value instanceof ArrayBuffer) return { type: 'array-buffer', bytes: value.byteLength };
  if (Array.isArray(value)) {
    return {
      type: 'array',
      length: value.length,
      items: value
        .slice(0, MONITOR_MAX_ARRAY_ITEMS)
        .map((item) => summarizeMonitorValue(item, depth + 1, state)),
      truncated: value.length > MONITOR_MAX_ARRAY_ITEMS,
    };
  }

  try {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const values = Object.values(descriptors)
      .slice(0, MONITOR_MAX_OBJECT_KEYS)
      .map((descriptor) =>
        'value' in descriptor
          ? summarizeMonitorValue(descriptor.value, depth + 1, state)
          : { type: 'accessor' },
      );
    return {
      type: 'object',
      keyCount: Object.keys(descriptors).length,
      values,
      truncated: Object.keys(descriptors).length > MONITOR_MAX_OBJECT_KEYS,
    };
  } catch {
    return { type: 'uninspectable-object' };
  }
}

// ─── Signatures and flooding ───────────────────────────────────────────────
// Consecutive identical entries coalesce into a repeatCount, so a runaway
// warn/error loop cannot flush the same payload thousands of times. The
// signature is built only from safe metadata — identical crashes fold, while
// warnings that differ in error name, code, or frame location stay distinct.

interface ErrorSummaryShape {
  type?: string;
  name?: string;
  messageCode?: string;
  errorCode?: string;
  source?: string;
  frames?: MonitorFrame[];
}

function fingerprintFromSummary(summary: unknown): ErrorFingerprint | null {
  if (!summary || typeof summary !== 'object') return null;
  const shape = summary as ErrorSummaryShape;
  if (shape.type !== 'error') return null;
  return {
    name: shape.name,
    code: shape.messageCode ?? shape.errorCode,
    frame: shape.frames?.[0]?.file,
  };
}

function fingerprintFromArgs(summarized: unknown[]): {
  fp: ErrorFingerprint | null;
  source: MonitorSource;
} {
  for (const summary of summarized) {
    const fp = fingerprintFromSummary(summary);
    if (fp) {
      return {
        fp,
        source:
          ((summary as ErrorSummaryShape).source as MonitorSource | undefined) ?? 'unknown',
      };
    }
  }
  return { fp: null, source: 'unknown' };
}

function signatureOf(
  prefix: string,
  source: MonitorSource,
  fp: ErrorFingerprint | null,
): string {
  return `${prefix}|${source}|${fp?.name ?? ''}|${fp?.code ?? ''}|${fp?.frame ?? ''}`;
}

function boundedEntry(entry: ErrorLog): ErrorLog {
  const serialized = JSON.stringify(entry);
  if (utf8Bytes(serialized) <= MONITOR_MAX_ENTRY_BYTES) return entry;
  return {
    timestamp: entry.timestamp,
    lastTimestamp: entry.lastTimestamp,
    repeatCount: entry.repeatCount,
    type: entry.type,
    message: entry.message,
    signature: entry.signature,
    source: entry.source,
    details: { type: 'entry-size-limit', originalBytes: utf8Bytes(serialized) },
  };
}

function enqueue(entry: ErrorLog): void {
  const last = errorBuffer[errorBuffer.length - 1];
  if (last && last.signature === entry.signature) {
    last.repeatCount = (last.repeatCount ?? 1) + 1;
    last.lastTimestamp = entry.timestamp;
  } else {
    errorBuffer.push(boundedEntry(entry));
  }
  if (errorBuffer.length > MONITOR_MAX_BUFFER_ENTRIES) {
    errorBuffer.splice(0, errorBuffer.length - MONITOR_MAX_BUFFER_ENTRIES);
  }
  // A sustained flood would otherwise debounce the flush forever; a full
  // buffer ships immediately so evidence is never held hostage to the spam.
  if (errorBuffer.length >= MONITOR_MAX_BUFFER_ENTRIES) {
    void flushErrors();
  } else {
    scheduleFlush();
  }
}

function boundedBatch(entries: ErrorLog[]): ErrorLog[] {
  const bounded: ErrorLog[] = [];
  for (const entry of entries) {
    const candidate = [...bounded, entry];
    if (utf8Bytes(JSON.stringify({ errors: candidate })) > MONITOR_MAX_BATCH_BYTES) break;
    bounded.push(entry);
  }
  return bounded;
}

async function flushErrors(): Promise<void> {
  if (errorBuffer.length === 0) return;
  const { isDemoMode } = await import('$lib/demo-flags');
  if (isDemoMode) {
    errorBuffer = [];
    return;
  }

  const errors = boundedBatch(errorBuffer);
  errorBuffer = [];
  if (errors.length === 0) return;

  try {
    await fetch(ERROR_LOG_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ errors }),
    });
  } catch {
    // The monitoring path must not recursively log its own transport failure.
    if (_originalWarn) {
      _originalWarn.call(console, '[Koryphaios] Error monitor transport unavailable');
    }
  }
}

function scheduleFlush(): void {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => void flushErrors(), 1_000);
}

function consoleEntry(type: 'error' | 'warn', args: unknown[]): ErrorLog {
  const summarized = args
    .slice(0, MONITOR_MAX_ARRAY_ITEMS)
    .map((argument) => summarizeMonitorValue(argument));
  const { fp, source } = fingerprintFromArgs(summarized);
  return {
    timestamp: Date.now(),
    type,
    message: type === 'error' ? 'console.error' : 'console.warn',
    source,
    signature: signatureOf(type === 'error' ? 'console.error' : 'console.warn', source, fp),
    details: {
      argumentCount: args.length,
      arguments: summarized,
      truncated: args.length > MONITOR_MAX_ARRAY_ITEMS,
    },
  };
}

const onWindowError = (event: ErrorEvent): void => {
  const errorSummary = summarizeMonitorValue(event.error);
  const fp = fingerprintFromSummary(errorSummary);
  const source =
    ((errorSummary as ErrorSummaryShape | null)?.source as MonitorSource | undefined) ??
    'unknown';
  const messageInfo = classifyErrorMessage(event.message);
  enqueue({
    timestamp: Date.now(),
    type: 'error',
    message: 'window.error',
    source,
    signature: signatureOf(
      `window.error:${event.lineno ?? ''}:${event.colno ?? ''}`,
      source,
      fp,
    ),
    details: {
      eventMessage: {
        class: messageInfo.class,
        ...(messageInfo.code
          ? { code: messageInfo.code }
          : { bytes: utf8Bytes(event.message ?? '') }),
      },
      file: sanitizeStackUrl(event.filename),
      line: event.lineno,
      column: event.colno,
      error: errorSummary,
    },
  });
};

const onUnhandledRejection = (event: PromiseRejectionEvent): void => {
  const reasonSummary = summarizeMonitorValue(event.reason);
  const fp = fingerprintFromSummary(reasonSummary);
  const source =
    ((reasonSummary as ErrorSummaryShape | null)?.source as MonitorSource | undefined) ??
    'unknown';
  enqueue({
    timestamp: Date.now(),
    type: 'unhandledrejection',
    message: 'unhandledrejection',
    source,
    signature: signatureOf('unhandledrejection', source, fp),
    details: { reason: reasonSummary },
  });
};

export function initErrorMonitoring(): void {
  if (typeof window === 'undefined' || _initialized) return;
  _initialized = true;

  _originalError = _g.__koryOriginalConsoleError ?? console.error;
  _originalWarn = _g.__koryOriginalConsoleWarn ?? console.warn;
  _g.__koryOriginalConsoleError = _originalError;
  _g.__koryOriginalConsoleWarn = _originalWarn;

  // Observation and reporting are separate lanes: the transport entry is
  // built from sanitized summaries, then the caller's original arguments go
  // to the real console untouched. No re-emitted monitor objects, so a
  // console.warn stays a warning and a real crash reads like a crash.
  console.error = (...args: unknown[]) => {
    try {
      enqueue(consoleEntry('error', args));
    } catch {
      // Monitoring must never break the call it observes.
    }
    _originalError.apply(console, args);
  };

  console.warn = (...args: unknown[]) => {
    try {
      enqueue(consoleEntry('warn', args));
    } catch {
      // Monitoring must never break the call it observes.
    }
    _originalWarn.apply(console, args);
  };

  window.addEventListener('error', onWindowError);
  window.addEventListener('unhandledrejection', onUnhandledRejection);
}

/** Also useful for HMR and tests: restore native console functions and drop
 * any unsent in-memory diagnostics. */
export function disposeErrorMonitoring(): void {
  if (!_initialized) return;
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  errorBuffer = [];
  console.error = _originalError;
  console.warn = _originalWarn;
  window.removeEventListener('error', onWindowError);
  window.removeEventListener('unhandledrejection', onUnhandledRejection);
  _initialized = false;
  disposeStallMonitoring();
}

// ─── Renderer stall monitoring ─────────────────────────────────────────────
// A frozen main thread fires no error events, so a UI freeze otherwise leaves
// no trace. This tracks requestAnimationFrame gaps plus PerformanceObserver
// longtasks (both guarded — WebViews without longtask support simply record
// heartbeat gaps). Stalls are reported through the error monitor's transport
// as structured entries, and are readable via getStallSnapshot() for
// bug-report diagnostics.

export interface RendererStall {
  at: number;
  durationMs: number;
  source: 'heartbeat' | 'longtask';
}

const STALL_RING_MAX = 10;
// A stall only counts when the page was visible: background-tab throttling
// pauses rAF by design and must not masquerade as a freeze.
const STALL_GAP_THRESHOLD_MS = 3_000;
// Boot work (font/store hydration, dev transforms) can block the main thread
// before the first paint. Boot gaps are recorded for diagnostics but not
// printed, so a normal launch never opens with a red console error.
const STALL_STARTUP_GRACE_MS = 10_000;
// Scheduling slack when deciding whether timers were starved alongside the
// frame loop: a poll normally fires within one frame of the last rAF tick.
const STALL_POLL_STAGGER_MS = 500;

let stallRing: RendererStall[] = [];
let stallWorstGapMs = 0;
let stallLongTaskCount = 0;
let _stallInitAt = 0;
let _lastPollAt = 0;

export function recordRendererStall(entry: RendererStall): RendererStall[] {
  stallRing = [...stallRing, entry].slice(-STALL_RING_MAX);
  if (entry.durationMs > stallWorstGapMs) stallWorstGapMs = entry.durationMs;
  if (entry.source === 'longtask') stallLongTaskCount++;
  return stallRing;
}

export function getStallSnapshot(): {
  worstFrameGapMs: number;
  longTaskCount: number;
  recentStalls: RendererStall[];
} {
  return {
    worstFrameGapMs: stallWorstGapMs,
    longTaskCount: stallLongTaskCount,
    recentStalls: [...stallRing],
  };
}

/** Test seam: reset stall state (HMR re-entry and unit tests). */
export function resetStallMonitoring(): void {
  stallRing = [];
  stallWorstGapMs = 0;
  stallLongTaskCount = 0;
  _stallInitAt = 0;
  _lastPollAt = 0;
}

/** True when a heartbeat gap means the main thread froze: timers stopped
 *  alongside frames. Timers that outlived frames mean the webview simply
 *  stopped painting (boot, occluded window), which is not a stall. */
export function heartbeatGapIsStall(lastPollAt: number, lastFrameAt: number): boolean {
  return lastPollAt <= lastFrameAt + STALL_POLL_STAGGER_MS;
}

/** Record a stall and log it once it is past the startup grace window.
 *  Exported as a test seam; production callers are the heartbeat poll and the
 *  longtask observer below. */
export function reportStall(durationMs: number, source: RendererStall['source']): void {
  recordRendererStall({ at: Date.now(), durationMs: Math.round(durationMs), source });
  // Boot gaps are kept for getStallSnapshot() but stay out of the console:
  // a launch that compiles/hydrates synchronously is expected noise, and a
  // red error on every fresh start trains people to ignore real freezes.
  if (_stallInitAt !== 0 && Date.now() - _stallInitAt < STALL_STARTUP_GRACE_MS) return;
  try {
    if (_initialized) {
      // Bypass the patched console: the dedicated entry below already carries
      // the structured detail, and a generic console.error summary of the same
      // event would duplicate it in the transport buffer.
      enqueue({
        timestamp: Date.now(),
        type: 'error',
        message: 'renderer-stall',
        source: 'main-thread',
        signature: `renderer-stall|${source}`,
        details: {
          kind: 'renderer-stall',
          durationMs: Math.round(durationMs),
          source,
        },
      });
      _originalError.call(console, '[Koryphaios] Renderer stall detected', {
        durationMs: Math.round(durationMs),
        source,
      });
    } else {
      console.error('[Koryphaios] Renderer stall detected', {
        durationMs: Math.round(durationMs),
        source,
      });
    }
  } catch {
    // The reporting path must never break the app it instruments.
  }
}

export function initStallMonitoring(): void {
  if (typeof window === 'undefined' || _stallInitialized) return;
  _stallInitialized = true;
  _lastFrameAt = Date.now();
  _lastPollAt = _lastFrameAt;
  _stallInitAt = _lastFrameAt;

  try {
    const tick = () => {
      _lastFrameAt = Date.now();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  } catch {
    // rAF unavailable — heartbeat disabled, longtasks may still report.
  }

  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.duration >= STALL_GAP_THRESHOLD_MS) {
          reportStall(entry.duration, 'longtask');
        }
      }
    });
    observer.observe({ entryTypes: ['longtask'] });
  } catch {
    // WebViews without longtask support: heartbeat gaps still apply.
  }

  // The heartbeat itself cannot fire while frozen; the gap is measured when
  // frames resume. A 1s poll keeps worst-case detection latency near the
  // threshold instead of waiting for the next unrelated timer.
  _stallTimer = setInterval(() => {
    try {
      const now = Date.now();
      if (document.visibilityState !== 'visible') {
        _lastFrameAt = now;
        _lastPollAt = now;
        return;
      }
      const gap = now - _lastFrameAt;
      // A frozen main thread starves timers and rAF together, so the previous
      // poll predates the last frame. A webview that merely stopped painting
      // (not shown yet at boot, occluded window) keeps timers running while
      // rAF pauses — polls outlive frames — and that is not a stall.
      const timersStarved = heartbeatGapIsStall(_lastPollAt, _lastFrameAt);
      if (gap >= STALL_GAP_THRESHOLD_MS) {
        // Reset the baseline so one long freeze reports once instead of
        // once per poll for its whole duration.
        _lastFrameAt = now;
        if (timersStarved) reportStall(gap, 'heartbeat');
      }
      _lastPollAt = now;
    } catch {
      // ignore
    }
  }, 1_000);
}

export function disposeStallMonitoring(): void {
  if (_stallTimer) clearInterval(_stallTimer);
  _stallTimer = null;
  _stallInitialized = false;
}
