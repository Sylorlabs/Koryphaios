export const OUTPUT_LOOP_REPETITION_THRESHOLD = 10;
export const MAX_OUTPUT_LOOP_UNIT_CHARS = 4096;

export interface OutputLoopDetection {
  repetitions: number;
  /** Character length only: generated text is never copied into logs. */
  unitLength: number;
}

export class OutputLoopStop extends Error {
  constructor() {
    super('Stopped due to looping.');
    this.name = 'OutputLoopStop';
  }
}

const WINDOW_CHARS = MAX_OUTPUT_LOOP_UNIT_CHARS * OUTPUT_LOOP_REPETITION_THRESHOLD;
/** A token and its separator take two characters, which bounds the phrase size in the window. */
const MAX_PHRASE_TOKENS = Math.floor(WINDOW_CHARS / 2 / OUTPUT_LOOP_REPETITION_THRESHOLD);

function isWhitespace(code: number): boolean {
  if (code < 128) return code === 32 || (code >= 9 && code <= 13);
  return /\s/.test(String.fromCharCode(code));
}

/**
 * Incrementally detects an exact token or phrase repeated ten times.
 *
 * This runs on the server's only thread for every streamed character, so it must
 * never rescan the window. For each phrase size it keeps how many trailing tokens
 * equal the token one phrase earlier; ten repetitions is a run of nine phrases.
 */
export class OutputLoopDetector {
  /** Completed tokens still inside the window. */
  private tokens: string[] = [];
  private offsets: number[] = [];
  private readonly runs = new Int32Array(MAX_PHRASE_TOKENS + 1);
  /** Phrase sizes that the token being streamed could complete. */
  private candidates: number[] = [];
  private current = '';
  private currentOffset = -1;
  private length = 0;
  private detection: OutputLoopDetection | null = null;

  push(chunk: string): { accepted: number; detection: OutputLoopDetection | null } {
    if (this.detection) return { accepted: 0, detection: this.detection };
    for (let index = 0; index < chunk.length; index++) {
      const offset = this.length++;
      if (isWhitespace(chunk.charCodeAt(index))) {
        if (this.currentOffset >= 0) this.completeToken();
        continue;
      }
      if (this.currentOffset < 0) this.currentOffset = offset;
      // A longer token cannot fit ten times in the window; stop growing it.
      if (this.current.length <= MAX_OUTPUT_LOOP_UNIT_CHARS) this.current += chunk[index]!;
      const detection = this.detectCurrent();
      if (detection) {
        this.detection = detection;
        return { accepted: index + 1, detection };
      }
    }
    return { accepted: chunk.length, detection: null };
  }

  finish(): OutputLoopDetection | null {
    return this.detection;
  }

  /** `candidates` is ascending, so the shortest repeated phrase wins. */
  private detectCurrent(): OutputLoopDetection | null {
    const count = this.tokens.length;
    for (const size of this.candidates) {
      if (this.tokens[count - size] !== this.current) continue;
      const start = count + 1 - size * OUTPUT_LOOP_REPETITION_THRESHOLD;
      const first = this.offsets[start]!;
      if (first < this.length - WINDOW_CHARS) continue;
      const next = start + size < count ? this.offsets[start + size]! : this.currentOffset;
      return { unitLength: next - first, repetitions: OUTPUT_LOOP_REPETITION_THRESHOLD };
    }
    return null;
  }

  private completeToken(): void {
    const token = this.current;
    const count = this.tokens.length;
    const longest = Math.min(count, MAX_PHRASE_TOKENS);
    for (let size = 1; size <= longest; size++) {
      this.runs[size] = this.tokens[count - size] === token ? this.runs[size]! + 1 : 0;
    }
    this.tokens.push(token);
    this.offsets.push(this.currentOffset);
    this.current = '';
    this.currentOffset = -1;
    this.trim();

    this.candidates = [];
    const next = this.tokens.length + 1;
    const maximum = Math.min(
      Math.floor(next / OUTPUT_LOOP_REPETITION_THRESHOLD),
      MAX_PHRASE_TOKENS,
    );
    for (let size = 1; size <= maximum; size++) {
      if (this.runs[size]! >= size * (OUTPUT_LOOP_REPETITION_THRESHOLD - 1) - 1) {
        this.candidates.push(size);
      }
    }
  }

  /** Drops tokens that left the window, in batches so the cost stays constant per token. */
  private trim(): void {
    const oldest = this.length - WINDOW_CHARS;
    if (this.offsets[0]! >= oldest - WINDOW_CHARS) return;
    const keep = this.offsets.findIndex((offset) => offset >= oldest);
    this.tokens = this.tokens.slice(keep);
    this.offsets = this.offsets.slice(keep);
  }
}

export function detectOutputLoop(text: string): OutputLoopDetection | null {
  const detector = new OutputLoopDetector();
  return detector.push(text).detection ?? detector.finish();
}
