import {
  COMPUTE_NODE_DEFAULT_RESERVE_CPUS,
  COMPUTE_NODE_DEFAULT_RESERVE_RAM_MB,
  type NodeCapacity,
  type ResourceAmount,
} from '@koryphaios/shared';

export type AllocationRejection = {
  ok: false;
  reason: 'insufficient_capacity' | 'invalid_request';
  error: string;
  available: ResourceAmount;
  requested: ResourceAmount;
  capacity: NodeCapacity;
};

export type AllocationResult = { ok: true; capacity: NodeCapacity } | AllocationRejection;

function clampInt(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * Host resource ledger. `available` is always total - reserved safety floor -
 * allocated, so a request can never consume the host's own working headroom.
 */
export class ResourceLedger {
  private readonly total: ResourceAmount;
  private readonly reserved: ResourceAmount;
  private allocated: ResourceAmount = { cpus: 0, ram_mb: 0 };

  constructor(input: {
    totalCpus: number;
    totalRamMb: number;
    reservedCpus?: number;
    reservedRamMb?: number;
  }) {
    this.total = {
      cpus: Math.max(1, Math.floor(input.totalCpus)),
      ram_mb: Math.max(256, Math.floor(input.totalRamMb)),
    };
    this.reserved = {
      cpus: Math.max(0, Math.floor(input.reservedCpus ?? COMPUTE_NODE_DEFAULT_RESERVE_CPUS)),
      ram_mb: Math.max(0, Math.floor(input.reservedRamMb ?? COMPUTE_NODE_DEFAULT_RESERVE_RAM_MB)),
    };
  }

  capacity(): NodeCapacity {
    const available = {
      cpus: Math.max(0, this.total.cpus - this.reserved.cpus - this.allocated.cpus),
      ram_mb: Math.max(0, this.total.ram_mb - this.reserved.ram_mb - this.allocated.ram_mb),
    };
    return {
      total: { ...this.total },
      reserved: { ...this.reserved },
      allocated: { ...this.allocated },
      available,
    };
  }

  allocate(cpus: number, ramMb: number): AllocationResult {
    if (
      !Number.isFinite(cpus) ||
      !Number.isFinite(ramMb) ||
      cpus <= 0 ||
      ramMb <= 0 ||
      !Number.isInteger(cpus) ||
      !Number.isInteger(ramMb)
    ) {
      return {
        ok: false,
        reason: 'invalid_request',
        error: 'CPU count and RAM must be positive whole numbers',
        requested: { cpus, ram_mb: ramMb },
        available: this.capacity().available,
        capacity: this.capacity(),
      };
    }
    const capacity = this.capacity();
    if (cpus > capacity.available.cpus || ramMb > capacity.available.ram_mb) {
      const parts: string[] = [];
      if (cpus > capacity.available.cpus)
        parts.push(`requested ${cpus} CPUs but only ${capacity.available.cpus} are available`);
      if (ramMb > capacity.available.ram_mb)
        parts.push(
          `requested ${ramMb} MB RAM but only ${capacity.available.ram_mb} MB are available`,
        );
      return {
        ok: false,
        reason: 'insufficient_capacity',
        error: `Host capacity refused: ${parts.join('; ')} (host reserve is ${this.reserved.cpus} CPUs / ${this.reserved.ram_mb} MB)`,
        requested: { cpus, ram_mb: ramMb },
        available: capacity.available,
        capacity,
      };
    }
    this.allocated = {
      cpus: this.allocated.cpus + cpus,
      ram_mb: this.allocated.ram_mb + ramMb,
    };
    return { ok: true, capacity: this.capacity() };
  }

  release(cpus: number, ramMb: number): void {
    this.allocated = {
      cpus: Math.max(0, this.allocated.cpus - clampInt(cpus)),
      ram_mb: Math.max(0, this.allocated.ram_mb - clampInt(ramMb)),
    };
  }
}
