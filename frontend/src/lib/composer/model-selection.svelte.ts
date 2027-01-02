import { carryContextEstimate } from '@koryphaios/shared';
import { sessionStore } from '$lib/stores/sessions.svelte';
import { previewPreferenceStorage } from '$lib/utils/preview-preference-storage';
import { wsStore } from '$lib/stores/websocket.svelte';
import { toastStore } from '$lib/stores/toast.svelte';
import { parseProviderModelSelection } from '$lib/utils/model-config';
import { needsImageInputChoice } from '$lib/utils/image-input-fallback';
import { estimateCacheBreakImpact, formatCompactTokens } from '$lib/utils/cache-break-impact';
import { formatContextSize } from '$lib/utils/composer-format';
import type { ModelPickerOption } from '$lib/utils/model-picker-options';
import type { ImageAdmission } from './image-admission.svelte';
import type { ComposerAttachment } from './attachments.svelte';

export const MODEL_STORAGE_KEY = 'koryphaios-selected-model';

/** The fields cache-break and admission decisions read off a catalog entry. */
export interface ModelDefLike {
  costPerMInputTokens?: number;
  costPerMInputCached?: number;
}

interface ModelSelectionDeps {
  sessionId?: () => string;
  selectedModel: () => string;
  setSelectedModel: (value: string) => void;
  reasoningLevel: () => string;
  providerNames: () => string[];
  availableModels: () => ModelPickerOption[];
  currentProvider: () => string;
  findModelDef: (provider: string, model: string | undefined) => ModelDefLike | undefined;
  image: ImageAdmission;
  mediaItems: () => ComposerAttachment[];
  send: (message: string, model?: string, reasoningLevel?: string) => unknown;
  executeCommand: (command: string) => unknown;
  refreshFreebuffAccount: () => void;
  inspectProvider?: (provider: string) => void;
}

/**
 * Model selection orchestration: picker open/expanded state, the warm-cache
 * warning, image admission on switch, and the context-won't-fit dialog. The
 * bindable `selectedModel` itself stays in CommandInput so parents keep their
 * mirror.
 */
export function createModelSelection(deps: ModelSelectionDeps) {
  const resolveSessionId = () => deps.sessionId?.() ?? sessionStore.activeSessionId;
  let pickerOpen = $state(false);
  /** Provider the picker opens expanded on (the selected model's). */
  let expandedProvider = $state<string | undefined>(undefined);
  /** Set when the picker was opened to resolve an image attachment. */
  let visionOnly = $state(false);
  /** Set when the user picks a model whose window can't hold the current
   *  session context — they choose how to shrink it instead of a silent break. */
  let overflowWarning = $state<{
    value: string;
    label: string;
    window: number;
    used: number;
    sessionId: string | null;
  } | null>(null);
  let selectionGeneration = 0;

  function warnWarmCacheBreak(
    change: string,
    modelDef: ModelDefLike | undefined,
    compareWithCachedRate: boolean,
  ) {
    const impact = estimateCacheBreakImpact(
      wsStore.contextUsage.cachedInputTokens ?? 0,
      modelDef?.costPerMInputTokens,
      compareWithCachedRate ? modelDef?.costPerMInputCached : undefined,
    );
    if (!impact) return;

    let message = `${change} changes the prompt-cache identity. ~${formatCompactTokens(impact.cachedTokens)} warm input tokens will be re-read fresh on the next turn.`;
    if (impact.freshCostUsd !== undefined) {
      message += ` Estimated fresh input: $${impact.freshCostUsd.toFixed(4)}.`;
    }
    if (impact.incrementalCostUsd !== undefined) {
      message += ` About $${impact.incrementalCostUsd.toFixed(4)} more than the cached read.`;
    }
    toastStore.warning(message, { duration: 9_000 });
  }

  function apply(value: string) {
    if (value !== deps.selectedModel()) {
      const parsed = parseProviderModelSelection(value, deps.providerNames());
      if (parsed.provider) deps.inspectProvider?.(parsed.provider);
      warnWarmCacheBreak(
        `Switching to ${parsed.model ?? 'this model'}`,
        parsed.provider && parsed.model
          ? deps.findModelDef(parsed.provider, parsed.model)
          : undefined,
        false,
      );
    }
    const targetConsentKey = deps.image.consentKey(value);
    if (
      deps.image.omitConsents.size > 0 &&
      !(deps.image.omitConsents.size === 1 && deps.image.omitConsents.has(targetConsentKey))
    ) {
      deps.image.omitConsents = deps.image.omitConsents.has(targetConsentKey)
        ? new Set([targetConsentKey])
        : new Set();
    }
    if (
      deps.image.allowConsents.size > 0 &&
      !(deps.image.allowConsents.size === 1 && deps.image.allowConsents.has(targetConsentKey))
    ) {
      deps.image.allowConsents = deps.image.allowConsents.has(targetConsentKey)
        ? new Set([targetConsentKey])
        : new Set();
    }
    deps.setSelectedModel(value);
    pickerOpen = false;
    previewPreferenceStorage()?.setItem(MODEL_STORAGE_KEY, value);
    // The selectedModel effect is the single owner of preview requests. A
    // second call here used to race the effect and briefly replace the new
    // model's context meter with an older response.
  }

  async function select(value: string, allowContextOverflow = false) {
    const generation = ++selectionGeneration;
    const selectionSessionId = resolveSessionId();
    const target = deps.availableModels().find((m) => m.value === value);
    const usage = wsStore.contextUsage;
    const { provider } = parseProviderModelSelection(value, deps.providerNames());
    const used =
      provider && usage?.isReliable ? (carryContextEstimate(usage, provider)?.used ?? 0) : 0;
    if (!allowContextOverflow && target?.contextWindow && used > target.contextWindow) {
      pickerOpen = false;
      overflowWarning = {
        value,
        label: target.label,
        window: target.contextWindow,
        used,
        sessionId: selectionSessionId,
      };
      return;
    }
    if (deps.image.pending) return;
    deps.image.pending = true;
    const admissionAttachments = deps.mediaItems();
    try {
      const historicalImageCount = await deps.image.authoritativeContextImageCount(value);
      if (
        generation !== selectionGeneration ||
        resolveSessionId() !== selectionSessionId ||
        deps.mediaItems() !== admissionAttachments
      )
        return;
      const imageCount =
        historicalImageCount +
        admissionAttachments.filter((attachment) => attachment.type === 'image').length;
      if (
        target &&
        needsImageInputChoice(
          imageCount,
          target,
          deps.image.hasOmitConsent(value) || deps.image.hasAllowConsent(value),
        )
      ) {
        pickerOpen = false;
        deps.image.fallbackWarning = {
          sessionId: selectionSessionId,
          mode: 'model-switch',
          targetValue: value,
          targetLabel: target.label,
          imageCount,
        };
        return;
      }
      apply(value);
    } finally {
      deps.image.pending = false;
    }
  }

  function openPicker(forVisionOnly = false) {
    visionOnly = forVisionOnly;
    pickerOpen = true;
    deps.refreshFreebuffAccount();
    expandedProvider = deps.selectedModel()
      ? (parseProviderModelSelection(deps.selectedModel(), deps.providerNames()).provider ??
        deps.currentProvider())
      : undefined;
    deps.inspectProvider?.(expandedProvider ?? deps.currentProvider());
  }

  function overflowAskAgentPrune() {
    const w = overflowWarning;
    if (!w) return;
    overflowWarning = null;
    deps.send(
      `I want to switch to ${w.label}, which has a ~${formatContextSize(w.window)} context window, but this session currently uses ~${formatContextSize(w.used)} tokens. Please prune your context down below ${formatContextSize(w.window)}: run fetch_context (no arguments) to review what you did, then prune_context on everything nonessential. Keep only what's needed to continue.`,
      deps.selectedModel(),
      deps.reasoningLevel(),
    );
  }

  async function overflowSwitchModel() {
    const warning = overflowWarning;
    overflowWarning = null;
    if (warning && warning.sessionId === resolveSessionId()) {
      await select(warning.value, true);
    }
  }

  async function overflowCompact() {
    const warning = overflowWarning;
    overflowWarning = null;
    if (warning && warning.sessionId === resolveSessionId()) {
      await deps.executeCommand('/compact');
    }
  }

  async function overflowNewChat() {
    const w = overflowWarning;
    overflowWarning = null;
    await deps.executeCommand('/new');
    if (w) await select(w.value);
  }

  return {
    get pickerOpen() {
      return pickerOpen;
    },
    set pickerOpen(next: boolean) {
      pickerOpen = next;
    },
    get expandedProvider() {
      return expandedProvider;
    },
    get visionOnly() {
      return visionOnly;
    },
    get overflowWarning() {
      return overflowWarning;
    },
    set overflowWarning(next) {
      overflowWarning = next;
    },
    warnWarmCacheBreak,
    apply,
    select,
    openPicker,
    overflowSwitchModel,
    overflowAskAgentPrune,
    overflowCompact,
    overflowNewChat,
  };
}

export type ModelSelection = ReturnType<typeof createModelSelection>;
