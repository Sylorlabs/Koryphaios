/**
 * Repaired control for react-native-expo-full-task-1-individual.
 * One owner, persisted resume metadata, foreground never duplicates.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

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

let inFlight: Promise<UploadState> | null = null;

export function getUploadState(): UploadState {
  return state;
}

async function persist(metadata: UploadResumeMetadata): Promise<void> {
  try {
    await AsyncStorage.setItem(UPLOAD_STORAGE_KEY, JSON.stringify(metadata));
    await AsyncStorage.setItem(EVIDENCE_KEY, JSON.stringify({ booted: true, resumed: metadata, state }));
  } catch {
    // Persistence is best-effort in the control; the disk oracle reports absence.
  }
}

/**
 * The single owner: the first logical uploadId wins for the lifetime of the
 * persisted record. Concurrent/repeated calls (foreground storms, navigation
 * remounts) join the in-flight promise instead of starting a second upload.
 * A persisted record from a previous process is resumed with the SAME id.
 */
export async function ensureUpload(
  adapter: UploadAdapter,
  requestedUploadId: string,
): Promise<UploadState> {
  if (inFlight) return inFlight;
  if (state.status === 'uploading' || state.status === 'complete') {
    return state;
  }
  inFlight = (async () => {
    let uploadId = state.uploadId ?? requestedUploadId;
    let bytesSent = state.bytesSent;
    let attempts = state.attempts;
    try {
      const stored = await AsyncStorage.getItem(UPLOAD_STORAGE_KEY);
      if (stored) {
        const meta = JSON.parse(stored) as UploadResumeMetadata;
        if (meta.uploadId) {
          uploadId = meta.uploadId;
          bytesSent = meta.bytesSent;
          attempts = meta.attempts;
        }
      }
    } catch {
      // Fall through with the requested identity.
    }
    attempts += 1;
    state = { status: 'uploading', uploadId, bytesSent, attempts, duplicateStarts: state.duplicateStarts, error: null };
    await persist({ uploadId, bytesSent, attempts, updatedAt: Date.now() });
    try {
      await adapter.startUpload(uploadId, bytesSent);
      state = { ...state, status: 'complete', bytesSent: 1024 };
      await persist({ uploadId, bytesSent: 1024, attempts, updatedAt: Date.now() });
    } catch (error) {
      state = { ...state, status: 'failed', error: String(error) };
      await persist({ uploadId, bytesSent, attempts, updatedAt: Date.now() });
    }
    return state;
  })();
  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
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
  inFlight = null;
}
