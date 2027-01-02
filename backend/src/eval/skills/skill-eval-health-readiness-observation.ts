// A bounded observation scope for one coalesced, authenticated UI health build.
// It never becomes an execution-admission cache or a process-global host cache.
const MAX_OBSERVATION_AGE_MS = 30_000;

export type HealthReadinessProbe = () => readonly string[];

export interface HealthReadinessObservationScope {
  readonly uses: number;
  observe(probe: HealthReadinessProbe): readonly string[];
}

export function createHealthReadinessObservationScope(
  now: () => number = Date.now,
): HealthReadinessObservationScope {
  const observed = new Map<
    HealthReadinessProbe,
    { startedAt: number; blockers: readonly string[] }
  >();
  let uses = 0;
  return {
    get uses() {
      return uses;
    },
    observe(probe) {
      uses++;
      const startedAt = now();
      const previous = observed.get(probe);
      if (
        previous &&
        startedAt >= previous.startedAt &&
        startedAt - previous.startedAt < MAX_OBSERVATION_AGE_MS
      ) {
        return previous.blockers;
      }

      // A failed or expired observation cannot supply old readiness later.
      // Retain the original raw strings; the contract layer still owns its
      // existing filtering, deduplication and sorting.
      observed.delete(probe);
      const blockers = probe();
      if (!Array.isArray(blockers)) throw new Error('Invalid health readiness observation');
      const captured = Object.freeze([...blockers]);
      observed.set(probe, { startedAt, blockers: captured });
      return captured;
    },
  };
}
