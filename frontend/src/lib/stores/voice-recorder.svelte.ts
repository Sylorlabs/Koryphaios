// Voice-recording state, mirrored out of the composer so a strip above the
// context bar can show the same capture without the composer's own controls.
//
// The composer owns recording; this store only carries what another surface
// needs to render. It retains the analyser reference during transcription so
// the waveform component can freeze its last measured frame before clearing.

export type VoicePhase = 'idle' | 'starting' | 'recording' | 'transcribing';

/** Dictation fills the composer; conductor speech is a workspace command and
 *  is shown with its own colour and label so the two are never confused. */
export type VoiceCaptureMode = 'dictation' | 'conductor';

export interface VoiceRecorderState {
  phase: VoicePhase;
  /** The live tap, retained for the frozen frame during transcription. */
  analyser: AnalyserNode | null;
  elapsedMs: number;
  /** Transcript of the speech captured so far, updated while the user speaks. */
  partialText: string;
  /** The phrase still being spoken. Unlike `partialText` it is provisional: it
   *  may be reworded once the phrase ends, so it is shown as such. */
  tentativeText: string;
  mode: VoiceCaptureMode;
}

const initial: VoiceRecorderState = {
  phase: 'idle',
  analyser: null,
  elapsedMs: 0,
  partialText: '',
  tentativeText: '',
  mode: 'dictation',
};

let state = $state<VoiceRecorderState>({ ...initial });

export const voiceRecorder = {
  get state() {
    return state;
  },

  /** True while the strip should be visible at all. */
  get active(): boolean {
    return state.phase !== 'idle';
  },

  begin(phase: VoicePhase, analyser: AnalyserNode | null, elapsedMs = 0) {
    state = { phase, analyser, elapsedMs, partialText: '', tentativeText: '', mode: state.mode };
  },

  /** Set what the current (or next) capture is for. Kept across the
   *  recording → transcribing hand-off and reset by end(). */
  setMode(mode: VoiceCaptureMode) {
    if (state.mode === mode) return;
    state = { ...state, mode };
  },

  /** Publish the live transcript of the audio captured so far. */
  setPartialText(partialText: string) {
    if (state.phase === 'idle' || state.partialText === partialText) return;
    state = { ...state, partialText };
  },

  /** Publish finished phrases and the provisional phrase in progress. */
  setLiveTranscript(partialText: string, tentativeText: string) {
    if (state.phase === 'idle') return;
    if (state.partialText === partialText && state.tentativeText === tentativeText) return;
    state = { ...state, partialText, tentativeText };
  },

  setElapsed(elapsedMs: number) {
    if (state.phase === 'idle') return;
    state = { ...state, elapsedMs };
  },

  end() {
    state = { ...initial };
  },
};
