import { describe, it, expect, beforeEach } from 'bun:test';
import {
  runContained,
  laneWrap,
  laneInterval,
  laneRun,
  getLaneReport,
  getLaneSummary,
  resetLanesForTesting,
} from './lanes';

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

beforeEach(() => {
  resetLanesForTesting();
});

describe('runContained', () => {
  it('contains a synchronous throw and records it against the lane', async () => {
    const ok = await runContained('test.sync', () => {
      throw new Error('boom');
    });
    expect(ok).toBe(false);
    const rec = getLaneReport().find((r) => r.name === 'test.sync');
    expect(rec).toBeDefined();
    expect(rec!.consecutiveFailures).toBe(1);
    expect(rec!.lastError).toContain('boom');
    expect(rec!.state).toBe('degraded');
  });

  it('contains an async rejection without rejecting itself', async () => {
    const ok = await runContained('test.async', async () => {
      throw new Error('async boom');
    });
    expect(ok).toBe(false);
    expect(getLaneReport().find((r) => r.name === 'test.async')!.totalFailures).toBe(1);
  });

  it('resets consecutive failures on success', async () => {
    await runContained('test.recover', () => {
      throw new Error('x');
    });
    const ok = await runContained('test.recover', () => 'fine');
    expect(ok).toBe(true);
    const rec = getLaneReport().find((r) => r.name === 'test.recover')!;
    expect(rec.consecutiveFailures).toBe(0);
    expect(rec.state).toBe('healthy');
  });

  it('cools down after the failure threshold and skips work', async () => {
    let runs = 0;
    const fail = () => {
      runs++;
      throw new Error('always');
    };
    for (let i = 0; i < 5; i++)
      await runContained('test.cool', fail, { failureThreshold: 3, cooldownMs: 10_000 });
    const rec = getLaneReport().find((r) => r.name === 'test.cool')!;
    expect(rec.state).toBe('cooling-down');
    const runsBefore = runs;
    // During cooldown the task must not run at all.
    await runContained('test.cool', fail, { failureThreshold: 3, cooldownMs: 10_000 });
    expect(runs).toBe(runsBefore);
  });

  it('resumes work after cooldown expires', async () => {
    let shouldFail = true;
    const task = () => {
      if (shouldFail) throw new Error('x');
    };
    for (let i = 0; i < 3; i++)
      await runContained('test.resume', task, { failureThreshold: 2, cooldownMs: 20 });
    expect(getLaneReport().find((r) => r.name === 'test.resume')!.state).toBe('cooling-down');
    await sleep(30);
    shouldFail = false;
    const ok = await runContained('test.resume', task, { failureThreshold: 2, cooldownMs: 20 });
    expect(ok).toBe(true);
    const rec = getLaneReport().find((r) => r.name === 'test.resume')!;
    expect(rec.state).toBe('healthy');
    expect(rec.recoveries).toBeGreaterThanOrEqual(1);
  });
});

describe('laneWrap', () => {
  it('never propagates a synchronous throw to the caller', () => {
    const wrapped = laneWrap('test.wrap', () => {
      throw new Error('subscriber exploded');
    });
    expect(() => wrapped()).not.toThrow();
    expect(wrapped()).toBeUndefined();
    expect(getLaneReport().find((r) => r.name === 'test.wrap')!.totalFailures).toBe(2);
  });

  it('contains a rejection from a promise sneaked into a sync hook', async () => {
    const wrapped = laneWrap('test.wrapasync', () => Promise.reject(new Error('sneaky')) as never);
    wrapped();
    await sleep(5);
    expect(getLaneReport().find((r) => r.name === 'test.wrapasync')!.totalFailures).toBe(1);
  });

  it('passes through arguments and return values on success', () => {
    const wrapped = laneWrap('test.pass', (a: number, b: number) => a + b);
    expect(wrapped(2, 3)).toBe(5);
  });
});

describe('laneInterval', () => {
  it('survives a throwing task and keeps ticking', async () => {
    let ticks = 0;
    const handle = laneInterval('test.interval', 10, () => {
      ticks++;
      if (ticks === 1) throw new Error('first tick dies');
    });
    await sleep(55);
    handle.stop();
    expect(ticks).toBeGreaterThanOrEqual(3);
    const rec = getLaneReport().find((r) => r.name === 'test.interval')!;
    expect(rec.totalFailures).toBe(1);
    expect(rec.successes).toBeGreaterThanOrEqual(2);
  });

  it('does not overlap slow ticks', async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    const handle = laneInterval('test.serial', 10, async () => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await sleep(30);
      concurrent--;
    });
    await sleep(90);
    handle.stop();
    expect(maxConcurrent).toBe(1);
  });

  it('cools down instead of dying under persistent failure', async () => {
    let ticks = 0;
    const handle = laneInterval(
      'test.persist',
      10,
      () => {
        ticks++;
        throw new Error('always fails');
      },
      { failureThreshold: 2, cooldownMs: 10_000 },
    );
    await sleep(75);
    const rec = getLaneReport().find((r) => r.name === 'test.persist')!;
    expect(rec.state).toBe('cooling-down');
    handle.stop();
    // Once cooling down, ticks stop running the task — tick count must be
    // close to the failure threshold, not proportional to elapsed time.
    expect(ticks).toBeLessThan(5);
  });

  it('times out wedged ticks, records failures, and keeps ticking', async () => {
    let ticks = 0;
    const handle = laneInterval(
      'test.hung',
      10,
      () => {
        ticks++;
        // Every tick parks forever — a wedged DB lock or a network call
        // with no timeout.
        return new Promise<void>(() => {});
      },
      { tickTimeoutMs: 40, failureThreshold: 5 },
    );
    await sleep(140);
    const rec = getLaneReport().find((r) => r.name === 'test.hung')!;
    handle.stop();
    // Each wedged generation timed out (~40ms) and was abandoned, so the
    // lane kept starting new ticks instead of dying on the first hang.
    expect(ticks).toBeGreaterThanOrEqual(2);
    expect(rec.timedOutTicks).toBeGreaterThanOrEqual(2);
    expect(rec.totalFailures).toBe(rec.timedOutTicks);
    expect(rec.lastError).toContain('tickTimeoutMs');
    // The failures degrade the lane through the normal counting path.
    expect(rec.consecutiveFailures).toBe(rec.timedOutTicks);
    expect(rec.state).toBe('degraded');
  });

  it('resumes normal accounting after a wedged generation is abandoned', async () => {
    let ticks = 0;
    let releaseHung: (() => void) | null = null;
    const handle = laneInterval(
      'test.hungrecover',
      10,
      () => {
        ticks++;
        if (ticks === 1) {
          return new Promise<void>((r) => {
            releaseHung = r;
          });
        }
      },
      { tickTimeoutMs: 40 },
    );
    await sleep(140);
    const rec = getLaneReport().find((r) => r.name === 'test.hungrecover')!;
    handle.stop();
    releaseHung!();
    expect(rec.timedOutTicks).toBe(1);
    expect(rec.totalFailures).toBe(1);
    // Subsequent ticks ran again once the wedged generation was abandoned,
    // and their successes healed the lane through the normal path.
    expect(ticks).toBeGreaterThanOrEqual(3);
    expect(rec.successes).toBeGreaterThanOrEqual(2);
    expect(rec.consecutiveFailures).toBe(0);
    expect(rec.state).toBe('healthy');
  });

  it('ignores the late resolution of a timed-out generation', async () => {
    let ticks = 0;
    let releaseHung: (() => void) | null = null;
    const handle = laneInterval(
      'test.lateresolve',
      10,
      () => {
        ticks++;
        if (ticks === 1) {
          return new Promise<void>((r) => {
            releaseHung = r;
          });
        }
      },
      { tickTimeoutMs: 40 },
    );
    await sleep(90);
    handle.stop();
    const before = getLaneReport().find((r) => r.name === 'test.lateresolve')!;
    expect(before.timedOutTicks).toBe(1);
    // The wedged promise finally settles after the lane is stopped — its
    // generation was abandoned, so no phantom success may be recorded.
    releaseHung!();
    await sleep(20);
    const after = getLaneReport().find((r) => r.name === 'test.lateresolve')!;
    expect(after.successes).toBe(before.successes);
    expect(after.totalFailures).toBe(before.totalFailures);
    expect(after.consecutiveFailures).toBe(before.consecutiveFailures);
  });

  it('ignores the late rejection of a timed-out generation', async () => {
    let ticks = 0;
    let rejectHung: ((error: unknown) => void) | null = null;
    const handle = laneInterval(
      'test.latereject',
      10,
      () => {
        ticks++;
        if (ticks === 1) {
          return new Promise<void>((_r, reject) => {
            rejectHung = reject;
          });
        }
      },
      { tickTimeoutMs: 40 },
    );
    await sleep(90);
    handle.stop();
    const before = getLaneReport().find((r) => r.name === 'test.latereject')!;
    expect(before.timedOutTicks).toBe(1);
    // A late rejection must neither record a phantom failure nor become an
    // unhandled rejection — the abandoned promise still carries a handler.
    rejectHung!(new Error('wedged work finally gave up'));
    await sleep(20);
    const after = getLaneReport().find((r) => r.name === 'test.latereject')!;
    expect(after.totalFailures).toBe(before.totalFailures);
    expect(after.successes).toBe(before.successes);
  });

  it('does not fire the tick timeout for fast ticks', async () => {
    let ticks = 0;
    const handle = laneInterval(
      'test.fast',
      10,
      async () => {
        ticks++;
        await sleep(5);
      },
      { tickTimeoutMs: 60 },
    );
    // Long enough for many ticks and well past one tickTimeoutMs window —
    // a spurious timeout would surface as a failure here.
    await sleep(170);
    const rec = getLaneReport().find((r) => r.name === 'test.fast')!;
    handle.stop();
    expect(ticks).toBeGreaterThanOrEqual(5);
    expect(rec.timedOutTicks).toBe(0);
    expect(rec.totalFailures).toBe(0);
    expect(rec.state).toBe('healthy');
  });
});

describe('laneRun', () => {
  it('never produces an unhandled rejection for a failing promise', async () => {
    laneRun('test.float', async () => {
      throw new Error('floating failure');
    });
    await sleep(10);
    expect(getLaneReport().find((r) => r.name === 'test.float')!.totalFailures).toBe(1);
  });

  it('retries with backoff and succeeds', async () => {
    let attempts = 0;
    laneRun(
      'test.retry',
      async () => {
        attempts++;
        if (attempts < 3) throw new Error('not yet');
      },
      { retries: 3, retryDelayMs: 5 },
    );
    await sleep(120);
    expect(attempts).toBe(3);
    expect(getLaneReport().find((r) => r.name === 'test.retry')!.state).toBe('healthy');
  });
});

describe('getLaneSummary', () => {
  it('counts lane states', async () => {
    await runContained('sum.ok', () => 1);
    await runContained('sum.bad', () => {
      throw new Error('x');
    });
    const summary = getLaneSummary();
    expect(summary.total).toBe(2);
    expect(summary.healthy).toBe(1);
    expect(summary.degraded).toBe(1);
  });
});
