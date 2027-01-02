/**
 * A live microphone tap for the composer waveform.
 *
 * Recording already needs an AudioContext for the local PCM path, so the tap
 * is created from the same graph where one exists. It is deliberately separate
 * from transcription: a provider that owns the microphone itself (system speech
 * recognition) has no stream to tap, and callers pass `null` there rather than
 * showing a waveform driven by nothing.
 */

export interface VoiceTap {
  analyser: AnalyserNode;
  /** Tear the tap down. The owning recorder's stream and context are not closed. */
  release: () => void;
}

/** Window length for the waveform. 1024 gives ~21ms at 48kHz, which reads as
 *  speech rather than as individual samples. */
const FFT_SIZE = 1024;

/**
 * Attach an analyser to a stream, reusing `context` when the caller already has
 * one. Returns null when the platform has no Web Audio support, so the caller
 * can record without a waveform instead of failing the recording.
 */
export function createVoiceTap(
  stream: MediaStream,
  context?: AudioContext,
): { tap: VoiceTap; context: AudioContext } | null {
  // A supplied context is already proven to work, so it is used as-is even
  // where the global constructor is absent.
  if (!context) {
    const AudioCtor =
      globalThis.AudioContext ??
      (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) return null;
    context = new AudioCtor();
  }
  const ctx = context;
  // WebKit (the desktop shell's webview) starts a freshly created context
  // suspended, and a suspended context's analyser reads pure silence, which the
  // waveform draws as a flat line while the recording itself works. Resume it
  // here so every capture path, not only the one that resumes its own context,
  // gets live levels.
  if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
  try {
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    // Waveforms should react instantly to a syllable; too much smoothing reads
    // as a flat line that lags the speaker.
    analyser.fftSize = FFT_SIZE;
    analyser.smoothingTimeConstant = 0.2;
    source.connect(analyser);
    // Keep the analyser on a path to the destination through a muted gain.
    // WebKit (the desktop shell's webview) renders only what reaches the
    // destination, so a leaf analyser reports pure silence and the waveform
    // sits flat while the recording itself is live. The gain is zero, so this
    // path is inaudible.
    const silentSink = ctx.createGain();
    silentSink.gain.value = 0;
    analyser.connect(silentSink);
    silentSink.connect(ctx.destination);
    return {
      context: ctx,
      tap: {
        analyser,
        release: () => {
          source.disconnect();
          analyser.disconnect();
          silentSink.disconnect();
        },
      },
    };
  } catch {
    return null;
  }
}
