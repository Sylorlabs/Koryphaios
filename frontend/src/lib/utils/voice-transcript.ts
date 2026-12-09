// Stitching helpers for incremental (streaming) dictation.
//
// The live transcriber works on a sliding window rather than the whole capture,
// so consecutive passes overlap and re-hear the words in that overlap. These
// helpers keep the joined transcript from repeating those words, and cut the
// window out of the captured blocks.

/** Split text into words, ignoring whitespace-only fragments. */
export function transcriptWords(text: string): string[] {
  return text
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
}

function comparable(word: string): string {
  return word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * Append the newest piece of transcript to the text already committed.
 *
 * The longest run of words the two share at the seam is counted once, so the
 * overlap a sliding window re-transcribes does not duplicate words. Matching
 * ignores case and punctuation, because two passes rarely punctuate a seam the
 * same way.
 */
export function mergeTranscript(committed: string, piece: string): string {
  const left = transcriptWords(committed);
  const right = transcriptWords(piece);
  if (!left.length) return right.join(' ');
  if (!right.length) return left.join(' ');
  const largest = Math.min(left.length, right.length);
  for (let size = largest; size > 0; size -= 1) {
    let shared = true;
    for (let index = 0; index < size; index += 1) {
      if (comparable(left[left.length - size + index]) !== comparable(right[index])) {
        shared = false;
        break;
      }
    }
    if (shared) return [...left, ...right.slice(size)].join(' ');
  }
  return [...left, ...right].join(' ');
}

/** Drop the first `fromFrame` samples and keep the rest as one contiguous block. */
export function sliceAudioChunks(chunks: Float32Array[], fromFrame: number): Float32Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const start = Math.max(0, Math.min(Math.round(fromFrame), total));
  const output = new Float32Array(total - start);
  let offset = 0;
  let written = 0;
  for (const chunk of chunks) {
    const chunkStart = offset;
    offset += chunk.length;
    if (offset <= start) continue;
    const skip = Math.max(0, start - chunkStart);
    output.set(chunk.subarray(skip), written);
    written += chunk.length - skip;
  }
  return output;
}

export interface SegmentActivity {
  /** Any window of the segment is loud enough to be speech. */
  hasSpeech: boolean;
  /** Quiet audio at the end of the segment, i.e. how long the speaker has paused. */
  trailingSilenceMs: number;
}

const ACTIVITY_WINDOW_MS = 100;
/**
 * A level no room reaches, so signal this strong is speech whatever its shape.
 * Deliberately conservative: this is the "someone is plainly talking" line, not
 * the "is there any sound at all" line, and it is what lets compressed or
 * uniform speech qualify without any rhythm to measure.
 */
const SPEECH_LOUD_RMS = 0.02;
/**
 * Quiet speech still has to clear a quiet room. 0.001 RMS is about -60 dBFS,
 * which a working microphone on a silent desk sits under.
 */
const SPEECH_AUDIBLE_RMS = 0.001;
/**
 * Syllable rhythm: the loudest window against the segment's own quietest one.
 * A voice swings between vowels and consonants by several times, while a room
 * sits near one level however loud it is. This is what lets a quiet microphone
 * be read at all, and what stops a steady room from being mistaken for speech.
 * The quietest window is used rather than a percentile because a short
 * utterance has only a couple of genuinely quiet windows to measure.
 */
const SPEECH_MODULATION_RATIO = 3;
/** A window is a pause when it is far below the loudest part of the segment. */
const SPEECH_RELATIVE_RMS = 0.18;

/**
 * Where the speaker has paused, and whether anyone spoke at all.
 *
 * The activity thresholds adapt to this speaker's own microphone instead of
 * assuming one input gain. An absolute floor cannot work here: a quiet room and
 * a quiet voice overlap in level, so a fixed threshold either silences a quiet
 * speaker (the reported "no speech detected" for audio that was captured) or
 * hands a room's noise to the model. Level and level-shape together separate
 * them: speech is loud enough to be audible and swings like syllables, while a
 * room is one or the other but not both.
 *
 * A pause is still relative to the loudest window, so the phrase boundary lands
 * where this speaker stops rather than at a fixed volume.
 */
export function analyzeSegmentActivity(samples: Float32Array, sampleRate: number): SegmentActivity {
  const windowSize = Math.max(1, Math.floor((sampleRate * ACTIVITY_WINDOW_MS) / 1000));
  const levels: number[] = [];
  for (let start = 0; start + windowSize <= samples.length; start += windowSize) {
    let sum = 0;
    for (let index = start; index < start + windowSize; index += 1) {
      sum += samples[index] * samples[index];
    }
    levels.push(Math.sqrt(sum / windowSize));
  }
  if (levels.length === 0) {
    if (samples.length === 0) return { hasSpeech: false, trailingSilenceMs: 0 };
    // Shorter than one window: judge the whole clip rather than call it silence.
    let sum = 0;
    for (let index = 0; index < samples.length; index += 1) sum += samples[index] * samples[index];
    levels.push(Math.sqrt(sum / samples.length));
  }
  const loudest = levels.reduce((max, level) => Math.max(max, level), 0);
  const quietest = levels.reduce((min, level) => Math.min(min, level), Number.POSITIVE_INFINITY);
  const hasSpeech =
    loudest >= SPEECH_LOUD_RMS ||
    (loudest >= SPEECH_AUDIBLE_RMS && loudest >= quietest * SPEECH_MODULATION_RATIO);
  if (!hasSpeech)
    return { hasSpeech: false, trailingSilenceMs: levels.length * ACTIVITY_WINDOW_MS };
  const threshold = Math.max(SPEECH_AUDIBLE_RMS, loudest * SPEECH_RELATIVE_RMS);
  let quiet = 0;
  for (let index = levels.length - 1; index >= 0 && levels[index] < threshold; index -= 1) quiet += 1;
  return { hasSpeech: true, trailingSilenceMs: quiet * ACTIVITY_WINDOW_MS };
}

/**
 * Exact digital silence. A working microphone always carries some noise, so this
 * means the system handed the app an empty stream, typically because it refused
 * microphone access without failing the request.
 */
export function isDigitalSilence(samples: Float32Array): boolean {
  return samples.every((sample) => Math.abs(sample) < 1e-6);
}
