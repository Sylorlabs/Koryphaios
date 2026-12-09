import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$lib/demo-flags', () => ({ isDemoMode: false }));

import {
  classifyErrorMessage,
  classifyMonitorSource,
  disposeErrorMonitoring,
  getStallSnapshot,
  heartbeatGapIsStall,
  initErrorMonitoring,
  initStallMonitoring,
  MONITOR_MAX_BATCH_BYTES,
  parseStackFrames,
  recordRendererStall,
  reportStall,
  resetStallMonitoring,
  sanitizeStackUrl,
  summarizeMonitorValue,
} from './error-monitor';

const g = globalThis as unknown as {
  __koryOriginalConsoleError?: typeof console.error;
  __koryOriginalConsoleWarn?: typeof console.warn;
};

beforeEach(() => {
  // The real console methods persist on globalThis across tests (HMR seam);
  // a stale capture would bypass a freshly installed spy.
  delete g.__koryOriginalConsoleError;
  delete g.__koryOriginalConsoleWarn;
});

afterEach(() => {
  disposeErrorMonitoring();
  resetStallMonitoring();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function stubTransport(): string[] {
  const requests: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(String(init?.body ?? ''));
      return new Response('{}', { status: 200 });
    }),
  );
  return requests;
}

describe('frontend error monitor confidentiality boundary', () => {
  test('summarizes cyclic and oversized values without retaining content', () => {
    const sentinel = 'SYNTHETIC_PRIVATE_PROMPT_61cbe7';
    const value: Record<string, unknown> = {
      prompt: sentinel,
      output: sentinel.repeat(10_000),
      items: Array.from({ length: 100 }, () => sentinel),
      error: new Error(sentinel),
    };
    value.self = value;

    const serialized = JSON.stringify(summarizeMonitorValue(value));

    expect(serialized).not.toContain(sentinel);
    expect(serialized).not.toContain('prompt');
    expect(serialized).not.toContain('output');
    expect(serialized).toContain('circular');
    expect(serialized).toContain('truncated');
    expect(new TextEncoder().encode(serialized).byteLength).toBeLessThan(8_192);
  });

  test('passes original arguments to the real console while transport stays structural', async () => {
    vi.useFakeTimers();
    const sentinel = 'SYNTHETIC_PRIVATE_CONSOLE_CONTENT_f024';
    const originalError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const originalWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const requests = stubTransport();

    initErrorMonitoring();
    const cyclic: Record<string, unknown> = { prompt: sentinel };
    cyclic.self = cyclic;
    console.error(sentinel, new Error(sentinel), cyclic, sentinel.repeat(20_000));
    console.warn(
      sentinel,
      Array.from({ length: 100 }, () => sentinel),
    );

    await vi.advanceTimersByTimeAsync(1_100);

    // The local console keeps the caller's real arguments: a boundary crash
    // must read like the crash, not like a shapeless monitor object.
    const firstCall = originalError.mock.calls[0];
    expect(firstCall[0]).toBe(sentinel);
    expect(firstCall[1]).toBeInstanceOf(Error);
    expect(firstCall[2]).toBe(cyclic);
    expect(firstCall[3]).toBe(sentinel.repeat(20_000));
    const warnCall = originalWarn.mock.calls[0];
    expect(warnCall[0]).toBe(sentinel);
    expect(Array.isArray(warnCall[1])).toBe(true);

    // The network boundary stays sealed.
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toContain(sentinel);
    expect(new TextEncoder().encode(requests[0]).byteLength).toBeLessThanOrEqual(
      MONITOR_MAX_BATCH_BYTES,
    );
  });
});

describe('safe actionable metadata', () => {
  test('keeps Svelte-style error codes verbatim while sealing prose', () => {
    expect(classifyErrorMessage('each_key_duplicate')).toEqual({
      class: 'code',
      code: 'each_key_duplicate',
    });
    expect(classifyErrorMessage('ENOENT')).toEqual({ class: 'code', code: 'ENOENT' });
    expect(classifyErrorMessage('https://svelte.dev/e/hydration_failed')).toEqual({
      class: 'code',
      code: 'hydration_failed',
    });
    expect(classifyErrorMessage('a private sentence with spaces')).toEqual({ class: 'text' });
    expect(classifyErrorMessage('')).toEqual({ class: 'empty' });
    expect(classifyErrorMessage(undefined)).toEqual({ class: 'empty' });
  });

  test('error summaries carry name, code, message class and frame locations', () => {
    const sentinel = 'SYNTHETIC_PRIVATE_MESSAGE_9af1';
    const summary = summarizeMonitorValue(new TypeError('each_key_duplicate')) as Record<
      string,
      unknown
    >;
    expect(summary.type).toBe('error');
    expect(summary.name).toBe('TypeError');
    expect(summary.messageClass).toBe('code');
    expect(summary.messageCode).toBe('each_key_duplicate');
    const frames = summary.frames as { file?: string }[] | undefined;
    expect(frames && frames.length).toBeGreaterThan(0);
    expect(frames![0].file).toMatch(/error-monitor\.test\.ts$/);
    expect(typeof summary.source).toBe('string');

    const privateSummary = summarizeMonitorValue(new Error(sentinel));
    expect(JSON.stringify(privateSummary)).not.toContain(sentinel);
    expect((privateSummary as Record<string, unknown>).messageClass).toBe('text');
  });

  test('strips machine-identifying directories from frame urls', () => {
    expect(sanitizeStackUrl('file:///Users/alice/Documents/secret/app.js')).toBe('app.js');
    expect(sanitizeStackUrl('http://localhost:5173/src/lib/components/x.svelte?t=1')).toBe(
      'src/lib/components/x.svelte',
    );
    expect(
      sanitizeStackUrl('http://localhost:5173/@fs/Users/alice/proj/node_modules/pkg/i.js'),
    ).toBe('node_modules/pkg/i.js');
    expect(sanitizeStackUrl('tauri://localhost/assets/index-abc.js')).toBe('index-abc.js');
    expect(sanitizeStackUrl('file:///home/bob/proj/src/x.ts')).toBe('src/x.ts');
    expect(sanitizeStackUrl('<anonymous>')).toBeUndefined();
    expect(sanitizeStackUrl(undefined)).toBeUndefined();
  });

  test('parses V8 and Gecko stack formats into sanitized frames', () => {
    const v8 = parseStackFrames(
      'Error: x\n    at mountComponent (http://localhost:5173/src/lib/a.ts:10:5)\n    at async run (node_modules/pkg/r.js:2:1)\n    at <anonymous>',
    );
    expect(v8).toEqual([
      { fn: 'mountComponent', file: 'src/lib/a.ts', line: 10, column: 5 },
      { fn: 'run', file: 'node_modules/pkg/r.js', line: 2, column: 1 },
    ]);
    const gecko = parseStackFrames('go@file:///Users/carol/hidden/b.js:7:3\n@file:///x/c.js:1:1');
    expect(gecko).toEqual([
      { fn: 'go', file: 'b.js', line: 7, column: 3 },
      { file: 'c.js', line: 1, column: 1 },
    ]);
    expect(parseStackFrames(undefined)).toBeUndefined();
    expect(parseStackFrames('Error: no frames')).toBeUndefined();
  });

  test('classifies the source lane from frame names', () => {
    expect(classifyMonitorSource([{ fn: 'update_effect', file: 'svelte.js' }])).toBe('effect');
    expect(classifyMonitorSource([{ fn: 'mount', file: 'svelte_internal_client.js' }])).toBe(
      'render',
    );
    expect(classifyMonitorSource([{ fn: 'dispatch', file: 'events.js' }])).toBe('event');
    expect(classifyMonitorSource([{ fn: 'apiFetch', file: 'api.svelte.ts' }])).toBe('io');
    expect(classifyMonitorSource([{ fn: 'mystery', file: 'x.js' }])).toBe('unknown');
    expect(classifyMonitorSource(undefined)).toBe('unknown');
  });

  test('transport keeps the actionable error metadata, not the private context', async () => {
    vi.useFakeTimers();
    const sentinel = 'SYNTHETIC_PRIVATE_CONTEXT_77bd';
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const requests = stubTransport();

    initErrorMonitoring();
    const err = new Error('each_key_duplicate');
    console.error('private context string', err, sentinel);
    await vi.advanceTimersByTimeAsync(1_100);

    const body = requests.join('');
    expect(body).not.toContain(sentinel);
    expect(body).not.toContain('private context string');
    // …but the crash itself is identifiable: code, name, source lane, frames.
    expect(body).toContain('each_key_duplicate');
    expect(body).toContain('"name":"Error"');
    const parsed = JSON.parse(requests[0]) as {
      errors: { message: string; source: string; signature: string }[];
    };
    expect(parsed.errors[0].message).toBe('console.error');
    expect(typeof parsed.errors[0].source).toBe('string');
    expect(parsed.errors[0].signature).toContain('each_key_duplicate');
    expect(body).toContain('error-monitor.test.ts');
  });
});

describe('flood control', () => {
  test('coalesces consecutive identical entries into a repeatCount', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const requests = stubTransport();

    initErrorMonitoring();
    const err = new Error('each_key_duplicate');
    console.error('ctx', err);
    console.error('ctx', err);
    console.error('ctx', err);
    await vi.advanceTimersByTimeAsync(1_100);

    const body = JSON.parse(requests[0]) as { errors: Record<string, unknown>[] };
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0].repeatCount).toBe(3);
    expect(typeof body.errors[0].lastTimestamp).toBe('number');
  });

  test('does not coalesce interleaved distinct entries', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const requests = stubTransport();

    initErrorMonitoring();
    console.warn(new Error('probe_one'));
    console.error(new TypeError('probe_two'));
    console.warn(new Error('probe_one'));
    await vi.advanceTimersByTimeAsync(1_100);

    const body = JSON.parse(requests[0]) as { errors: Record<string, unknown>[] };
    expect(body.errors).toHaveLength(3);
    expect(body.errors.map((e) => e.repeatCount)).toEqual([undefined, undefined, undefined]);
  });
});

describe('renderer stall monitor', () => {
  test('tracks worst gap, counts longtasks, and caps the ring', () => {
    expect(getStallSnapshot()).toEqual({ worstFrameGapMs: 0, longTaskCount: 0, recentStalls: [] });
    recordRendererStall({ at: 1, durationMs: 3_500, source: 'heartbeat' });
    recordRendererStall({ at: 2, durationMs: 1_200, source: 'longtask' });
    for (let i = 0; i < 12; i++) {
      recordRendererStall({ at: 10 + i, durationMs: 100 + i, source: 'heartbeat' });
    }
    const snapshot = getStallSnapshot();
    expect(snapshot.worstFrameGapMs).toBe(3_500);
    expect(snapshot.longTaskCount).toBe(1);
    expect(snapshot.recentStalls).toHaveLength(10);
    // Oldest entries evicted first.
    expect(snapshot.recentStalls[0]).toMatchObject({ at: 12, durationMs: 102 });
  });

  test('reset clears stall state', () => {
    recordRendererStall({ at: 1, durationMs: 9_000, source: 'heartbeat' });
    resetStallMonitoring();
    expect(getStallSnapshot()).toEqual({ worstFrameGapMs: 0, longTaskCount: 0, recentStalls: [] });
  });

  test('heartbeat gap is a stall only when timers were starved with frames', () => {
    // Frozen main thread: the last poll predates the last frame.
    expect(heartbeatGapIsStall(1_000, 1_500)).toBe(true);
    // Scheduling slack: a poll a few hundred ms past the last frame still
    // means it fired while frames were running.
    expect(heartbeatGapIsStall(1_900, 1_500)).toBe(true);
    // Not painting (boot/occlusion): timers kept firing long after the last
    // frame, so the gap is a paused frame loop, not a frozen main thread.
    expect(heartbeatGapIsStall(5_000, 1_500)).toBe(false);
  });

  test('records stalls during startup grace without logging a console error', () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    initStallMonitoring();
    reportStall(4_200, 'heartbeat');
    expect(getStallSnapshot().recentStalls).toHaveLength(1);
    expect(getStallSnapshot().worstFrameGapMs).toBe(4_200);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test('logs a stall once monitoring is past the startup grace window', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // Never initialized here, so the grace window does not apply.
    reportStall(5_000, 'longtask');
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  test('transports a structured stall entry once error monitoring is live', async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const requests = stubTransport();

    initErrorMonitoring();
    // Stall monitoring itself is not initialized, so the grace window does not apply.
    reportStall(5_400, 'heartbeat');
    await vi.advanceTimersByTimeAsync(1_100);

    // Local console still gets the human-readable stall notice.
    expect(errorSpy).toHaveBeenCalledWith(
      '[Koryphaios] Renderer stall detected',
      expect.objectContaining({ durationMs: 5_400, source: 'heartbeat' }),
    );
    const body = JSON.parse(requests[0]) as { errors: Record<string, unknown>[] };
    const stall = body.errors.find((e) => e.message === 'renderer-stall');
    expect(stall).toBeTruthy();
    expect(stall!.source).toBe('main-thread');
    expect(stall!.details).toMatchObject({ durationMs: 5_400, source: 'heartbeat' });
  });
});
