import { describe, expect, it } from 'vitest';
import {
  analyzeSegmentActivity,
  mergeTranscript,
  sliceAudioChunks,
  transcriptWords,
  isDigitalSilence,
} from './voice-transcript';

describe('transcriptWords', () => {
  it('drops surrounding and repeated whitespace', () => {
    expect(transcriptWords('  one   two\nthree ')).toEqual(['one', 'two', 'three']);
  });

  it('returns nothing for an empty transcript', () => {
    expect(transcriptWords('   ')).toEqual([]);
  });
});

describe('mergeTranscript', () => {
  it('returns the first piece unchanged', () => {
    expect(mergeTranscript('', ' hello  world ')).toBe('hello world');
  });

  it('counts words repeated by an overlapping window once', () => {
    expect(mergeTranscript('let us build the widget', 'the widget so it ships')).toBe(
      'let us build the widget so it ships',
    );
  });

  it('matches a seam that differs only in case and punctuation', () => {
    expect(mergeTranscript('Koryphaios is fast,', 'Fast. It streams')).toBe(
      'Koryphaios is fast, It streams',
    );
  });

  it('joins pieces that share no words', () => {
    expect(mergeTranscript('spoken first', 'and then second')).toBe('spoken first and then second');
  });

  it('keeps a repeated single word only once', () => {
    expect(mergeTranscript('really really', 'really good')).toBe('really really good');
  });

  it('ignores an empty piece', () => {
    expect(mergeTranscript('already here', '  ')).toBe('already here');
  });
});

describe('sliceAudioChunks', () => {
  it('returns everything when the window starts at zero', () => {
    const chunks = [new Float32Array([1, 2]), new Float32Array([3])];
    expect(Array.from(sliceAudioChunks(chunks, 0))).toEqual([1, 2, 3]);
  });

  it('starts inside a block', () => {
    const chunks = [new Float32Array([1, 2, 3]), new Float32Array([4, 5])];
    expect(Array.from(sliceAudioChunks(chunks, 4))).toEqual([5]);
  });

  it('clamps a window past the end to an empty buffer', () => {
    expect(sliceAudioChunks([new Float32Array([1, 2])], 9)).toHaveLength(0);
  });
});

describe('analyzeSegmentActivity', () => {
  const rate = 16_000;
  const tone = (seconds: number, amplitude: number) =>
    Float32Array.from(
      { length: Math.floor(seconds * rate) },
      (_, i) => amplitude * Math.sin(i / 8),
    );

  it('treats a silent room as no speech', () => {
    expect(analyzeSegmentActivity(tone(2, 0.001), rate).hasSpeech).toBe(false);
  });

  it('measures the pause after speech relative to the speaker level', () => {
    const samples = new Float32Array([...tone(1.5, 0.2), ...tone(0.8, 0.004)]);
    const result = analyzeSegmentActivity(samples, rate);
    expect(result.hasSpeech).toBe(true);
    expect(result.trailingSilenceMs).toBeGreaterThanOrEqual(700);
    expect(result.trailingSilenceMs).toBeLessThanOrEqual(800);
  });

  it('reports no pause while the speaker is still talking', () => {
    expect(analyzeSegmentActivity(tone(2, 0.2), rate).trailingSilenceMs).toBe(0);
  });

  /** Speech-shaped audio: syllable bursts over a room's own noise floor. */
  const syllables = (seconds: number, level: number, roomNoise = level / 10) => {
    const samples = new Float32Array(Math.floor(seconds * rate));
    const period = Math.floor(0.4 * rate);
    for (let index = 0; index < samples.length; index += 1) {
      const amplitude = index % period < period * 0.6 ? level : roomNoise;
      samples[index] = amplitude * Math.sin(index / 8);
    }
    return samples;
  };

  it('hears quiet speech that sits just above the room', () => {
    // A low input gain. Every level here is far under any "loud" threshold, but
    // the syllables still swing well above the room, and that shape is what
    // speech looks like at any volume.
    expect(analyzeSegmentActivity(syllables(1.2, 0.004), rate).hasSpeech).toBe(true);
  });

  it('still calls a steady room no speech, even above the audible floor', () => {
    // Room noise loud enough to pass a naive level check, with no syllable
    // rhythm. Handing this to the model is how transcripts acquire words nobody
    // said, so level alone must not qualify it.
    expect(analyzeSegmentActivity(tone(2, 0.002), rate).hasSpeech).toBe(false);
  });

  it('counts a plainly loud capture as speech without needing rhythm', () => {
    // Compressed speech, and the constant tone the live-caption tests use, have
    // little peak-to-trough swing. Level alone has to be enough for these.
    expect(analyzeSegmentActivity(tone(1, 0.4), rate).hasSpeech).toBe(true);
  });
});

it('only an empty stream counts as digital silence', () => {
  expect(isDigitalSilence(new Float32Array(100))).toBe(true);
  expect(isDigitalSilence(new Float32Array([0, 0.0004, 0]))).toBe(false);
});
