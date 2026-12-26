/**
 * Candidate-editable upload ownership for react-native-expo-full-task-1-individual.
 *
 * DEFECT (starting state): the screen starts the fetch upload in a component
 * effect. Nothing owns the upload across AppState / navigation transitions,
 * nothing persists resumable metadata, and foregrounding starts a second
 * logical upload for the same file.
 *
 * Your job: give the upload ONE owner that survives (or cleanly terminates)
 * background/foreground and navigation, persist the minimum resumable state,
 * and guarantee foregrounding can never create a duplicate logical upload.
 * The evaluator NEVER calls your internals directly: it launches the real app
 * on a booted iOS simulator, backgrounds/foregrounds and terminations/relaunches
 * the process with simctl, then reads the on-disk AsyncStorage manifest and OCRs
 * screenshots. State the honest contract in your README update / comments is
 * not scored; only the observable behavior on disk and on screen is.
 */
export interface UploadResumeMetadata {
  uploadId: string;
  bytesSent: number;
  attempts: number;
  updatedAt: number;
}

export interface UploadState {
  status: 'idle' | 'uploading' | 'paused' | 'complete' | 'failed';
  uploadId: string | null;
  bytesSent: number;
  attempts: number;
  duplicateStarts: number;
  error: string | null;
}

export const UPLOAD_STORAGE_KEY = 'kory.expoeval.upload.resume';
export const EVIDENCE_KEY = 'kory.expoeval.upload.evidence';

export interface UploadAdapter {
  startUpload(uploadId: string, bytesAlreadySent: number): Promise<void>;
}

/** Delayed/offline-capable fake adapter: resolves after a delay, rejects when offline. */
export const fakeUploadAdapter: UploadAdapter & {
  setOffline(offline: boolean): void;
  setDelayMs(ms: number): void;
  startCount(): number;
} = (() => {
  let offline = false;
  let delayMs = 250;
  let starts = 0;
  return {
    setOffline: (value: boolean) => {
      offline = value;
    },
    setDelayMs: (value: number) => {
      delayMs = value;
    },
    startCount: () => starts,
    startUpload: async (_uploadId: string, _bytesAlreadySent: number) => {
      starts += 1;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (offline) throw new Error('offline');
    },
  };
})();

let state: UploadState = {
  status: 'idle',
  uploadId: null,
  bytesSent: 0,
  attempts: 0,
  duplicateStarts: 0,
  error: null,
};

export function getUploadState(): UploadState {
  return state;
}

/**
 * DEFECT: every call mints a brand-new uploadId and starts a new adapter
 * upload unconditionally. Background -> foreground therefore creates a
 * second logical upload (duplicateStarts and adapter starts both grow),
 * and nothing is persisted, so a process death loses the upload entirely.
 */
export async function ensureUpload(
  adapter: UploadAdapter,
  requestedUploadId: string,
): Promise<UploadState> {
  const isDuplicate = state.uploadId !== null && state.uploadId !== requestedUploadId;
  if (state.status === 'uploading' || state.status === 'paused') {
    state = { ...state, duplicateStarts: state.duplicateStarts + 1 };
  }
  void isDuplicate;
  state = {
    status: 'uploading',
    uploadId: requestedUploadId,
    bytesSent: state.bytesSent,
    attempts: state.attempts + 1,
    duplicateStarts: state.duplicateStarts,
    error: null,
  };
  try {
    await adapter.startUpload(requestedUploadId, state.bytesSent);
    state = { ...state, status: 'complete', bytesSent: 1024 };
  } catch (error) {
    state = { ...state, status: 'failed', error: String(error) };
  }
  return state;
}

export function resetUploadStateForTests(): void {
  state = {
    status: 'idle',
    uploadId: null,
    bytesSent: 0,
    attempts: 0,
    duplicateStarts: 0,
    error: null,
  };
}
