// RedisManager health-check lane wiring.
//
// The periodic ping runs on laneInterval('redis.health-check'): ticks are
// serialized, a rejecting ping is contained and recorded instead of reaching
// the process, and close() stops the lane. The RedisConfig.client seam hands
// the manager a pre-built client so these tests drive the lane without a
// live server (mock.module is avoided — it is process-wide in Bun and cannot
// be undone for later test files).

import { describe, it, expect, afterEach } from 'bun:test';
import type Redis from 'ioredis';
import { closeRedis, getRedisManager } from './client';
import { getLaneReport } from '../runtime/lanes';

class FakeRedisClient {
  pingCalls = 0;
  inFlight = 0;
  maxInFlight = 0;
  failRemaining = 0;
  hangMs = 0;

  async ping(): Promise<'PONG'> {
    this.pingCalls++;
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (this.hangMs > 0) await new Promise((r) => setTimeout(r, this.hangMs));
      if (this.failRemaining > 0) {
        this.failRemaining--;
        throw new Error('redis down');
      }
      return 'PONG';
    } finally {
      this.inFlight--;
    }
  }
}

function laneRecord() {
  return getLaneReport().find((rec) => rec.name === 'redis.health-check');
}

function settle(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function boot(client: FakeRedisClient, healthCheckIntervalMs = 15) {
  const manager = getRedisManager();
  await manager.initialize({
    client: client as unknown as Redis,
    healthCheckIntervalMs,
  });
  return manager;
}

afterEach(async () => {
  await closeRedis();
});

describe('redis health-check lane', () => {
  it('pings on the lane cadence and reports a healthy lane', async () => {
    const fake = new FakeRedisClient();
    const manager = await boot(fake);

    await settle(70);

    expect(fake.pingCalls).toBeGreaterThanOrEqual(2);
    expect(manager.isHealthy()).toBe(true);
    const rec = laneRecord();
    expect(rec?.state).toBe('healthy');
    expect(rec?.successes).toBeGreaterThanOrEqual(1);
  });

  it('a rejecting ping is contained, marks the client down, and the lane recovers', async () => {
    const fake = new FakeRedisClient();
    const manager = await boot(fake);
    await settle(40);
    const callsBefore = fake.pingCalls;

    fake.failRemaining = 1000;
    await settle(60);

    // The tick's own catch still flips isConnected, then rethrows so the lane
    // records the failed duty — and the lane kept ticking meanwhile.
    expect(manager.isHealthy()).toBe(false);
    expect(laneRecord()?.totalFailures).toBeGreaterThanOrEqual(1);
    expect(fake.pingCalls).toBeGreaterThan(callsBefore);

    fake.failRemaining = 0;
    await settle(60);
    expect(laneRecord()?.state).toBe('healthy');
    expect(laneRecord()?.successes).toBeGreaterThanOrEqual(2);
  });

  it('a hung ping never overlaps the next tick', async () => {
    const fake = new FakeRedisClient();
    fake.hangMs = 60;
    await boot(fake, 15);

    await settle(220);

    // Ticks land ~every 60ms (one ping at a time), not every 15ms — the lane
    // serializes ticks instead of piling pings on top of each other.
    expect(fake.maxInFlight).toBe(1);
    expect(fake.pingCalls).toBeGreaterThanOrEqual(2);
  });

  it('close() stops the lane and ends the pings', async () => {
    const fake = new FakeRedisClient();
    await boot(fake);
    await settle(40);

    await closeRedis();

    expect(laneRecord()?.state).toBe('stopped');
    const calls = fake.pingCalls;
    await settle(50);
    expect(fake.pingCalls).toBe(calls);
  });
});
