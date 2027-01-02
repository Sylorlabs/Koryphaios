import { AsyncLocalStorage } from 'node:async_hooks';

// Internal, explicitly scoped diagnostic only. No HTTP/env/config opt-in and
// no project, skill, scenario, blocker, evidence or other original data.
type Phase =
  | 'route-catalog'
  | 'revision-catalog'
  | 'health-key'
  | 'scorer-setup'
  | 'ledger'
  | 'qualification'
  | 'preview'
  | 'contracts'
  | 'readiness'
  | 'route-assembly';

type Stage =
  | 'test-request:start'
  | 'test-request:end'
  | 'route:start'
  | 'route:catalog-end'
  | 'route:health-end'
  | 'route:end'
  | 'health:recent'
  | 'health:coalesced'
  | 'health:score-start'
  | 'health:score-progress'
  | 'health:score-end';

export interface SkillHealthPhaseObservation {
  begin(phase: Phase): number;
  finish(phase: Phase, startedAt: number): void;
  mark(stage: Stage, completed?: number, total?: number): void;
}

const active = new AsyncLocalStorage<SkillHealthPhaseObservation>();

export function currentSkillHealthPhaseObservation(): SkillHealthPhaseObservation | undefined {
  return active.getStore();
}

export async function withSkillHealthPhaseObservation<T>(work: () => Promise<T> | T): Promise<T> {
  const startedAt = performance.now();
  const phases = new Map<Phase, { started: number; finished: number; elapsedMs: number }>();
  function emit(stage: Stage | `phase:${Phase}:first`, completed?: number, total?: number): void {
    // Diagnostics cannot change the actual route's success/failure behavior.
    try {
      console.log(
        '[skill-health-phase] ' +
          JSON.stringify({
            stage,
            elapsedMs: Math.round(performance.now() - startedAt),
            ...(completed === undefined ? {} : { completed }),
            ...(total === undefined ? {} : { total }),
            phases: Object.fromEntries(
              [...phases].map(([phase, counts]) => [
                phase,
                { ...counts, elapsedMs: Math.round(counts.elapsedMs) },
              ]),
            ),
          }),
      );
    } catch {
      // A lost diagnostic line is not a health or admission decision.
    }
  }
  const observation: SkillHealthPhaseObservation = {
    begin(phase) {
      let counts = phases.get(phase);
      if (!counts) {
        counts = { started: 0, finished: 0, elapsedMs: 0 };
        phases.set(phase, counts);
      }
      counts.started++;
      if (counts.started === 1) emit(`phase:${phase}:first`);
      return performance.now();
    },
    finish(phase, phaseStartedAt) {
      const counts = phases.get(phase);
      if (counts) {
        counts.finished++;
        counts.elapsedMs += performance.now() - phaseStartedAt;
      }
    },
    mark: emit,
  };
  return active.run(observation, async () => {
    observation.mark('test-request:start');
    try {
      return await work();
    } finally {
      observation.mark('test-request:end');
    }
  });
}
