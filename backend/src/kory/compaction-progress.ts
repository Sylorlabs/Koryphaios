// Measured, monotonic compaction progress.
//
// The old emission used hardcoded phase values (10 preparing, 30 summarizing,
// 35 chunking notice, 60 merging, 75 validating, 90 committing, 100 done).
// The summarizer call is where almost all the time goes, and nothing was
// emitted while it ran, so the bar sat at 30 for the whole call and then
// jumped 30 -> 75 -> 90 -> 100 in three steps. It also showed 30% the
// instant summarizing began, before any measured work had happened.
//
// New model: each stage owns a band of the 0..100 range. Inside the
// summarizing band, the position is measured from output characters actually
// streamed by the summarizer, relative to an expected output size derived
// from the input size and bounded. A silent-gap eased estimate keeps the bar
// moving when a provider streams in bursts or emits no deltas at all, but it
// can never cross the next stage boundary, and 100 is reserved for the
// terminal complete event. Every step is clamped: never decreases, never
// rises by more than MAX_STEP per emission.

/** Hard cap on how far one emission may move the reported value. */
export const COMPACTION_PROGRESS_MAX_STEP = 4;

/** Highest value reportable before terminal completion. */
export const COMPACTION_PROGRESS_CEILING = 97;

const PREPARING_BAND: [number, number] = [0, 10];
const SUMMARIZING_BAND: [number, number] = [10, 72];
const VALIDATING_BAND: [number, number] = [72, 82];
const COMMITTING_BAND: [number, number] = [82, 95];

function clamp(value: number, low: number, high: number): number {
  if (!Number.isFinite(value)) return low;
  return Math.min(high, Math.max(low, value));
}

/**
 * Expected summarizer output size for a given input. A compaction checkpoint
 * is roughly fixed size relative to a large input, so estimate a fraction of
 * the input with sane bounds: never below 1,200 tokens and never above the
 * 8,192 token summarizer cap the compaction call itself uses.
 */
export function expectedCompactionOutputTokens(sourceTokens: number): number {
  const input = Math.max(1, Math.floor(sourceTokens) || 1);
  return clamp(Math.ceil(input * 0.08), 1_200, 8_192);
}

/**
 * Position within one summarizing call, as a ratio in [0, 1].
 *
 * Combines the measured fraction of expected output already streamed with
 * an eased silent-gap estimate: if the provider has been quiet, the estimate
 * creeps asymptotically toward 92% of the call (never the end of it, since
 * trailing tokens and the usage receipt are still outstanding). The better
 * of the two signals wins; once measured output passes the expectation the
 * ratio saturates at 1.
 */
export function summarizerCallProgress(
  outputCharsSoFar: number,
  expectedTokens: number,
  elapsedMs: number,
): number {
  const chars = Math.max(0, outputCharsSoFar || 0);
  const expectedChars = Math.max(1, (expectedTokens || 1) * 4);
  const measured = clamp(chars / expectedChars, 0, 1);
  const elapsed = Math.max(0, elapsedMs || 0);
  // Eased time estimate with a 25 s time constant, capped well short of done.
  const estimated = 0.92 * (1 - Math.exp(-elapsed / 25_000));
  return clamp(Math.max(measured, estimated), 0, 1);
}

/** Map a stage band and a 0..1 in-stage ratio to a clamped 0..100 value. */
export function bandProgress(band: [number, number], ratio: number): number {
  const [low, high] = band;
  return Math.round(low + clamp(ratio, 0, 1) * (high - low));
}

export const COMPACTION_STAGE_BANDS = {
  preparing: PREPARING_BAND,
  summarizing: SUMMARIZING_BAND,
  validating: VALIDATING_BAND,
  committing: COMMITTING_BAND,
} as const;

/**
 * Advance a reported progress value toward a target: monotonic (never
 * decreases), moves at most `maxStep` points, and never reaches 100 unless
 * `terminal` is true. This is the steady-growth guarantee the UI relies on.
 */
export function advanceCompactionProgress(
  current: number,
  target: number,
  maxStep: number = COMPACTION_PROGRESS_MAX_STEP,
  terminal = false,
): number {
  const safeCurrent = clamp(Math.round(current || 0), 0, COMPACTION_PROGRESS_CEILING);
  if (terminal) return 100;
  const wanted = clamp(Math.round(target || 0), safeCurrent, COMPACTION_PROGRESS_CEILING);
  const step = Math.max(0, maxStep);
  return Math.min(wanted, safeCurrent + step);
}

/** Stateful reporter for one summarizing phase across one or more calls. */
export class CompactionProgressTracker {
  private current = 0;

  constructor(
    private readonly band: [number, number] = SUMMARIZING_BAND,
    private readonly maxStep: number = COMPACTION_PROGRESS_MAX_STEP,
  ) {}

  get value(): number {
    return this.current;
  }

  /** Report measured in-call progress (0..1 through this tracker's band). */
  reportRatio(ratio: number): number {
    this.current = advanceCompactionProgress(
      this.current,
      bandProgress(this.band, ratio),
      this.maxStep,
    );
    return this.current;
  }

  /** Report reaching the end of this tracker's band (a call finished). */
  reachBandEnd(): number {
    return this.reportRatio(1);
  }

  /** Move toward an absolute target in a later band, still step-capped. */
  reportAbsolute(target: number): number {
    this.current = advanceCompactionProgress(this.current, target, this.maxStep);
    return this.current;
  }
}
