import { sessionStore } from '$lib/stores/sessions.svelte';
import { toastStore } from '$lib/stores/toast.svelte';
import { apiFetch } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import { parseProviderModelSelection } from '$lib/utils/model-config';
import {
  forgetTrustedImageModel,
  hasTrustedImageModel,
  readRememberedImageInputMode,
  rememberImageInputMode,
  rememberTrustedImageModel,
  type ImageInputMode,
} from '$lib/utils/image-input-fallback';

export interface ImageFallbackWarning {
  sessionId: string | null;
  mode: 'model-switch' | 'send';
  targetValue: string;
  targetLabel: string;
  imageCount: number;
  historicalImageCount?: number;
  message?: string;
}

interface ImageAdmissionDeps {
  /** Static surfaces keep the preview entirely client-side. */
  disablePreviewRequests: () => boolean;
  providerNames: () => string[];
  selectedModel: () => string;
  /** Current composer text, used to finish a deferred send-mode warning. */
  value: () => string;
  visibleTranscriptImageCount: () => number;
  /** Historical image count used when the picker preview is current. */
  contextImageCount: () => number;
  setContextImagePreview: (preview: { sessionId: string; imageCount: number } | null) => void;
  applyModelSelection: (value: string) => void;
  dispatchSend: (
    trimmed: string,
    imageInputMode: ImageInputMode,
    historicalImageCount: number,
  ) => Promise<void> | void;
  openModelPicker: (visionOnly: boolean) => void;
}

/**
 * Image-capability admission: which provider/model may receive pixels, the
 * per-send one-shot consents, the authoritative transcript image count, and
 * the fallback dialog that asks before sending images to an unverified model.
 */
export function createImageAdmission(deps: ImageAdmissionDeps) {
  let pending = $state(false);
  // Non-persistent choices authorize the next send. Only "Remember my choice"
  // makes a capability correction durable for this exact provider/model.
  let oneShotOmitConsents = $state<Set<string>>(new Set());
  let oneShotAllowConsents = $state<Set<string>>(new Set());
  let fallbackWarning = $state<ImageFallbackWarning | null>(null);

  /**
   * Decisions that can withhold pixels always re-read the backend's active
   * provider context. The cached preview is UI telemetry and may be stale
   * after compaction, rewind, deletion, or an in-flight send.
   */
  async function authoritativeContextImageCount(modelValue: string): Promise<number> {
    if (deps.disablePreviewRequests()) return deps.visibleTranscriptImageCount();
    const sid = sessionStore.activeSessionId;
    const { provider, model } = parseProviderModelSelection(modelValue, deps.providerNames());
    if (!sid || !provider || !model) return deps.visibleTranscriptImageCount();
    try {
      const response = await apiFetch(apiUrl(`/api/sessions/${sid}/context/model-preview`), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, provider }),
      });
      const result = (await response.json()) as {
        error?: string;
        usage?: { hasImageAttachments?: boolean; imageAttachmentCount?: number };
      };
      if (!response.ok || !result.usage) {
        throw new Error(result.error || `Context preview failed (${response.status})`);
      }
      const imageCount =
        typeof result.usage.imageAttachmentCount === 'number'
          ? result.usage.imageAttachmentCount
          : result.usage.hasImageAttachments
            ? 1
            : 0;
      if (sessionStore.activeSessionId === sid) {
        deps.setContextImagePreview({ sessionId: sid, imageCount });
      }
      return imageCount;
    } catch (err: unknown) {
      console.debug(
        'Authoritative image context lookup failed:',
        err instanceof Error ? err.message : String(err),
      );
      // Fail closed. The active feed can overcount compacted rows, but it will
      // never silently send a known image to an unverified transport.
      return deps.visibleTranscriptImageCount();
    }
  }

  function consentKey(modelValue: string): string {
    return `${sessionStore.activeSessionId ?? 'new-session'}::${modelValue}`;
  }

  function hasOmitConsent(modelValue: string): boolean {
    const remembered = readRememberedImageInputMode(
      typeof localStorage === 'undefined' ? undefined : localStorage,
    );
    return remembered === 'omit' || oneShotOmitConsents.has(consentKey(modelValue));
  }

  function hasAllowConsent(modelValue: string): boolean {
    const storage = typeof localStorage === 'undefined' ? undefined : localStorage;
    return (
      hasTrustedImageModel(storage, modelValue) || oneShotAllowConsents.has(consentKey(modelValue))
    );
  }

  function grantAllowConsent(modelValue: string, remember: boolean, oneShot = false) {
    if (remember) {
      rememberTrustedImageModel(
        typeof localStorage === 'undefined' ? undefined : localStorage,
        modelValue,
      );
    } else if (oneShot) {
      oneShotAllowConsents = new Set([...oneShotAllowConsents, consentKey(modelValue)]);
    }
  }

  function grantOmitConsent(modelValue: string, remember: boolean, oneShot = false) {
    if (remember) {
      rememberImageInputMode(
        typeof localStorage === 'undefined' ? undefined : localStorage,
        'omit',
      );
    } else if (oneShot) {
      oneShotOmitConsents = new Set([...oneShotOmitConsents, consentKey(modelValue)]);
    }
  }

  function consumeOneShotOmitConsent(modelValue: string) {
    const key = consentKey(modelValue);
    if (!oneShotOmitConsents.has(key)) return;
    const next = new Set(oneShotOmitConsents);
    next.delete(key);
    oneShotOmitConsents = next;
  }

  function consumeOneShotAllowConsent(modelValue: string) {
    const key = consentKey(modelValue);
    if (!oneShotAllowConsents.has(key)) return;
    const next = new Set(oneShotAllowConsents);
    next.delete(key);
    oneShotAllowConsents = next;
  }

  function showOmitNotice(modelValue: string) {
    toastStore.warning('Sent without image input. Images remain visible in the transcript.', {
      duration: 8_000,
      actionLabel: 'Ask next time',
      action: () => {
        rememberImageInputMode(
          typeof localStorage === 'undefined' ? undefined : localStorage,
          'reject',
        );
        const next = new Set(oneShotOmitConsents);
        next.delete(consentKey(modelValue));
        oneShotOmitConsents = next;
      },
    });
  }

  function continueWithoutImageInput(remember: boolean) {
    const warning = fallbackWarning;
    if (!warning) return;
    fallbackWarning = null;
    if (warning.mode === 'model-switch') {
      // A non-persistent model-switch choice carries through only to the next
      // send, avoiding a second dialog without turning it into "don't ask".
      grantOmitConsent(warning.targetValue, remember, !remember);
      deps.applyModelSelection(warning.targetValue);
      toastStore.info(
        remember
          ? 'Model selected. Image input will be omitted until you choose Ask next time.'
          : 'Model selected. Image input will be omitted from the next send.',
      );
      return;
    }
    grantOmitConsent(warning.targetValue, remember);
    void deps.dispatchSend(
      warning.message ?? deps.value().trim(),
      'omit',
      warning.historicalImageCount ?? deps.contextImageCount(),
    );
  }

  function useImagesWithModel(remember: boolean) {
    const warning = fallbackWarning;
    if (!warning) return;
    fallbackWarning = null;
    if (
      warning.sessionId !== sessionStore.activeSessionId ||
      (warning.mode === 'send' && warning.targetValue !== deps.selectedModel())
    ) {
      return;
    }
    grantAllowConsent(warning.targetValue, remember, !remember);
    if (remember) {
      toastStore.success('Image support remembered for this model.', {
        duration: 8_000,
        actionLabel: 'Undo',
        action: () => {
          forgetTrustedImageModel(
            typeof localStorage === 'undefined' ? undefined : localStorage,
            warning.targetValue,
          );
        },
      });
    }
    if (warning.mode === 'model-switch') {
      deps.applyModelSelection(warning.targetValue);
      if (!remember) toastStore.info('Model selected. Images will be included in the next send.');
      return;
    }
    void deps.dispatchSend(
      warning.message ?? deps.value().trim(),
      'allow',
      warning.historicalImageCount ?? deps.contextImageCount(),
    );
  }

  function chooseVisionModelFromWarning() {
    fallbackWarning = null;
    // The click bubbles through the window-level outside-click handler. Open
    // after that event finishes so it cannot immediately close the picker.
    requestAnimationFrame(() => deps.openModelPicker(true));
  }

  return {
    get pending() {
      return pending;
    },
    set pending(next: boolean) {
      pending = next;
    },
    get omitConsents() {
      return oneShotOmitConsents;
    },
    set omitConsents(next: Set<string>) {
      oneShotOmitConsents = next;
    },
    get allowConsents() {
      return oneShotAllowConsents;
    },
    set allowConsents(next: Set<string>) {
      oneShotAllowConsents = next;
    },
    get fallbackWarning() {
      return fallbackWarning;
    },
    set fallbackWarning(next: ImageFallbackWarning | null) {
      fallbackWarning = next;
    },
    authoritativeContextImageCount,
    consentKey,
    hasOmitConsent,
    hasAllowConsent,
    grantAllowConsent,
    grantOmitConsent,
    consumeOneShotOmitConsent,
    consumeOneShotAllowConsent,
    showOmitNotice,
    continueWithoutImageInput,
    useImagesWithModel,
    chooseVisionModelFromWarning,
  };
}

export type ImageAdmission = ReturnType<typeof createImageAdmission>;
