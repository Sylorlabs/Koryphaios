import { describe, expect, it } from 'bun:test';
import { ResourceLedger } from './ledger';

describe('ResourceLedger', () => {
  it('reports total, reserve, allocated and available capacity', () => {
    const ledger = new ResourceLedger({
      totalCpus: 8,
      totalRamMb: 8192,
      reservedCpus: 2,
      reservedRamMb: 2048,
    });
    expect(ledger.capacity()).toEqual({
      total: { cpus: 8, ram_mb: 8192 },
      reserved: { cpus: 2, ram_mb: 2048 },
      allocated: { cpus: 0, ram_mb: 0 },
      available: { cpus: 6, ram_mb: 6144 },
    });
  });

  it('rejects allocations that would cross the host reserve and keeps state unchanged', () => {
    const ledger = new ResourceLedger({
      totalCpus: 8,
      totalRamMb: 8192,
      reservedCpus: 2,
      reservedRamMb: 2048,
    });
    expect(ledger.allocate(4, 4096).ok).toBe(true);
    const rejected = ledger.allocate(3, 1024);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.reason).toBe('insufficient_capacity');
      expect(rejected.available).toEqual({ cpus: 2, ram_mb: 2048 });
    }
    expect(ledger.capacity().allocated).toEqual({ cpus: 4, ram_mb: 4096 });
    expect(ledger.allocate(1, 4096).ok).toBe(false);
    expect(ledger.allocate(0, 1024).ok).toBe(false);
    ledger.release(4, 4096);
    expect(ledger.capacity().available).toEqual({ cpus: 6, ram_mb: 6144 });
  });

  it('never yields negative available capacity when the reserve exceeds the host total', () => {
    const ledger = new ResourceLedger({
      totalCpus: 2,
      totalRamMb: 1024,
      reservedCpus: 4,
      reservedRamMb: 2048,
    });
    expect(ledger.capacity().available).toEqual({ cpus: 0, ram_mb: 0 });
    expect(ledger.allocate(1, 512).ok).toBe(false);
  });
});
