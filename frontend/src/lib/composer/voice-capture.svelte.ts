// Voice capture for the composer: microphone dictation (local model, system
// speech recognition, or a transcription API), the push-to-talk shortcut
// holds, the conductor command route, the microphone consent sheet, and
// transcription of attached audio files.
//
// The composer's textarea stays owned by CommandInput — finished transcript
// segments leave through `appendTranscription`, and `inputBlocked()` gates a
// capture the composer cannot accept. Everything else (recorders, partial
// loops, consent, strip phases via `voiceRecorder`) lives here.
//
// Dictation follows the caret rather than the composer. When the hold starts in
// another text field (a chat title, a note, an answer box), the transcript is
// inserted there through `dictation-target.ts`, and the composer is only the
// fallback.

import { invoke } from '@tauri-apps/api/core';
import type { VoiceSettings } from '@koryphaios/shared';
import { apiFetch } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import { toastStore } from '$lib/stores/toast.svelte';
import { keyMatchesEvent, shortcutStore } from '$lib/stores/shortcuts.svelte';
import { formatChord, isMac } from '$lib/utils/platform';
import {
  analyzeSegmentActivity,
  isDigitalSilence,
  mergeTranscript,
  sliceAudioChunks,
  transcriptWords,
} from '$lib/utils/voice-transcript';
import { createVoiceTap, type VoiceTap } from '$lib/utils/voice-tap';
import { captureDictationTarget, insertDictation, type DictationTarget } from './dictation-target';
import { voiceRecorder } from '$lib/stores/voice-recorder.svelte';
import { voiceConductor } from '$lib/voice-conductor/conductor.svelte';
import type { CaptureMode, DictationRouter } from '$lib/voice-conductor/router';
import {
  audioMimeType,
  blobBase64,
  combineAudioChunks,
  pcm16Base64,
  resampleTo16Khz,
} from './audio';

type BrowserSpeechRecognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onresult:
    | ((event: {
        resultIndex: number;
        results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
      }) => void)
    | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
};
type BrowserSpeechRecognitionConstructor = new () => BrowserSpeechRecognition;
type LocalPcmRecorder = {
  stream: MediaStream;
  context: AudioContext;
  source: MediaStreamAudioSourceNode;
  processor: ScriptProcessorNode;
  sink: GainNode;
  chunks: Float32Array[];
  sampleRate: number;
  language: string;
  tap: VoiceTap | null;
  router: DictationRouter | null;
};
type LocalVoiceModelStatus = {
  installed: boolean;
  modelId: string;
};

export type VoiceCaptureDeps = {
  /** Append one finished transcript segment to the composer draft. */
  appendTranscription: (transcript: string) => void;
  /** Composer input is blocked: disabled, image admission in flight, or a
   *  provider configuration warning is standing in for the composer. It gates
   *  dictation into the composer only, never into another text field. */
  inputBlocked: () => boolean;
  /** The composer's own textarea. A field with the caret is a dictation target
   *  unless it is this element, which keeps its own insert path. */
  composerElement?: () => HTMLElement | null;
  /** An image-admission request is in flight (gates file transcription only). */
  admissionPending: () => boolean;
  /** Key identifying the chat/draft an async file transcript belongs to —
   *  the result is dropped when the context changed mid-flight. */
  draftContext: () => string;
  /** Whether a staged attachment is still present. */
  hasAttachment: (attachment: { data: string; mimeType?: string }) => boolean;
  /** Drop a consumed audio attachment. */
  removeAttachment: (attachment: { data: string; mimeType?: string }) => void;
  /** Open the Voice settings section (missing local model, disabled mode). */
  openVoiceSettings?: () => void;
};

export function createVoiceCapture(deps: VoiceCaptureDeps) {
  let isRecording = $state(false);
  let isTranscribing = $state(false);
  // Covers microphone/model startup so simultaneous inputs cannot open two recorders.
  let voiceStarting = $state(false);
  let activeRecorder: MediaRecorder | null = null;
  let activeLocalRecorder: LocalPcmRecorder | null = null;
  // The stream a system-speech capture opened, and its one settle path. A
  // capture that never reports `end` must not keep the input unit open: the
  // next Kory Voice capture would then receive an empty stream on macOS.
  let activeSpeechStream: MediaStream | null = null;
  let settleSystemCapture: (() => void) | null = null;
  // One reopen per capture when the platform hands back an empty stream.
  let silentRecoveryAttempted = false;
  // Live transcription while speaking: the local model has no streaming API,
  // so it is re-run on a cadence over a sliding window instead of the whole
  // capture. Both cursors are in source-rate frames.
  let localPartialTimer: ReturnType<typeof setInterval> | null = null;
  let localPartialInFlight = false;
  // Phrases already finished at a pause. They are transcribed once, with their
  // whole audio, and never change afterwards, so what the preview shows as
  // finished is what is delivered.
  let localPartialCommitted = '';
  // Where the phrase still being spoken starts, and what it currently reads as.
  let localSegmentStartFrame = 0;
  let localLastPassFrames = 0;
  let localTentative = '';
  // True while the push-to-talk binding is physically held down.
  let voiceHeld = false;
  // Which binding is held: dictation (voice_mode) or the conductor.
  let heldCaptureMode: CaptureMode = 'dictation';
  // Routes the current capture's transcript to the composer or the conductor.
  let activeCaptureRouter: DictationRouter | null = null;
  // The text field the hold started in, when that field is not the composer.
  // Every segment of the capture is inserted there, at the caret the user left.
  let dictationTarget: DictationTarget | null = null;
  let activeSpeechRecognition: BrowserSpeechRecognition | null = null;
  // Wall-clock ms the current recording has been running, for the timer.
  let recordingStartedAt = 0;
  let recordingElapsedMs = $state(0);
  let recordingTimer: ReturnType<typeof setInterval> | null = null;
  let voiceSettings = $state<VoiceSettings | null>(null);
  const composerMicrophoneEnabled = $derived(voiceSettings?.voiceModeEnabled === true);
  const voiceShortcutHint = $derived(
    [
      formatChord(...shortcutStore.keys('voice_mode')),
      formatChord(...shortcutStore.voiceFallbackKeys()),
    ]
      .filter(Boolean)
      .join(' or '),
  );
  const conductorShortcutHint = $derived(formatChord(...shortcutStore.keys('voice_conductor')));

  async function transcribeLocalRecording(
    samples: Float32Array,
    language: string,
    committed = '',
    router: DictationRouter | null = null,
  ) {
    isTranscribing = true;
    try {
      const text = samples.length
        ? ((
            await invoke<{ text: string }>('transcribe_local_voice', {
              pcmBase64: await pcm16Base64(samples),
              language,
              prompt: localTranscriptionPrompt(committed),
            })
          ).text ?? '')
        : '';
      const transcript = mergeTranscript(committed, text);
      if (!transcript.trim()) throw new Error('No speech was detected');
      deliverCaptureSegment(router, transcript);
      finishCaptureRouting(router);
    } catch (error) {
      toastStore.error(error instanceof Error ? error.message : String(error));
    } finally {
      isTranscribing = false;
      finishTranscriptionUi();
    }
  }

  const LOCAL_PARTIAL_INTERVAL_MS = 900;
  const LOCAL_PARTIAL_MIN_NEW_SECONDS = 0.35;
  const LOCAL_PARTIAL_OVERLAP_SECONDS = 0.4;
  /** A pause this long finishes the phrase before it. */
  const LOCAL_PHRASE_PAUSE_MS = 700;
  /** A phrase with no pause is finished here so a pass never grows unbounded. */
  const LOCAL_PHRASE_MAX_SECONDS = 15;
  const VOICE_VOCABULARY_KEY = 'koryphaios.voice-vocabulary';

  function stopLocalPartialLoop() {
    if (localPartialTimer !== null) {
      clearInterval(localPartialTimer);
      localPartialTimer = null;
    }
    localPartialInFlight = false;
  }

  /** Names and jargon to spell the user's way, read when a pass is sent. */
  function storedVoiceVocabulary(): string {
    try {
      return typeof localStorage === 'undefined'
        ? ''
        : (localStorage.getItem(VOICE_VOCABULARY_KEY) ?? '').replace(/\s+/g, ' ').trim();
    } catch {
      return '';
    }
  }

  /**
   * `initial_prompt` text for a pass: the glossary, plus the words already
   * committed so a chunk that starts mid-sentence keeps the same voice. Whisper
   * formats use it to bias decoding; other local runtimes ignore it.
   */
  function localTranscriptionPrompt(committed = ''): string | undefined {
    const prompt = [storedVoiceVocabulary(), transcriptWords(committed).slice(-14).join(' ')]
      .filter(Boolean)
      .join(' ')
      .trim();
    return prompt ? prompt.slice(-480) : undefined;
  }

  function resetLiveTranscript() {
    localPartialCommitted = '';
    localSegmentStartFrame = 0;
    localLastPassFrames = 0;
    localTentative = '';
    voiceRecorder.setLiveTranscript('', '');
  }

  /**
   * Show the dictation as it will be delivered.
   *
   * Speech is finished one phrase at a time. While a phrase is being spoken,
   * the whole phrase so far is transcribed again on every pass, with full
   * context, and shown as provisional. When the speaker pauses, that reading is
   * committed and never changes, so a word does not flip between "Mac" and
   * "max" after it was shown as final. Releasing the key transcribes only the
   * phrase still in progress.
   */
  async function publishLiveLocalTranscript(recorder: LocalPcmRecorder) {
    if (localPartialInFlight || activeLocalRecorder !== recorder) return;
    const captured = recorder.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const requiredNew = Math.floor(recorder.sampleRate * LOCAL_PARTIAL_MIN_NEW_SECONDS);
    if (captured - localLastPassFrames < requiredNew) return;
    const phrase = sliceAudioChunks(recorder.chunks, localSegmentStartFrame);
    const activity = analyzeSegmentActivity(phrase, recorder.sampleRate);
    const overlapFrames = Math.floor(recorder.sampleRate * LOCAL_PARTIAL_OVERLAP_SECONDS);
    if (!activity.hasSpeech) {
      // Only silence so far: do not hand it to the model, which would invent words.
      localSegmentStartFrame = Math.max(localSegmentStartFrame, captured - overlapFrames);
      localLastPassFrames = captured;
      return;
    }
    localPartialInFlight = true;
    try {
      const result = await invoke<{ text: string }>('transcribe_local_voice', {
        pcmBase64: await pcm16Base64(resampleTo16Khz(phrase, recorder.sampleRate)),
        language: recorder.language,
        prompt: localTranscriptionPrompt(localPartialCommitted),
      });
      if (activeLocalRecorder !== recorder || !isRecording) return;
      localTentative = (result.text ?? '').trim();
      localLastPassFrames = captured;
      const paused = activity.trailingSilenceMs >= LOCAL_PHRASE_PAUSE_MS;
      const tooLong = phrase.length / recorder.sampleRate >= LOCAL_PHRASE_MAX_SECONDS;
      if (localTentative && (paused || tooLong)) {
        localPartialCommitted = mergeTranscript(localPartialCommitted, localTentative);
        localTentative = '';
        // A forced split lands mid-speech, so keep a little audio on both sides
        // and let the merge drop the words both passes heard.
        localSegmentStartFrame = paused ? captured : Math.max(0, captured - overlapFrames);
      }
      voiceRecorder.setLiveTranscript(localPartialCommitted, localTentative);
    } catch {
      // Best effort; the release pass still covers everything uncommitted.
    } finally {
      localPartialInFlight = false;
    }
  }

  function releaseLocalRecorder(recorder: LocalPcmRecorder) {
    stopLocalPartialLoop();
    recorder.processor.onaudioprocess = null;
    recorder.source.disconnect();
    recorder.processor.disconnect();
    recorder.sink.disconnect();
    recorder.tap?.release();
    recorder.stream.getTracks().forEach((track) => track.stop());
    void recorder.context.close();
  }

  /** Stop the elapsed-time readout and reset the recording clock. */
  function endRecordingUi() {
    if (recordingTimer !== null) {
      clearInterval(recordingTimer);
      recordingTimer = null;
    }
    recordingElapsedMs = 0;
    recordingStartedAt = 0;
    voiceRecorder.end();
  }

  /**
   * Keep the last captured waveform visible while the audio is transcribed.
   * The analyser is no longer read once the phase becomes transcribing, but its
   * reference lets the existing waveform canvas retain its measured history.
   */
  function beginTranscriptionUi(analyser: AnalyserNode | null, elapsedMs: number) {
    if (recordingTimer !== null) {
      clearInterval(recordingTimer);
      recordingTimer = null;
    }
    voiceRecorder.begin('transcribing', analyser, elapsedMs);
  }

  /**
   * Let the browser paint the frozen waveform before removing the strip. Local
   * transcription can finish in the same turn as the stop action, which would
   * otherwise batch the transcribing state away before it is ever visible.
   */
  function finishTranscriptionUi() {
    const clear = () => {
      // Do not let an older transcription clear a new capture that started
      // before the scheduled cleanup ran.
      if (voiceRecorder.state.phase === 'transcribing') voiceRecorder.end();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(clear);
    else setTimeout(clear, 0);
  }

  /** Start the elapsed-time readout for a recording that is now live. */
  function beginRecordingUi(tap: VoiceTap | null, phase: 'recording' | 'transcribing') {
    recordingStartedAt = Date.now();
    recordingElapsedMs = 0;
    voiceRecorder.begin(phase, tap?.analyser ?? null, 0);
    if (recordingTimer !== null) clearInterval(recordingTimer);
    recordingTimer = setInterval(() => {
      recordingElapsedMs = Date.now() - recordingStartedAt;
      voiceRecorder.setElapsed(recordingElapsedMs);
    }, 100);
  }

  function stopLocalRecording(transcribe = true) {
    const recorder = activeLocalRecorder;
    if (!recorder) return;
    activeLocalRecorder = null;
    isRecording = false;
    const elapsedMs = recordingElapsedMs;
    const waveformAnalyser = recorder.tap?.analyser ?? null;
    releaseLocalRecorder(recorder);
    const samples = resampleTo16Khz(combineAudioChunks(recorder.chunks), recorder.sampleRate);
    // Finished phrases are already final. Only the phrase still being spoken is
    // left, and it is transcribed once, with all of its audio.
    const committed = localPartialCommitted.trim();
    const from = Math.round((localSegmentStartFrame * 16_000) / Math.max(1, recorder.sampleRate));
    // Half a second of nothing at all is not a quiet room: say what is wrong.
    if (transcribe && samples.length >= 8_000 && isDigitalSilence(samples)) {
      toastStore.error(silentMicrophoneMessage());
      endRecordingUi();
    } else if (transcribe && samples.length) {
      beginTranscriptionUi(waveformAnalyser, elapsedMs);
      // Everything not already delivered is read in one pass. The activity test
      // that gates the live loop gates this too, so a quiet microphone is not
      // discarded here: the audio decides, not whether a phrase happened to
      // finish while the key was held. A steady room still goes to the model as
      // nothing, because it has no speech in it to read.
      const unread = committed ? samples.slice(from) : samples;
      const heard = analyzeSegmentActivity(unread, 16_000).hasSpeech ? unread : new Float32Array(0);
      void transcribeLocalRecording(heard, recorder.language, committed, recorder.router);
    } else {
      endRecordingUi();
    }
    resetLiveTranscript();
  }

  function silentMicrophoneMessage(): string {
    return isMac()
      ? 'The microphone sent only silence. Koryphaios reopened it once with the default audio settings and still heard nothing. Check the input device in System Settings › Sound, and microphone access for Koryphaios in Privacy & Security › Microphone.'
      : 'The microphone sent only silence. Check that the right input device is selected and that Koryphaios may use it.';
  }

  // macOS implements echo cancellation, noise suppression and automatic gain
  // control through one voice-processing audio unit. Waking it moves the shared
  // output device into voice-chat mode, which ducks music and any other audio
  // for as long as the microphone is open. All three are therefore requested
  // off, and the captured PCM is left untouched for the local model.
  const VOICE_CAPTURE_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
    channelCount: 1,
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  };
  // Recovery reopen: no explicit processing flags, so the system picks the
  // input unit's normal voice chain instead of the disabled-processing
  // constraints above that produced an empty stream.
  const VOICE_CAPTURE_DEFAULT_CONSTRAINTS: MediaTrackConstraints = { channelCount: 1 };

  function stopMediaStream(stream: MediaStream) {
    stream.getTracks().forEach((track) => track.stop());
  }

  function mediaDevices(): MediaDevices | undefined {
    return (navigator as { mediaDevices?: MediaDevices }).mediaDevices;
  }

  async function openMicrophoneStream(
    audio: boolean | MediaTrackConstraints,
    stillWanted: () => boolean,
  ): Promise<MediaStream | null> {
    const devices = mediaDevices();
    if (!devices?.getUserMedia)
      throw new Error('Microphone recording is unavailable in this runtime');
    const stream = await devices.getUserMedia({ audio });
    if (stillWanted()) return stream;
    stopMediaStream(stream);
    return null;
  }

  /** Open the microphone and wire one PCM recorder. Returns null when the
   *  capture was cancelled while the input was opening. */
  async function openLocalRecorder(
    settings: VoiceSettings,
    stillWanted: () => boolean,
    audio: MediaTrackConstraints,
  ): Promise<LocalPcmRecorder | null> {
    const stream = await openMicrophoneStream(audio, stillWanted);
    if (!stream) return null;
    const context = new AudioContext();
    await context.resume();
    if (!stillWanted()) {
      stopMediaStream(stream);
      void context.close();
      return null;
    }
    const source = context.createMediaStreamSource(stream);
    const processor = context.createScriptProcessor(4096, 1, 1);
    const sink = context.createGain();
    sink.gain.value = 0;
    const chunks: Float32Array[] = [];
    processor.onaudioprocess = (event) => {
      chunks.push(new Float32Array(event.inputBuffer.getChannelData(0)));
    };
    // The tap hangs off the same context as the recorder so the waveform and the
    // captured PCM come from one graph.
    const tapped = createVoiceTap(stream, context);
    source.connect(processor);
    processor.connect(sink);
    sink.connect(context.destination);
    return {
      stream,
      context,
      source,
      processor,
      sink,
      chunks,
      sampleRate: context.sampleRate,
      language: settings.input.language || 'en',
      tap: tapped?.tap ?? null,
      router: activeCaptureRouter,
    };
  }

  function startLocalPartialLoop() {
    if (localPartialTimer !== null) clearInterval(localPartialTimer);
    localPartialTimer = setInterval(() => {
      const recorder = activeLocalRecorder;
      if (recorder) void publishLiveLocalTranscript(recorder);
    }, LOCAL_PARTIAL_INTERVAL_MS);
  }

  /**
   * macOS can hand the webview an all-zero stream after another capture mode
   * (for example system speech recognition) held the input audio unit. The
   * microphone is not blocked by permission in that case — reopening it once
   * with the platform's default audio processing restores real samples — so
   * recover in place instead of telling the user to restart the app.
   */
  async function recoverEmptyLocalStream(
    recorder: LocalPcmRecorder,
    settings: VoiceSettings,
    stillWanted: () => boolean,
  ): Promise<void> {
    if (silentRecoveryAttempted || activeLocalRecorder !== recorder || !isRecording) return;
    silentRecoveryAttempted = true;
    releaseLocalRecorder(recorder);
    activeLocalRecorder = null;
    const reopened = await openLocalRecorder(
      settings,
      () => stillWanted() && isRecording,
      VOICE_CAPTURE_DEFAULT_CONSTRAINTS,
    );
    if (!reopened) return;
    activeLocalRecorder = reopened;
    resetLiveTranscript();
    beginRecordingUi(reopened.tap, 'recording');
    startLocalPartialLoop();
  }

  async function startLocalRecording(settings: VoiceSettings, stillWanted: () => boolean) {
    if (!(await requestMicrophoneConsent())) return;
    // A finished system capture may still hold the input unit; release it first.
    settleSystemCapture?.();
    silentRecoveryAttempted = false;
    const recorder = await openLocalRecorder(
      settings,
      stillWanted,
      VOICE_CAPTURE_AUDIO_CONSTRAINTS,
    );
    if (!recorder) return;
    activeLocalRecorder = recorder;
    isRecording = true;
    resetLiveTranscript();
    beginRecordingUi(recorder.tap, 'recording');
    startLocalPartialLoop();
    // Give the input a moment to produce real samples, then recover once from
    // an empty stream while the user is still speaking.
    setTimeout(() => {
      if (activeLocalRecorder !== recorder || !isRecording) return;
      const captured = recorder.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      if (captured < recorder.sampleRate * 0.35) return;
      if (!isDigitalSilence(combineAudioChunks(recorder.chunks))) return;
      void recoverEmptyLocalStream(recorder, settings, stillWanted);
    }, 700);
  }

  async function loadComposerVoiceSettings(): Promise<VoiceSettings> {
    const response = await apiFetch(apiUrl('/api/voice/settings'));
    const result = await response.json();
    if (!response.ok || !result.data)
      throw new Error(result.error || 'Could not load voice settings');
    voiceSettings = result.data;
    return voiceSettings!;
  }

  /** Start routing a new capture: dictation, or a conductor command. */
  function beginCaptureRouting(mode: CaptureMode): DictationRouter {
    const router = voiceConductor.createRouter(mode, (next) => voiceRecorder.setMode(next));
    activeCaptureRouter = router;
    voiceRecorder.setMode(router.mode);
    return router;
  }

  /**
   * The field the hold started in, unless that field is the composer. A button,
   * the chat row, or the page body is not a target, so the composer takes it.
   */
  function focusedDictationTarget(): DictationTarget | null {
    const target = captureDictationTarget();
    if (!target) return null;
    const composer = deps.composerElement?.() ?? null;
    return composer && target.element === composer ? null : target;
  }

  /** Hand one final transcript segment to the router: dictation reaches the
   *  focused field, a conductor command is held until the capture ends. */
  function deliverCaptureSegment(router: DictationRouter | null, transcript: string) {
    if (router && activeCaptureRouter !== router) return;
    const forComposer = router ? router.push(transcript) : transcript;
    if (forComposer) deliverDictation(forComposer);
  }

  function deliverDictation(forComposer: string) {
    const target = dictationTarget;
    if (target) {
      const next = insertDictation(target, forComposer);
      if (next) {
        dictationTarget = next;
        return;
      }
      // The field closed or refused the text mid-capture: never drop what was
      // spoken, deliver it to the composer instead.
      dictationTarget = null;
    }
    deps.appendTranscription(forComposer);
  }

  function finishCaptureRouting(router: DictationRouter | null) {
    // An old recognizer can emit a delayed end; it must not clear a newer
    // capture's target or dispatch an already-finished command.
    if (router && activeCaptureRouter !== router) return;
    const route = router?.finish();
    if (route?.target === 'composer' && route.text) deliverDictation(route.text);
    // Flush unresolved wake/confirmation prefixes to the original field
    // before clearing its captured caret.
    dictationTarget = null;
    activeCaptureRouter = null;
    if (route?.target === 'conductor') void voiceConductor.handleUtterance(route.text);
  }

  /**
   * Koryphaios asks first, the way the platform prompt does: a consent sheet
   * before any getUserMedia call so the microphone is never opened silently.
   * An OS-level grant skips it; an OS-level denial falls through to
   * getUserMedia so its actionable System Settings message is what the user
   * reads, instead of a prompt the platform would ignore anyway.
   */
  const MICROPHONE_CONSENT_KEY = 'koryphaios.microphone-consent';
  let microphoneConsentOpen = $state(false);
  let resolveMicrophoneConsent: ((granted: boolean) => void) | null = null;

  async function requestMicrophoneConsent(): Promise<boolean> {
    try {
      if (localStorage.getItem(MICROPHONE_CONSENT_KEY) === 'granted') return true;
    } catch {
      // Private mode blocks storage: fall through to the prompt.
    }
    try {
      const status = navigator.permissions
        ? await navigator.permissions.query({ name: 'microphone' } as PermissionDescriptor)
        : null;
      if (status?.state === 'granted' || status?.state === 'denied') return true;
    } catch {
      // Runtimes without the Permissions API still get the consent sheet.
    }
    return new Promise<boolean>((resolve) => {
      resolveMicrophoneConsent = resolve;
      microphoneConsentOpen = true;
    });
  }

  function settleMicrophoneConsent(granted: boolean) {
    microphoneConsentOpen = false;
    if (granted) {
      try {
        localStorage.setItem(MICROPHONE_CONSENT_KEY, 'granted');
      } catch {
        // The choice still applies for this attempt when storage is blocked.
      }
    } else {
      toastStore.info('Microphone access was declined. Press Allow to record a voice prompt.');
    }
    const resolve = resolveMicrophoneConsent;
    resolveMicrophoneConsent = null;
    resolve?.(granted);
  }

  /**
   * Translate a getUserMedia failure into something actionable. The raw
   * DOMException text ("The request is not allowed by the user agent or the
   * platform in the current context…") reads like a broken provider, but it
   * almost always means the OS-level microphone grant for Koryphaios is
   * missing: macOS never re-prompts once denied, so the user has to flip it in
   * System Settings themselves.
   */
  function microphoneErrorMessage(error: unknown): string {
    const name =
      error instanceof DOMException
        ? error.name
        : error instanceof Error && error.name
          ? error.name
          : '';
    if (name === 'NotAllowedError')
      return 'Microphone access was denied. Allow the microphone for Koryphaios in System Settings › Privacy & Security › Microphone, then try again.';
    if (
      name === 'NotFoundError' ||
      name === 'DevicesNotFoundError' ||
      name === 'OverconstrainedError'
    )
      return 'No microphone was found. Connect a microphone and try again.';
    if (name === 'NotReadableError' || name === 'AbortError')
      return 'The microphone is already in use by another app. Close it and try again.';
    if (name === 'SecurityError')
      return 'Microphone capture is blocked in this window. Restart the desktop app and try again.';
    if (error instanceof Error && error.message) return error.message;
    return 'Could not access the microphone';
  }

  function speechRecognitionErrorMessage(error: string): string {
    if (error === 'service-not-allowed')
      return 'Speech recognition is not allowed. Check Koryphaios microphone and speech recognition access in System Settings.';
    if (error === 'not-allowed')
      return 'Speech recognition is not allowed. Check Koryphaios microphone access in System Settings.';
    if (error === 'audio-capture') return 'Speech recognition could not access the microphone.';
    const readable = error.trim().replaceAll('-', ' ') || 'unknown error';
    return `Speech recognition failed: ${readable}`;
  }

  async function startSystemRecognition(
    settings: VoiceSettings,
    router: DictationRouter | null,
    stillWanted: () => boolean,
  ) {
    const speechWindow = window as typeof window & {
      SpeechRecognition?: BrowserSpeechRecognitionConstructor;
      webkitSpeechRecognition?: BrowserSpeechRecognitionConstructor;
    };
    const Recognition = speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;
    if (!Recognition) throw new Error('System speech recognition is unavailable in this runtime');
    if (!(await requestMicrophoneConsent())) return;
    let stream: MediaStream | null = null;
    if (mediaDevices()?.getUserMedia) {
      stream = await openMicrophoneStream(VOICE_CAPTURE_AUDIO_CONSTRAINTS, stillWanted);
      if (!stream) return;
    }
    const tapped = stream ? createVoiceTap(stream) : null;
    activeSpeechStream = stream;
    const recognition = new Recognition();
    // One settle path for a normal end, an abort, and the watchdog in
    // `stopRecording`. The webview can swallow `end`; without this the input
    // unit stays open and the next Kory Voice capture can receive an empty
    // stream on macOS.
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (settleSystemCapture === settle) settleSystemCapture = null;
      tapped?.tap.release();
      if (tapped) void tapped.context.close();
      stream?.getTracks().forEach((track) => track.stop());
      if (activeSpeechStream === stream) activeSpeechStream = null;
      if (activeSpeechRecognition === recognition) activeSpeechRecognition = null;
      finishCaptureRouting(router);
      isRecording = false;
      endRecordingUi();
    };
    settleSystemCapture = settle;
    recognition.lang = settings.input.language;
    recognition.continuous = true;
    // Interim results are what make dictation readable as it is spoken.
    recognition.interimResults = true;
    const finalResults = new Set<number>();
    recognition.onresult = (event) => {
      if (settled) return;
      let interim = '';
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        if (!result) continue;
        const transcript = result[0]?.transcript ?? '';
        if (result.isFinal) {
          if (finalResults.has(index)) continue;
          finalResults.add(index);
          if (transcript.trim()) deliverCaptureSegment(router, transcript);
        } else {
          interim += transcript;
        }
      }
      voiceRecorder.setPartialText(interim.trim());
    };
    recognition.onerror = (event) => {
      if (event.error !== 'aborted' && event.error !== 'no-speech')
        toastStore.error(speechRecognitionErrorMessage(event.error));
    };
    recognition.onend = settle;
    activeSpeechRecognition = recognition;
    try {
      recognition.start();
    } catch (error) {
      activeSpeechRecognition = null;
      settle();
      throw error;
    }
    isRecording = true;
    beginRecordingUi(tapped?.tap ?? null, 'recording');
  }

  async function transcribeRecording(
    blob: Blob,
    language: string,
    elapsedMs: number,
    router: DictationRouter | null = null,
  ) {
    isTranscribing = true;
    try {
      const audioBase64 = await blobBase64(blob);
      const response = await apiFetch(apiUrl('/api/voice/transcribe'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ audioBase64, mimeType: blob.type, language }),
      });
      const result = await response.json();
      if (!response.ok || !result.data?.text)
        throw new Error(result.error || 'Transcription failed');
      deliverCaptureSegment(router, result.data.text);
      finishCaptureRouting(router);
    } catch (error) {
      toastStore.error(error instanceof Error ? error.message : 'Transcription failed');
    } finally {
      isTranscribing = false;
      finishTranscriptionUi();
    }
  }

  /** Stop whatever is currently recording and transcribe it. */
  function stopRecording() {
    if (activeLocalRecorder && isRecording) {
      stopLocalRecording();
      return true;
    }
    if (activeSpeechRecognition && isRecording) {
      const recognition = activeSpeechRecognition;
      recognition.stop();
      // The webview can drop the end event; settle anyway so the microphone
      // never stays open. A later `end` is a no-op.
      setTimeout(() => {
        if (activeSpeechRecognition === recognition) settleSystemCapture?.();
      }, 1500);
      return true;
    }
    if (activeRecorder && isRecording) {
      activeRecorder.stop();
      return true;
    }
    return false;
  }

  /** Clicking the mic toggles capture. */
  async function toggleRecording() {
    if (stopRecording()) return;
    if (voiceStarting) return;
    voiceStarting = true;
    try {
      await startRecording();
    } finally {
      voiceStarting = false;
    }
  }

  /**
   * Push-to-talk: the shortcut records only while it is held. A release that
   * arrives before the microphone finished opening cancels nothing — the
   * capture is stopped as soon as startup settles, so a tap cannot leave a
   * recorder running in the background.
   */
  async function beginVoiceHold(mode: CaptureMode = 'dictation') {
    if (voiceHeld) return;
    if (mode === 'conductor' && !voiceConductor.enabled) return;
    if (isTranscribing) return;
    // Captured before the microphone opens: focus can move while it starts, and
    // the transcription arrives after the key is already up.
    dictationTarget = mode === 'dictation' ? focusedDictationTarget() : null;
    // A blocked composer blocks only itself. A chat title or a note still takes
    // the transcript, so its own field is what decides here.
    if (!dictationTarget && deps.inputBlocked()) return;
    if (isRecording || voiceStarting) return;
    voiceHeld = true;
    heldCaptureMode = mode;
    voiceStarting = true;
    try {
      await startRecording(true, () => voiceHeld, mode);
    } finally {
      voiceStarting = false;
    }
    if (!isRecording) {
      // The hold ended without a capture (declined consent, uninstalled local
      // model, or released while starting). Do not leave the binding latched,
      // and do not keep a field waiting for a transcript that will not come.
      voiceHeld = false;
      dictationTarget = null;
      return;
    }
    if (!voiceHeld) stopRecording();
  }

  function endVoiceHold() {
    voiceHeld = false;
    // A start still in flight checks `voiceHeld` when it settles.
    if (voiceStarting) return;
    stopRecording();
  }

  async function startRecording(
    enableVoiceMode = false,
    stillWanted = () => true,
    mode: CaptureMode = 'dictation',
  ) {
    const router = beginCaptureRouting(mode);
    // Publish the capture immediately. Microphone permission, voice settings and
    // the local model check can take a moment; without a starting phase the
    // strip appears suddenly only after all of that work has finished.
    voiceRecorder.begin('starting', null, 0);
    try {
      let settings = await loadComposerVoiceSettings();
      if (!stillWanted()) return;
      if (!settings.voiceModeEnabled && enableVoiceMode) {
        const response = await apiFetch(apiUrl('/api/voice/settings'), {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...settings, voiceModeEnabled: true }),
        });
        const result = await response.json();
        if (!response.ok || !result.data)
          throw new Error(result.error || 'Could not enable voice mode');
        settings = result.data;
        voiceSettings = settings;
        window.dispatchEvent(
          new CustomEvent('koryphaios:voice-settings-changed', { detail: settings }),
        );
      }
      if (!stillWanted()) return;
      if (!settings.voiceModeEnabled)
        throw new Error('Enable the composer microphone in Voice settings first');
      if (settings.input.provider === 'kory-local') {
        let localStatus: LocalVoiceModelStatus;
        try {
          localStatus = await invoke<LocalVoiceModelStatus>('local_voice_model_status');
        } catch {
          deps.openVoiceSettings?.();
          return;
        }
        if (!localStatus.installed) {
          deps.openVoiceSettings?.();
          return;
        }
        if (!stillWanted()) return;
        await startLocalRecording(settings, stillWanted);
        return;
      }
      if (settings.input.provider === 'system') {
        await startSystemRecognition(settings, router, stillWanted);
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined')
        throw new Error('Microphone recording is unavailable in this runtime');
      if (!(await requestMicrophoneConsent())) return;
      const stream = await openMicrophoneStream(VOICE_CAPTURE_AUDIO_CONSTRAINTS, stillWanted);
      if (!stream) return;
      const chunks: BlobPart[] = [];
      const type = audioMimeType();
      const recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
      // A tap is only for the waveform, so a context it created is closed with
      // the recording rather than left running.
      const tapped = createVoiceTap(stream);
      activeRecorder = recorder;
      recorder.ondataavailable = (event) => {
        if (event.data.size) chunks.push(event.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        const blob = new Blob(chunks, { type: recorder.mimeType || type || 'audio/webm' });
        activeRecorder = null;
        isRecording = false;
        const elapsedMs = recordingElapsedMs;
        const waveformAnalyser = tapped?.tap.analyser ?? null;
        if (blob.size) beginTranscriptionUi(waveformAnalyser, elapsedMs);
        else endRecordingUi();
        if (tapped) {
          tapped.tap.release();
          void tapped.context.close();
        }
        if (blob.size)
          void transcribeRecording(blob, settings.input.language || 'en', elapsedMs, router);
      };
      recorder.start();
      isRecording = true;
      beginRecordingUi(tapped?.tap ?? null, 'recording');
    } catch (error) {
      toastStore.error(microphoneErrorMessage(error));
    } finally {
      // A successful start replaces `starting` with `recording`; anything else
      // (declined consent, missing model, release while opening, or an error)
      // must not leave a loading strip behind.
      if (voiceRecorder.state.phase === 'starting') voiceRecorder.end();
    }
  }

  /**
   * Transcribe a staged audio attachment with the configured voice pipeline,
   * then append the transcript to the draft and drop the attachment. Uses the
   * same `isTranscribing` gate as microphone capture so the two never overlap.
   */
  async function useAudioTranscript(attachment: { data: string; mimeType?: string }) {
    if (isTranscribing || deps.admissionPending()) return;
    isTranscribing = true;
    const context = deps.draftContext();
    try {
      const settingsResponse = await apiFetch(apiUrl('/api/voice/settings'));
      const settingsResult = await settingsResponse.json();
      if (!settingsResponse.ok || !settingsResult.data?.input)
        throw new Error('Could not load voice settings.');
      const settings = settingsResult.data as VoiceSettings;
      let text: string;
      if (settings.input.provider === 'kory-local') {
        const bytes = Uint8Array.from(atob(attachment.data), (char) => char.charCodeAt(0));
        const audioContext = new AudioContext();
        try {
          const decoded = await audioContext.decodeAudioData(bytes.buffer);
          const mono = new Float32Array(decoded.length);
          for (let channel = 0; channel < decoded.numberOfChannels; channel++) {
            const samples = decoded.getChannelData(channel);
            for (let i = 0; i < mono.length; i++) mono[i] += samples[i] / decoded.numberOfChannels;
          }
          const result = await invoke<{ text: string }>('transcribe_local_voice', {
            pcmBase64: await pcm16Base64(resampleTo16Khz(mono, decoded.sampleRate)),
            language: settings.input.language,
          });
          text = result.text;
        } finally {
          await audioContext.close();
        }
      } else if (settings.input.provider === 'system') {
        throw new Error(
          'System speech recognition records the microphone. For audio files, choose Kory Voice or a transcription API in Settings → Voice.',
        );
      } else {
        const response = await apiFetch(apiUrl('/api/voice/transcribe'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            audioBase64: attachment.data,
            mimeType: attachment.mimeType,
            language: settings.input.language,
          }),
        });
        const result = await response.json();
        if (!response.ok || !result.data?.text)
          throw new Error(result.error || 'Transcription failed.');
        text = result.data.text;
      }
      if (!text?.trim()) throw new Error('No speech was detected.');
      if (deps.draftContext() !== context || !deps.hasAttachment(attachment)) return;
      deps.appendTranscription(text);
      deps.removeAttachment(attachment);
    } catch (error) {
      toastStore.error(error instanceof Error ? error.message : 'Transcription failed.');
    } finally {
      isTranscribing = false;
    }
  }

  /**
   * Install the push-to-talk listeners: the dictation and conductor chords,
   * the hold-release keyup, the window blur safety, the Tauri Fn relay, and
   * the voice-settings broadcast. Returns the teardown.
   */
  function mount(): () => void {
    if (typeof window === 'undefined') return () => {};

    // Keyboard/native edges toggle the same capture as the microphone button.
    let disposed = false;
    // Only a transcription in flight blocks the key. Whether the composer is
    // blocked is decided against the captured field, not globally.
    const voiceBlocked = () => isTranscribing;
    const voiceOnNativeFn = () => {
      const keys = shortcutStore.keys('voice_mode');
      return keys.length === 1 && keys[0].toLowerCase() === 'fn';
    };
    const handleVoiceShortcutDown = (e: KeyboardEvent) => {
      if (e.repeat) return;
      // The conductor chord is checked first: it is a superset of nothing the
      // dictation chord uses by default, but a user may bind them close.
      const conductor = voiceConductor.enabled && shortcutStore.matches('voice_conductor', e);
      if (!conductor && !shortcutStore.matches('voice_mode', e)) return;
      if (voiceBlocked()) return;
      e.preventDefault();
      void beginVoiceHold(conductor ? 'conductor' : 'dictation');
    };
    /** True when a released key is part of the held binding. `Mod` is Meta on
     *  macOS and Control elsewhere, so the modifier names are mapped here. */
    const releasesHeldBinding = (e: KeyboardEvent) => {
      const id = heldCaptureMode === 'conductor' ? 'voice_conductor' : 'voice_mode';
      const bindingKeys = shortcutStore.keys(id);
      const keys = bindingKeys.map((key) => key.toLowerCase());
      if (bindingKeys.some((key) => keyMatchesEvent(key, e))) return true;
      const released = e.key.toLowerCase();
      if (released === 'control')
        return keys.includes('ctrl') || (!isMac() && keys.includes('mod'));
      if (released === 'meta') return keys.includes('meta') || (isMac() && keys.includes('mod'));
      return false;
    };
    // Releasing either half of the chord ends the hold. Requiring the exact
    // chord here would leave the capture running whenever the user let go of
    // the modifier before the target key.
    const handleVoiceShortcutUp = (e: KeyboardEvent) => {
      if (!voiceHeld) return;
      if (!releasesHeldBinding(e)) return;
      e.preventDefault();
      endVoiceHold();
    };
    // A release outside the window never reaches a keyup listener; without this
    // the microphone would stay open after an alt-tab.
    const handleVoiceBlur = () => {
      if (voiceHeld) endVoiceHold();
    };
    window.addEventListener('keydown', handleVoiceShortcutDown);
    window.addEventListener('keyup', handleVoiceShortcutUp);
    window.addEventListener('blur', handleVoiceBlur);
    // macOS never delivers fn/Globe to a webview, so the Tauri shell can still
    // relay a customized Fn binding. Both edges are relayed for hold-to-talk.
    const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
    const nativeUnlisteners: (() => void)[] = [];
    if (inTauri) {
      void import('@tauri-apps/api/event').then(({ listen }) => {
        if (disposed) return;
        const retain = (unlisten: () => void) => {
          if (disposed) unlisten();
          else nativeUnlisteners.push(unlisten);
        };
        void listen('voice://fn-down', () => {
          if (voiceOnNativeFn()) void beginVoiceHold();
        }).then(retain);
        void listen('voice://fn-up', () => {
          if (voiceOnNativeFn()) endVoiceHold();
        }).then(retain);
      });
    }
    const handleVoiceSettingsChanged = (event: Event) => {
      voiceSettings = (event as CustomEvent<VoiceSettings>).detail;
    };
    window.addEventListener('koryphaios:voice-settings-changed', handleVoiceSettingsChanged);
    void loadComposerVoiceSettings().catch(() => {
      voiceSettings = null;
    });

    return () => {
      disposed = true;
      window.removeEventListener('keydown', handleVoiceShortcutDown);
      window.removeEventListener('keyup', handleVoiceShortcutUp);
      window.removeEventListener('blur', handleVoiceBlur);
      window.removeEventListener('koryphaios:voice-settings-changed', handleVoiceSettingsChanged);
      nativeUnlisteners.forEach((unlisten) => unlisten());
      activeSpeechRecognition?.abort();
      settleSystemCapture?.();
      if (activeLocalRecorder) stopLocalRecording(false);
      if (activeRecorder?.state !== 'inactive') activeRecorder?.stop();
      activeRecorder?.stream.getTracks().forEach((track) => track.stop());
      // An unmount mid-capture must not leave the strip showing live levels.
      voiceRecorder.end();
    };
  }

  return {
    get isRecording() {
      return isRecording;
    },
    get isTranscribing() {
      return isTranscribing;
    },
    get composerMicrophoneEnabled() {
      return composerMicrophoneEnabled;
    },
    get voiceShortcutHint() {
      return voiceShortcutHint;
    },
    get conductorShortcutHint() {
      return conductorShortcutHint;
    },
    get microphoneConsentOpen() {
      return microphoneConsentOpen;
    },
    settleMicrophoneConsent,
    toggleRecording,
    useAudioTranscript,
    mount,
  };
}

export type VoiceCapture = ReturnType<typeof createVoiceCapture>;
