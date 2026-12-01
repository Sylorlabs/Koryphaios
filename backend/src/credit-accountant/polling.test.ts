import { afterEach, describe, expect, test } from 'bun:test';
import { getLaneReport, resetLanesForTesting } from '../runtime/lanes';
import { startCreditPolling, stopCreditPolling } from './polling';

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

describe('credit polling lane', () => {
  afterEach(() => {
    stopCreditPolling();
    resetLanesForTesting();
  });

  test('polls through the credit-accountant.poll lane and stops cleanly', async () => {
    // No keys configured: the immediate pass resolves without any fetch, so
    // the lane records one successful run without network or DB access.
    startCreditPolling({});
    await sleep(20);
    const rec = getLaneReport().find((r) => r.name === 'credit-accountant.poll');
    expect(rec).toBeDefined();
    expect(rec!.successes).toBeGreaterThanOrEqual(1);
    expect(rec!.totalFailures).toBe(0);

    stopCreditPolling();
    // getLaneReport returns snapshots — re-query for the post-stop state.
    const stopped = getLaneReport().find((r) => r.name === 'credit-accountant.poll');
    expect(stopped!.state).toBe('stopped');
  });

  test('start is idempotent and stop is safe without start', () => {
    startCreditPolling({});
    startCreditPolling({}); // second call must not arm a second timer
    stopCreditPolling();
    stopCreditPolling(); // stopping twice is a no-op
  });
});
