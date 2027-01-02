import { AsyncLocalStorage } from 'node:async_hooks';
import { writeSync } from 'node:fs';

// Diagnostic branch only. No environment switch or production registration.
// At most 32 begin/end pairs, partitioned so common phases cannot exhaust
// the budget for a later child-process category.
// Prior media phases retain aggregate counts but no repeated marker pairs.
const PAIRS = {
  'catalog-list': 1,
  'health-key': 1,
  'ledger-load': 1,
  'scorer-setup': 1,
  score: 1,
  'registry-resolve': 1,
  'registry-load': 1,
  'registry-exports': 1,
  'registry-match': 1,
  'registry-readiness': 1,
  'audio-media-version': 0,
  'audio-filters': 0,
  'audio-encoders': 0,
  'video-media-version': 0,
  'video-filters': 0,
  'video-encoders': 0,
  'video-aux-version': 0,
  'speech-version': 0,
  'speech-media-version': 0,
  'speech-runtime-import': 0,
  'shared-speech-generate': 0,
  'shared-speech-decode': 0,
  'registry-readiness-get': 2,
  'registry-readiness-call': 2,
  'container-image-inspect': 4,
  'container-client-version': 2,
  'language-version-process': 6,
  'language-package-process': 3,
  'language-dependency-stat': 1,
} as const;
type Phase = keyof typeof PAIRS;
const PHASES = Object.keys(PAIRS) as Phase[];

interface PhaseCounts {
  started: number;
  returned: number;
  threw: number;
  totalMs: number;
  maxMs: number;
  omittedMarkers: number;
}

interface Observation {
  closed: boolean;
  sinkFailed: boolean;
  phases: Map<Phase, PhaseCounts>;
}

const current = new AsyncLocalStorage<Observation>();

// Only fixed labels, closed outcomes and numeric counters enter this sink.
// Small synchronous writes attempt to preserve begin markers before blocking
// native calls. A missing/partial write is not proof that a call ran or ended.
function emit(observation: Observation, line: string): void {
  if (observation.sinkFailed) return;
  try {
    const message = `KORY_HEALTH_PHASE_V1 ${line}\n`;
    if (writeSync(2, message) !== Buffer.byteLength(message)) observation.sinkFailed = true;
  } catch {
    observation.sinkFailed = true;
  }
}

function counts(): PhaseCounts {
  return {
    started: 0,
    returned: 0,
    threw: 0,
    totalMs: 0,
    maxMs: 0,
    omittedMarkers: 0,
  };
}

export function observeHealthPhase<T>(phase: Phase, operation: () => T): T {
  const observation = current.getStore();
  if (!observation || observation.closed) return operation();
  let row = observation.phases.get(phase);
  if (!row) {
    row = counts();
    observation.phases.set(phase, row);
  }
  const index = ++row.started;
  const marked = index <= PAIRS[phase];
  if (marked) emit(observation, `begin ${phase} ${index}`);
  else row.omittedMarkers += 2;
  const start = performance.now();
  let returned = false;
  try {
    const value = operation();
    returned = true;
    return value;
  } finally {
    const elapsed = Math.max(0, Math.round(performance.now() - start));
    row.totalMs += elapsed;
    row.maxMs = Math.max(row.maxMs, elapsed);
    if (returned) row.returned++;
    else row.threw++;
    if (marked)
      emit(observation, `end ${phase} ${index} ${returned ? 'returned' : 'threw'} ${elapsed}`);
  }
}

// The sole actual caller is the existing coalescing test. This does not wrap
// the health promises under test; its own callback settles normally or throws.
export async function withHealthPhaseDiagnostics(operation: () => Promise<void>): Promise<void> {
  const observation: Observation = { closed: false, sinkFailed: false, phases: new Map() };
  emit(observation, 'scope-begin');
  try {
    await current.run(observation, operation);
  } finally {
    observation.closed = true;
    for (const phase of PHASES) {
      const row = observation.phases.get(phase) ?? counts();
      emit(
        observation,
        `summary ${phase} ${row.started} ${row.returned} ${row.threw} ${row.totalMs} ${row.maxMs} ${row.omittedMarkers}`,
      );
    }
    // A settled callback is not a test-success or native completion witness.
    emit(observation, 'scope-settled');
  }
}
