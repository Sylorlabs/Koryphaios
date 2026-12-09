import { describe, expect, it, vi } from 'vitest';
import { createVoiceTap } from './voice-tap';

class FakeAnalyser {
  fftSize = 0;
  smoothingTimeConstant = 0;
  connect = vi.fn();
  disconnect = vi.fn();
}

class FakeGain {
  gain = { value: 1 };
  connect = vi.fn();
  disconnect = vi.fn();
}

class FakeContext {
  analysers: FakeAnalyser[] = [];
  sources: Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
  gains: FakeGain[] = [];
  destination = {} as AudioDestinationNode;
  createAnalyser() {
    const analyser = new FakeAnalyser();
    this.analysers.push(analyser);
    return analyser;
  }
  createGain() {
    const gain = new FakeGain();
    this.gains.push(gain);
    return gain;
  }
  createMediaStreamSource() {
    const source = { connect: vi.fn(), disconnect: vi.fn() };
    this.sources.push(source);
    return source;
  }
}

function fakeStream() {
  return { getTracks: () => [] } as unknown as MediaStream;
}

describe('createVoiceTap', () => {
  it('resumes a suspended context so the analyser reads live audio, not silence', () => {
    const context = Object.assign(new FakeContext(), {
      state: 'suspended',
      resume: vi.fn(() => Promise.resolve()),
    });
    createVoiceTap(fakeStream(), context as unknown as AudioContext);
    expect(context.resume).toHaveBeenCalledTimes(1);
  });

  it('leaves a running context alone', () => {
    const context = Object.assign(new FakeContext(), {
      state: 'running',
      resume: vi.fn(() => Promise.resolve()),
    });
    createVoiceTap(fakeStream(), context as unknown as AudioContext);
    expect(context.resume).not.toHaveBeenCalled();
  });

  it('taps a stream on a window sized for speech and keeps it on a muted path to the destination', () => {
    const context = new FakeContext();
    const result = createVoiceTap(fakeStream(), context as unknown as AudioContext);

    expect(result).not.toBeNull();
    expect(result?.context).toBe(context as unknown as AudioContext);
    expect(result?.tap.analyser.fftSize).toBe(1024);
    // Smoothing is kept low so a syllable shows up instead of a flat average.
    expect(result?.tap.analyser.smoothingTimeConstant).toBeLessThan(0.5);
    expect(context.sources[0].connect).toHaveBeenCalledWith(context.analysers[0]);
    // WebKit renders only what reaches the destination, so a leaf analyser
    // reads silence and the waveform sits flat. It feeds a zero-gain node
    // instead: rendered everywhere, audible nowhere.
    expect(context.analysers[0].connect).toHaveBeenCalledWith(context.gains[0]);
    expect(context.gains[0].gain.value).toBe(0);
    expect(context.gains[0].connect).toHaveBeenCalledWith(context.destination);
  });

  it('releases every node so the waveform cannot read a dead tap', () => {
    const context = new FakeContext();
    const result = createVoiceTap(fakeStream(), context as unknown as AudioContext);
    result?.tap.release();
    expect(context.sources[0].disconnect).toHaveBeenCalled();
    expect(context.analysers[0].disconnect).toHaveBeenCalled();
    expect(context.gains[0].disconnect).toHaveBeenCalled();
  });

  it('returns null when the runtime has no Web Audio, rather than throwing', () => {
    const original = globalThis.AudioContext;
    // @ts-expect-error deliberately removing the global for this case
    delete globalThis.AudioContext;
    try {
      expect(createVoiceTap(fakeStream())).toBeNull();
    } finally {
      globalThis.AudioContext = original;
    }
  });

  it('returns null when the graph rejects the source', () => {
    const context = {
      createAnalyser: () => new FakeAnalyser(),
      createGain: () => new FakeGain(),
      createMediaStreamSource: () => {
        throw new Error('no source');
      },
    } as unknown as AudioContext;
    expect(createVoiceTap(fakeStream(), context)).toBeNull();
  });
});
