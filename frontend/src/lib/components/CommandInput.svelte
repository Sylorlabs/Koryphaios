<script lang="ts">
  import type { DesktopButton } from '@koryphaios/shared';
  import type { SettingsTab } from '$lib/utils/settings-catalog';
  import { readableForeground } from '$lib/theme-contrast';
  import DesktopButtonFace from './DesktopButtonFace.svelte';
  import { desktopCustomization } from '$lib/stores/desktop-customization.svelte';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import {
    isAccountScopedModelId,
    isFreebuffCatalogModelId,
    unresolvedModelLabel,
  } from '$lib/utils/unresolved-model-label';
  import { clipboardMarkdown } from '$lib/utils/rich-paste';
  import Send from 'lucide-svelte/icons/send';
  import Zap from 'lucide-svelte/icons/zap';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import Square from 'lucide-svelte/icons/square';
  import Clipboard from 'lucide-svelte/icons/clipboard';
  import ClipboardList from 'lucide-svelte/icons/clipboard-list';
  import Mic from 'lucide-svelte/icons/mic';
  import Workflow from 'lucide-svelte/icons/workflow';
  import { isDemoMode, isPublicPreview } from '$lib/demo.svelte';
  import { previewPreferenceStorage } from '$lib/utils/preview-preference-storage';
  import { composerControlSync } from '$lib/composer/composer-control-api';
  import { selectionEquals, type ComposerControlSelection, type ControlSyncState, type RevisionedComposerSelection } from '$lib/composer/composer-control-sync';
  import { wsStore } from '$lib/stores/websocket.svelte';
  import { providersStore } from '$lib/stores/providers.svelte';
  import { shortcutStore } from '$lib/stores/shortcuts.svelte';
  import { formatShortcut } from '$lib/utils/platform';
  import { toolbarCollapse } from '$lib/utils/toolbar-density';
  import { agentSettingsStore } from '$lib/stores/agent-settings.svelte';
  import { skillInvocationStore } from '$lib/stores/skill-invocations.svelte';
  import {
    buildReasoningConfigFromLevels,
    findModelByTolerantId,
    largePasteThreshold,
    resolveReasoningLevel,
  } from '@koryphaios/shared';
  import ImageInputFallbackDialog from './ImageInputFallbackDialog.svelte';
  import FallbackChainButton from './fallback-chain/FallbackChainButton.svelte';
  import { buildModelPickerOptions, providerDisplayLabel } from '$lib/utils/model-picker-options';
  import ConfirmDialog from './ConfirmDialog.svelte';
  import {
    imageCapabilityIsUnproven,
    modelHasVerifiedImageInput,
    needsImageInputChoice,
    type ImageInputMode,
  } from '$lib/utils/image-input-fallback';
  import {
    loadStoredAccounts,
    resolveComposerAccount,
    getModelConfigurationWarning,
    parseProviderModelSelection,
  } from '$lib/utils/model-config';
  import { toastStore } from '$lib/stores/toast.svelte';
  import { isGuidedDemo } from '$lib/demo-flags';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { projectStore } from '$lib/stores/project.svelte';
  import GoalMode from './GoalMode.svelte';
  import GitBranchExample from 'lucide-svelte/icons/git-branch';
  import GitFork from 'lucide-svelte/icons/git-fork';
  import ChecklistPanel from './ChecklistPanel.svelte';
  import { parseGoalSlashCommand } from '$lib/utils/goal-actions';
  import { createComposerChecklists } from '$lib/composer/checklists.svelte';
  import GitWorkspaceControl from './GitWorkspaceControl.svelte';
  import {
    clearComposerDraft,
    loadComposerDraft,
    loadComposerDraftAttachments,
    saveComposerDraft,
    type ComposerDraftAttachment,
  } from '$lib/stores/composer-drafts';
  import {
    initialFusionSelection,
    initialSpeedTier,
    initialModelParameters,
    loadComposerPreference,
    saveComposerPreference,
  } from '$lib/stores/composer-preferences';
  import type {
    FusionCatalog,
    FusionSelection,
    ModelSpeedTier,
    ModelParameterDef,
    ModelParameterValues,
  } from '@koryphaios/shared';
  import {
    adjustFusionSelection,
    leadFastAvailable,
    parseFusionSlug,
  } from '@koryphaios/shared';
  import {
    loadComposerSessionState,
    saveComposerSessionState,
  } from '$lib/stores/composer-session-state';
  import CriticModeSelect from './CriticModeSelect.svelte';
  import { createApprovalPosture } from '$lib/composer/approval-posture.svelte';
  import PermissionPicker from '$lib/composer/PermissionPicker.svelte';
  import AgentModePicker from '$lib/composer/AgentModePicker.svelte';
  import ComposerAttachMenu from '$lib/composer/ComposerAttachMenu.svelte';
  import ComposerModelControl from '$lib/composer/ComposerModelControl.svelte';
  import MachinePicker from '$lib/composer/MachinePicker.svelte';
  import ComposerReasoningControl from '$lib/composer/ComposerReasoningControl.svelte';
  import ComposerMoreActionsMenu from '$lib/composer/ComposerMoreActionsMenu.svelte';
  import { createModelParameters } from '$lib/composer/model-parameters.svelte';
  import ModelParametersMenu from '$lib/composer/ModelParametersMenu.svelte';
  import { createContextPreview } from '$lib/composer/context-preview.svelte';
  import { createFreebuff } from '$lib/composer/freebuff.svelte';
  import { createInterruptedRun } from '$lib/composer/interrupted-run.svelte';
  import InterruptedRunBanner from '$lib/composer/InterruptedRunBanner.svelte';
  import { createSpeedTier } from '$lib/composer/speed-tier.svelte';
  import SpeedTierMenu from '$lib/composer/SpeedTierMenu.svelte';
  import { runStateStore } from '$lib/stores/run-state.svelte';
  import { createVoiceCapture } from '$lib/composer/voice-capture.svelte';
  import { voiceConductor } from '$lib/voice-conductor/conductor.svelte';
  import {
    createComposerAttachments,
    type ComposerAttachment,
  } from '$lib/composer/attachments.svelte';
  import ComposerAttachments from '$lib/composer/ComposerAttachments.svelte';
  import { createFusionState } from '$lib/composer/fusion.svelte';
  import FusionSlotPickers from '$lib/composer/FusionSlotPickers.svelte';
  import { isDeviceSessionKey } from '$lib/stores/device-routing.svelte';
  import { createComposerPicker } from '$lib/composer/picker.svelte';
  import ComposerPickerMenu from '$lib/composer/ComposerPickerMenu.svelte';
  import { createGoalComposer } from '$lib/composer/goal-composer.svelte';
  import GoalComposerPanel from '$lib/composer/GoalComposerPanel.svelte';
  import ContextOverflowDialog from '$lib/composer/ContextOverflowDialog.svelte';
  import { createImageAdmission } from '$lib/composer/image-admission.svelte';
  import {
    BUSY_SEND_ACTIONS,
    type BusySendAction,
    type ChatSendAction,
    type ComposerSendIntent,
  } from '$lib/composer/send-intent';
  import {
    createModelSelection,
    MODEL_STORAGE_KEY,
  } from '$lib/composer/model-selection.svelte';
  import { estimateCacheBreakImpact, formatCompactTokens } from '$lib/utils/cache-break-impact';

  export type Attachment = ComposerAttachment;

  interface Props {
    onSend: (
      message: string,
      model?: string,
      reasoningLevel?: string,
      attachments?: Attachment[],
      speedTier?: string,
      imageInputMode?: ImageInputMode,
      modelParameters?: ModelParameterValues,
      fusion?: FusionSelection,
      accountId?: string,
      intent?: ComposerSendIntent,
    ) => Promise<boolean> | boolean;
    busySendAction?: BusySendAction;
    queuePaused?: boolean;
    targetAgentId?: string;
    activeRunId?: string;
    onExecuteCommand?: (command: string) => Promise<boolean> | boolean;
    /** When true, the primary action is Steer when the composer has input and
     * Stop when it is empty. */
    isRunning?: boolean;
    /** A stop request is settling. Keep the composer in a stopping state even
     * if a terminal run.state arrives before the HTTP response. */
    isStopping?: boolean;
    /** Kory is parked — waiting on a background terminal or your answer. The
     *  owned wait must be answered or cancelled before another turn starts. */
    isWaiting?: boolean;
    /** What Kory is waiting on, e.g. "background terminal: dev-server". */
    waitingReason?: string;
    onStop?: () => void;
    onOpenSettings?: (
      section?: 'advanced' | SettingsTab,
      agentSection?: 'permissions',
    ) => void;
    onOpenWorkflows?: () => void;
    workflowStatus?: { name: string; stage: string; status: string; task: string };
    inputRef?: HTMLTextAreaElement;
    value?: string;
    slashCommands?: Array<{ command: string; label: string; description: string }>;
    fileMentions?: string[];
    onRefreshFileMentions?: (query?: string) => Promise<string[] | void>;
    /** When true, disables input because no project is open */
    disabled?: boolean;
    disabledMessage?: string;
    placeholder?: string;
    /** Optional preselected model for controlled surfaces such as the static demo. */
    initialModel?: string;
    /** Optional initial reasoning effort for controlled surfaces such as the static demo. */
    initialReasoningLevel?: string;
    /** Keep context preview entirely client-side on static surfaces with no backend. */
    disableModelPreviewRequests?: boolean;
    /** Bindable mirror of the composer's selected model (e.g. "claude:sonnet")
     *  so the parent can react to provider changes (e.g. to surface that CLI
     *  provider's native /commands in the slash picker). */
    selectedModel?: string;
    /** Bindable mirror of the current reasoning selection for cache prewarm routing. */
    selectedReasoningLevel?: string;
    interactionMode?: 'act' | 'plan';
    onInteractionModeChange?: (mode: 'act' | 'plan') => void;
    planReady?: boolean;
    planInSidebar?: boolean;
    onAdvancedGit?: (sessionId: string) => void;
    onApprovePlan?: () => void;
    /** Opaque session id used only to scope local unsent-draft recovery. */
    draftKey?: string;
    /** Explicit session id to bind this composer to (defaults to the active main session). */
    sessionId?: string;
    /** When non-empty (worker tab), the composer is pinned to that worker's
     *  own model instead of the active chat's selection ("provider:model"). */
    forcedModel?: string;
  }

  let {
    onSend,
    busySendAction = 'steer',
    queuePaused = false,
    targetAgentId,
    activeRunId,
    onExecuteCommand,
    isRunning = false,
    isStopping = false,
    isWaiting = false,
    waitingReason = '',
    onStop,
    onOpenSettings,
    onOpenWorkflows,
    workflowStatus,
    inputRef = $bindable(),
    value = $bindable(''),
    slashCommands = [],
    fileMentions = [],
    onRefreshFileMentions,
    disabled = false,
    disabledMessage = 'Open a project to start chatting',
    placeholder = 'Ask Koryphaios to inspect, explain, or change this project...',
    initialModel = '',
    initialReasoningLevel = '',
    disableModelPreviewRequests = false,
    selectedModel = $bindable(''),
    selectedReasoningLevel = $bindable(''),
    interactionMode = 'act',
    onInteractionModeChange,
    planReady = false,
    planInSidebar = false,
    onAdvancedGit,
    onApprovePlan,
    draftKey = 'welcome',
    sessionId,
    forcedModel = '',
  }: Props = $props();
  const targetSessionId = $derived(sessionId ?? sessionStore.activeSessionId);
  const durableOwner = $derived(
    !isDemoMode && !isPublicPreview && !targetAgentId && !forcedModel && targetSessionId &&
      !targetSessionId.startsWith('linked-') ? targetSessionId : '',
  );
  const durableServer = $derived(sessionStore.sessions?.find(item => item.id === durableOwner)?.composerControls);
  let durableState = $state<ControlSyncState>({status:'idle'});
  let durableApplied = $state('');
  $effect(() => {
    const owner = durableOwner;
    durableApplied = '';
    if (!owner) {
      durableState = {status:'idle'};
      return;
    }
    return composerControlSync.subscribe(owner, value => { durableState = value; });
  });
  $effect(() => {
    if (durableOwner && durableServer) composerControlSync.observe(durableOwner, durableServer);
  });
  $effect(() => {
    const owner = durableOwner;
    const confirmed = durableState.confirmed;
    const key = owner && confirmed ? owner + ':' + confirmed.revision : '';
    if (!key || !confirmed || durableState.status === 'saving' || key === durableApplied) return;
    durableApplied = key;
    untrack(() => restoreDurableControls(confirmed));
  });
  let _storedModel = isPublicPreview ? null : previewPreferenceStorage()?.getItem(MODEL_STORAGE_KEY) ?? null;
  if (_storedModel === 'auto') {
    previewPreferenceStorage()?.removeItem(MODEL_STORAGE_KEY);
    _storedModel = null;
  }
  // Bindable selectedModel: seeded from localStorage once, then kept in sync
  // with the parent so the composer's slash picker can surface the active CLI
  // provider's native /commands.
  // The seed intentionally reads only the *initial* prop values; demo surfaces
  // seed from initialModel instead of the last-used global model.
  untrack(() => {
    if (!selectedModel && !initialModel && _storedModel) selectedModel = _storedModel;
  });
  let hydratedDraftKey = $state<string | null>(null);
  // False while a restored draft's attachment payloads are still being read.
  let draftPayloadsReady = $state(true);
  let composerUnmounted = false;
  onDestroy(() => {
    composerUnmounted = true;
  });

  // The Freebuff account poll, per-model rate labels, and this session's
  // active-turn countdown live in the freebuff composable.
  const freebuff = createFreebuff({
    sessionId: () => targetSessionId,
    providerNames: () => providerNames,
    findModelDef,
  });

  // The model-preview round trip, its abort/generation guards, and the
  // session-scoped optimistic image count live in the context-preview
  // composable.
  const contextPreview = createContextPreview({
    sessionId: () => targetSessionId,
    selectedModel: () => selectedModel,
    availableModels: () => availableModels,
    providerNames: () => providerNames,
    managerSelected: () => !targetAgentId,
    disablePreviewRequests: () => disableModelPreviewRequests,
  });

  function currentDraftKey(): string {
    return draftKey.trim() || 'welcome';
  }

  // Reference identity tracks edits even when the user changes text back to the
  // same value. It also lets an acknowledgment clear its original inactive draft.
  interface DraftVersion { text: string; attachments: Attachment[] }
  const draftVersions = new Map<string, DraftVersion>();

  function observeDraft(key: string): DraftVersion {
    const prior = draftVersions.get(key);
    if (prior?.text === value && prior.attachments === media.items) return prior;
    const next = { text: value, attachments: media.items };
    draftVersions.set(key, next);
    return next;
  }

  function clearSentDraft(key: string, submitted: DraftVersion): void {
    if (!composerUnmounted && hydratedDraftKey === key) {
      if (observeDraft(key) === submitted) clearCurrentDraft();
    } else if (draftVersions.get(key) === submitted) {
      if (!isPublicPreview) clearComposerDraft(key);
      draftVersions.delete(key);
    }
  }

  function clearCurrentDraft() {
    value = '';
    media.items = [];
    if (!isPublicPreview) void clearComposerDraft(currentDraftKey());
    resizeToMin();
  }

  // One composer instance survives chat switching. Persist the outgoing draft
  // before loading the next *session-scoped* draft so work cannot bleed from
  // one chat into another or disappear during a renderer relaunch.
  $effect(() => {
    const nextKey = currentDraftKey();
    if (hydratedDraftKey === nextKey) return;
    // The restricted preview's parent owns the scripted, in-memory prompt.
    // Never restore or save a browser draft, open attachments, or replace that
    // prompt with an ambient draft when switching fictional sample chats.
    if (isPublicPreview) {
      hydratedDraftKey = nextKey;
      draftPayloadsReady = true;
      media.items = [];
      if (!forcedModel) restoreComposerControls(nextKey);
      return;
    }
    const previousKey = hydratedDraftKey;
    hydratedDraftKey = nextKey;
    if (previousKey !== null && draftPayloadsReady) {
      observeDraft(previousKey);
      void saveComposerDraft(previousKey, value, media.items as ComposerDraftAttachment[]);
    }
    const recovered = loadComposerDraft(nextKey);
    // Text is available immediately; attachment payloads live on disk and are
    // read back asynchronously. Saving is suspended until they land, so a save
    // triggered by this restore cannot overwrite the draft with no images.
    draftPayloadsReady = false;
    value = recovered.text;
    media.items = recovered.attachments as Attachment[];
    void loadComposerDraftAttachments(nextKey).then((stored) => {
      if (composerUnmounted || hydratedDraftKey !== nextKey) return;
      if (stored.length > 0) {
        media.items =
          media.items.length > 0
            ? [...(stored as Attachment[]), ...media.items]
            : (stored as Attachment[]);
      }
      draftPayloadsReady = true;
    });
    // Controls (model, effort, fast mode) are chat-scoped too: restore the
    // incoming chat's own saved controls instead of keeping the previous
    // chat's picker. Worker tabs pin the model and restore on unpin.
    if (!forcedModel) restoreComposerControls(nextKey);
  });

  // ─── Per-chat composer controls (model, reasoning effort, fast mode) ────────
  // A model id whose preference restore must be skipped once: chat-scoped
  // controls win over the model's global defaults right after a restore.
  let suppressPreferenceRestoreFor = $state('');
  let lastForcedModel = $state('');

  function restoreComposerControls(scope: string) {
    const confirmed = durableOwner === scope ? durableServer ?? composerControlSync.read(scope).confirmed : undefined;
    if (confirmed) {
      restoreDurableControls(confirmed);
      return;
    }
    selectedAccountsByProvider = loadStoredAccounts();
    const saved = loadComposerSessionState(scope);
    // The public build stores sample controls in this renderer's transient
    // preference map, already keyed by chat. Restore that exact sample chat
    // (or its seeded defaults), never the outgoing chat or desktop storage.
    if (isPublicPreview) {
      const model = saved.model ?? initialModel;
      selectedModel = model;
      restoredComposerPreferenceFor = model;
      suppressPreferenceRestoreFor = '';
      reasoningLevel = saved.reasoningLevel ?? (initialReasoningLevel || 'medium');
    } else if (saved.model) {
      suppressPreferenceRestoreFor = saved.model;
      if (saved.model !== selectedModel) selectedModel = saved.model;
    } else {
      suppressPreferenceRestoreFor = '';
      // This chat never picked a model: fall back to the last model used
      // anywhere so the picker isn't empty, matching brand-new chats.
      try {
        const lastUsed = previewPreferenceStorage()?.getItem(MODEL_STORAGE_KEY) ?? null;
        if (lastUsed && lastUsed !== selectedModel) selectedModel = lastUsed;
      } catch {}
    }
    if (!isPublicPreview) {
      reasoningLevel = saved.reasoningLevel ?? (initialReasoningLevel || 'medium');
    }
    let scopeDef = findModelDef(currentProvider, currentModel);
    // A chat saved on a legacy per-pairing `devin:fusion-…` id restores onto
    // the single `devin:fusion` model with its slot selection prefilled.
    if (
      scopeDef?.fusion &&
      currentModel &&
      currentModel !== 'fusion' &&
      currentModel.startsWith('fusion-')
    ) {
      const legacySel = parseFusionSlug(currentModel);
      selectedModel = `${currentProvider}:${scopeDef.id}`;
      scopeDef = findModelDef(currentProvider, currentModel);
      if (legacySel) fusion.selection = legacySel;
      // The canonical model id differs from the saved legacy id — retarget the
      // suppress flag so the preference-restore effect doesn't overwrite the
      // parsed slot prefill with the model's global defaults.
      suppressPreferenceRestoreFor = selectedModel;
    }
    fusion.selection ??= initialFusionSelection(saved, scopeDef?.fusion);
    speed.tier = scopeDef?.speedTiers
      ? initialSpeedTier(saved, scopeDef.speedTiers)
      : (saved.speedTier ?? null);
    speed.pendingLegacy = !scopeDef?.speedTiers && saved.speedTier !== null && saved.fastMode === true;
    params.values = initialModelParameters(saved, scopeDef?.parameters);
  }

  // A worker tab pins the composer to that worker's own model. Leaving the tab
  // hands the composer back to the chat, which restores the chat's saved
  // controls instead of keeping the worker's model.
  $effect(() => {
    const next = forcedModel;
    if (next === lastForcedModel) return;
    const wasForced = !!lastForcedModel;
    lastForcedModel = next;
    if (next) {
      if (next !== selectedModel) selectedModel = next;
    } else if (wasForced) {
      restoreComposerControls(currentDraftKey());
    }
  });

  // Persist control changes into the active chat's scope so each chat keeps
  // its own picker state across switches and reloads. Worker-tab pinning must
  // never leak the worker's model into the chat's scope.
  $effect(() => {
    const scope = currentDraftKey();
    if (hydratedDraftKey !== scope) return;
    if (forcedModel || !selectedModel) return;
    saveComposerSessionState(scope, {
      model: selectedModel,
      reasoningLevel,
      speedTier: speed.tier,
      modelParameters: params.values,
      // The don't-overwrite-while-def-unknown rule: while the catalog can't
      // confirm devin:fusion, keep the chat's stored slot selection.
      fusion:
        fusion.selection ??
        (currentModel === 'fusion' && !fusion.catalog
          ? loadComposerSessionState(scope).fusion
          : undefined),
    });
  });

  $effect(() => {
    if (isPublicPreview) return;
    const key = currentDraftKey();
    if (hydratedDraftKey !== key || !draftPayloadsReady) return;
    // A save in flight must not be abandoned on the next keystroke: the draft
    // is the user's work, so every autosave is allowed to land.
    observeDraft(key);
    void saveComposerDraft(key, value, media.items as ComposerDraftAttachment[]);
  });

  // Which models may see pixels, the per-send one-shot consents, the
  // authoritative transcript image count, and the unverified-model fallback
  // dialog all live in the image-admission composable.
  const image = createImageAdmission({
    sessionId: () => targetSessionId,
    disablePreviewRequests: () => disableModelPreviewRequests,
    providerNames: () => providerNames,
    selectedModel: () => selectedModel,
    visibleTranscriptImageCount,
    setContextImagePreview: contextPreview.setImagePreview,
    applyModelSelection: (modelValue) => modelSel.apply(modelValue),
    openModelPicker: (visionOnly) => modelSel.openPicker(visionOnly),
  });
  // File/drop/clipboard reads, the 15 MB media budget, and the lightbox
  // preview live in the attachments composable.
  const media = createComposerAttachments({
    sessionId: () => targetSessionId,
    draftKey: () => draftKey,
    queueBlocked: () => disabled || image.pending,
    admissionPending: () => image.pending,
  });

  // Microphone dictation, push-to-talk holds, the conductor route, the consent
  // sheet, and audio-file transcription live in the voice-capture composable.
  const voice = createVoiceCapture({
    appendTranscription,
    inputBlocked: () => disabled || image.pending || !!configurationWarning,
    // Voice mode follows the caret. This textarea is the fallback target, not a
    // forced one: the field the user is typing in takes the transcript instead.
    composerElement: () => inputRef ?? null,
    admissionPending: () => image.pending,
    draftContext: () => `${targetSessionId}|${draftKey}`,
    hasAttachment: (attachment) => media.items.includes(attachment as Attachment),
    removeAttachment: (attachment) => {
      media.items = media.items.filter((item) => item !== attachment);
    },
    openVoiceSettings: () => onOpenSettings?.('voice'),
  });

  // Picker open/expanded state, warm-cache warnings, image admission on
  // switch, and the context-won't-fit dialog live in model-selection. The
  // bindable selectedModel itself stays here so parents keep their mirror.
  const modelSel = createModelSelection({
    sessionId: () => targetSessionId,
    selectedModel: () => selectedModel,
    setSelectedModel: (next) => {
      selectedModel = next;
      commitHumanControls(true);
    },
    reasoningLevel: () => reasoningLevel,
    providerNames: () => providerNames,
    availableModels: () => availableModels,
    currentProvider: () => currentProvider,
    findModelDef,
    image,
    mediaItems: () => media.items,
    send: (message) => sendReply(message),
    executeCommand: (command) => onExecuteCommand?.(command),
    refreshFreebuffAccount: freebuff.refresh,
    inspectProvider: (provider) => {
      if (!isPublicPreview) providersStore.inspectModelCatalog(provider);
    },
  });
  // The docked checklist panel's reveal/dismiss rules and the
  // `kory:checklist-action` command listener live in the composable.
  const checklists = createComposerChecklists(() => targetSessionId);
  async function executeOwnedCommand(command: string): Promise<boolean> {
    const match = /^\/checklists?(?:\s+(.*))?$/is.exec(command.trim());
    if (match) {
      await checklists.execute(match[1] ?? '');
      return true;
    }
    const goalMatch = /^\/goal(?:\s+(.*))?$/is.exec(command.trim());
    if (goalMatch) {
      const request = parseGoalSlashCommand((goalMatch[1] ?? '').trim().split(/\s+/).filter(Boolean));
      if (request.action === 'goal_create') {
        goal.openRequest(request);
        return true;
      }
      if (targetSessionId !== sessionStore.activeSessionId) {
        toastStore.info('Open the side chat as a main tab to view or steer its goals.');
        return true;
      }
    }
    return (await onExecuteCommand?.(command)) ?? false;
  }

  const goal = createGoalComposer(() => targetSessionId, () => selectedModel);
  $effect(() => {
    if (!selectedModel && initialModel) selectedModel = initialModel;
  });

  // Permission presets are workspace settings. Load them for the composer
  // itself (not only after Settings is opened) and refresh on project changes.
  $effect(() => {
    projectStore.currentPath;
    void agentSettingsStore.loadSettings();
  });

  let skillInvocationContextKey = $derived(
    sessionStore.sessions?.find((session) => session.id === targetSessionId)
      ?.workingDirectory ||
      projectStore.requestPath ||
      projectStore.currentPath ||
      '',
  );

  $effect(() => {
    void skillInvocationStore.load(skillInvocationContextKey);
  });

  function providerLabel(provider: string): string {
    return providerDisplayLabel(provider);
  }

  // Reasoning state - now tracks provider AND model
  let reasoningLevel = $state(untrack(() => initialReasoningLevel || 'medium'));
  let showReasoningMenu = $state(false);
  let restoredComposerPreferenceFor = $state('');

  $effect(() => {
    selectedReasoningLevel = reasoningLevel;
  });

  let fallbackProvider = $derived.by(() => {
    const preferred = wsStore.providers.find(
      (p) => p.enabled && (p.adapterAvailable ?? p.authenticated),
    );
    return preferred?.name ?? 'anthropic';
  });

  let providerNames = $derived(wsStore.providers.map((p) => p.name));

  let currentProvider = $derived(
    !selectedModel
      ? fallbackProvider
      : (parseProviderModelSelection(selectedModel, providerNames).provider ?? fallbackProvider),
  );
  let currentModel = $derived(parseProviderModelSelection(selectedModel, providerNames).model);
  /** The model finished its answer and the run is settling follow-up work
   *  (critic, checkpoint). Stop still works, but nothing is being written. */
  let isFinalizing = $derived(
    isRunning && runStateStore.getPhase(targetSessionId) === 'finalizing',
  );
  // The restart-resume banner's detection, dismissal, and resume draft swap
  // live in the interrupted-run composable.
  const interrupted = createInterruptedRun({
    sessionId: () => targetSessionId,
    isRunning: () => isRunning,
    isWaiting: () => isWaiting,
    value: () => value,
    setValue: (next) => {
      value = next;
    },
    send: () => send(),
  });

  /** A model's own live-reported effort levels (e.g. Codex's supported_reasoning_levels)
   *  are the sole source of reasoning config. There are no static fallback tables —
   *  if the provider doesn't report reasoningLevels for a model, the picker is not shown. */
  function findModelDef(
    provider: string,
    model: string | undefined,
  ):
    | {
        id: string;
        name?: string;
        reasoningLevels?: string[];
        canReason?: boolean;
        supportsFastMode?: boolean;
        supportsAttachments?: boolean;
        speedTiers?: ModelSpeedTier[];
        parameters?: ModelParameterDef[];
        fusion?: FusionCatalog;
        vision?: boolean;
        accountId?: string;
        apiModelId?: string;
        freebuckCost?: number;
        costPerMInputTokens?: number;
        costPerMInputCached?: number;
      }
    | undefined {
    if (!model) return undefined;
    const p = wsStore.providers.find((p) => p.name === provider);
    const catalog = (p as any)?.allAvailableModels as
      | Array<{
          id: string;
          reasoningLevels?: string[];
          canReason?: boolean;
          supportsFastMode?: boolean;
          supportsAttachments?: boolean;
          speedTiers?: ModelSpeedTier[];
          parameters?: ModelParameterDef[];
          fusion?: FusionCatalog;
          vision?: boolean;
          accountId?: string;
          apiModelId?: string;
          freebuckCost?: number;
          costPerMInputTokens?: number;
          costPerMInputCached?: number;
          name?: string;
          /** Superseded ids (e.g. Antigravity's per-effort slugs) that now
           *  resolve to this model, so a selection saved before a catalog
           *  collapse still resolves to a real model. */
          aliases?: string[];
        }>
      | undefined;
    // Tolerant fallback: `:free` routes, a provider name inside the id, and
    // dot/dash/underscore variants all resolve to the catalog entry.
    if (provider === 'codex') return catalog?.find((item) => item.id === model || item.aliases?.includes(model));
    return findModelByTolerantId(catalog, model, [provider]);
  }

  function effectiveReasoningConfig(provider: string, model: string | undefined) {
    const def = findModelDef(provider, model);
    // Levels the provider/CLI/models.dev reported for this exact model are
    // authoritative — including an explicit [] meaning "this model has NO
    // effort control". No static fallback; no canReason guess.
    if (Array.isArray(def?.reasoningLevels)) {
      return buildReasoningConfigFromLevels(def.reasoningLevels);
    }
    return null;
  }

  let reasoningConfig = $derived(
    !selectedModel ? null : effectiveReasoningConfig(currentProvider, currentModel),
  );
  let reasoningSupported = $derived(
    !!selectedModel && !!reasoningConfig && reasoningConfig.options.length > 0,
  );
  let reasoningIsValid = $derived(
    !!reasoningLevel &&
      !!reasoningConfig &&
      reasoningConfig.options.some((o) => o.value === reasoningLevel),
  );

  // Effort and Fast/Priority are model capabilities, so retain them per exact
  // selected model rather than applying an unsupported choice to another
  // provider. The live catalog below still wins if a model's capabilities
  // changed since the preference was written.
  $effect(() => {
    const model = selectedModel;
    if (!model || model === restoredComposerPreferenceFor) return;
    restoredComposerPreferenceFor = model;
    // A chat restoring its own saved controls must not be overridden by the
    // model's global defaults.
    if (suppressPreferenceRestoreFor === model) {
      suppressPreferenceRestoreFor = '';
      return;
    }
    // A sample model choice must not import another sample chat's global
    // model defaults. Exact chat controls are restored above.
    const saved = isPublicPreview ? {} : loadComposerPreference(model);
    if (saved.reasoningLevel && !isPublicPreview) reasoningLevel = saved.reasoningLevel;
    const def = findModelDef(currentProvider, currentModel);
    speed.tier = def?.speedTiers
      ? initialSpeedTier(saved, def.speedTiers)
      : (saved.speedTier ?? null);
    speed.pendingLegacy = !def?.speedTiers && saved.speedTier !== null && saved.fastMode === true;
    params.values = initialModelParameters(saved, def?.parameters);
    fusion.selection = initialFusionSelection(saved, def?.fusion);
    fusion.adjustedNote = null;
  });

  $effect(() => {
    if (!reasoningConfig || reasoningConfig.options.length === 0) return;
    const next = resolveReasoningLevel(
      reasoningLevel,
      reasoningConfig.options.map((o) => o.value),
    );
    if (next !== reasoningLevel) reasoningLevel = next;
  });
  $effect(() => {
    const model = selectedModel;
    if (!model || !reasoningIsValid) return;
    saveComposerPreference(model, { reasoningLevel });
  });

  // The Fast/Priority chip (vendor-confirmed faster serving tiers on the
  // model's catalog entry) lives in the speed-tier composable; the composer
  // reads `speed.tier`/`speed.tiers` for restore, `/fast`, and send.
  const speed = createSpeedTier({
    selectedModel: () => selectedModel,
    tiers: () => findModelDef(currentProvider, currentModel)?.speedTiers,
    onUserEdit: commitHumanControls,
  });

  function inspectModelCatalog() {
    if (!isPublicPreview && selectedModel) providersStore.inspectModelCatalog(currentProvider);
  }

  // Model settings (provider-reported tunable parameters) live in the
  // model-parameters composable; the composer reads `params.values` for
  // restore and `params.sanitized` for send.
  const params = createModelParameters({
    selectedModel: () => selectedModel,
    defs: () => findModelDef(currentProvider, currentModel)?.parameters ?? [],
    onUserEdit: commitHumanControls,
  });

  // Devin Fusion pairing state lives in the fusion composable; the composer
  // only reads `fusion.catalog`/`fusion.selection` for send + restore.
  const fusion = createFusionState({
    catalog: () => findModelDef(currentProvider, currentModel)?.fusion,
    selectedModel: () => selectedModel,
    onUserEdit: commitHumanControls,
  });

  // Per-chat approval posture (permission preset, agent execution mode, critic
  // mode, worktree isolation): pending/optimistic overrides, the project-default
  // fan-out, and the pre-session carry all live in the posture composable.
  const posture = createApprovalPosture({
    scope: () => currentDraftKey(),
    sessionId: () => targetSessionId,
    selectedModel: () => selectedModel,
    currentProvider: () => currentProvider,
    providerLabel,
    openPermissionSettings: () => onOpenSettings?.('agent', 'permissions'),
  });

  /** "200k" / "1M" / "272k" — compact real context window for the picker. */

  let availableModels = $derived(buildModelPickerOptions(wsStore.providers, providerLabel));

  /** The picker's catalog: everything, or only image-capable models when the
   *  picker was opened to resolve an image attachment. */
  let pickerOptions = $derived(
    modelSel.visionOnly
      ? availableModels.filter(
          (model) => modelHasVerifiedImageInput(model) || image.hasAllowConsent(model.value),
        )
      : availableModels,
  );


  let selectedModelLabel = $derived.by(() => {
    if (!selectedModel) return 'Select model';
    const parsed = parseProviderModelSelection(selectedModel, providerNames);
    if (!parsed.model || !parsed.provider) return selectedModel;
    const modelDef = findModelDef(parsed.provider, parsed.model);
    if (modelDef?.name) return `(${providerLabel(parsed.provider)}) ${modelDef.name}`;
    return unresolvedModelLabel(providerLabel(parsed.provider), parsed.model);
  });
  let selectedAccountsByProvider = $state<Record<string, string>>(loadStoredAccounts());

  let activatingAccounts = $state(new Set<string>());

  function handleSelectAccount(provider: string, accountId: string) {
    // Selection is local to this composer; only the recipient's versioned
    // control record is mutated. Never switch a provider's global account.
    selectedAccountsByProvider = { ...selectedAccountsByProvider, [provider]: accountId };
    if (provider === currentProvider) commitHumanControls();
  }

  let currentProviderAccounts = $derived(
    currentProvider
      ? (wsStore.providers.find((entry) => entry.name === currentProvider)?.accounts ?? [])
      : [],
  );
  const composerAccount = $derived(resolveComposerAccount(
    wsStore.providers,
    selectedModel,
    selectedAccountsByProvider[currentProvider],
    !!(selectedAccountsByProvider[currentProvider] || (durableOwner && durableState.confirmed)),
  ));
  const activeAccountId = $derived(composerAccount.accountId);
  const accountWarning = $derived(
    activatingAccounts.has(currentProvider) ? 'Switching provider accounts…' : composerAccount.warning,
  );

  const configurationWarning = $derived(
    disabled ? null : durableState.error ?? accountWarning ??
      (durableOwner && activeAccountId &&
       activeAccountId !== wsStore.providers.find(p => p.name === currentProvider)?.activeAccountId
        ? null // The server validates this chat's pinned account and model, not another account's catalog.
        : getModelConfigurationWarning(wsStore.providers, selectedModel)),
  );

  function restoreDurableControls(controls: RevisionedComposerSelection) {
    const modelValue = `${controls.provider}:${controls.model}`;
    suppressPreferenceRestoreFor = modelValue;
    selectedModel = modelValue;
    reasoningLevel = controls.reasoningLevel ?? (initialReasoningLevel || 'medium');
    speed.tier = controls.speedTier ?? null;
    speed.pendingLegacy = controls.speedTier === undefined && controls.fastMode === true;
    params.values = { ...(controls.modelParameters ?? {}) };
    fusion.selection = controls.fusion ? { ...controls.fusion } : null;
    fusion.adjustedNote = null;
    selectedAccountsByProvider = controls.accountId ? { [controls.provider]: controls.accountId } : {};
  }

  function captureControls(modelChanged = false): ComposerControlSelection | undefined {
    const parsed = parseProviderModelSelection(selectedModel, providerNames);
    if (!parsed.provider || !parsed.model) return undefined;
    const owner = durableOwner;
    const confirmed = owner ? composerControlSync.read(owner).confirmed : undefined;
    const sameModel = confirmed?.provider === parsed.provider && confirmed.model === parsed.model;
    const pref = modelChanged ? loadComposerPreference(selectedModel) : undefined;
    const fallbackAccount = !confirmed || !sameModel
      ? wsStore.providers.find(p => p.name === parsed.provider)?.activeAccountId : undefined;
    const accountId = selectedAccountsByProvider[parsed.provider] ?? fallbackAccount;
    return {
      provider:parsed.provider, model:parsed.model, ...(accountId ? {accountId} : {}),
      ...((pref?.reasoningLevel || reasoningLevel) ? {reasoningLevel:pref?.reasoningLevel || reasoningLevel} : {}),
      speedTier: modelChanged ? pref?.speedTier ?? null : speed.tier,
      modelParameters: modelChanged ? { ...(pref?.modelParameters ?? {}) } : { ...params.values },
      ...(modelChanged
        ? (pref?.fusion ? {fusion:{ ...pref.fusion }} : {})
        : (fusion.selection && (fusion.catalog || parsed.model === 'fusion') ? {fusion:{ ...fusion.selection }} : {})),
      ...((sameModel ? confirmed?.contextWindow : pref?.contextWindow) !== undefined
        ? {contextWindow: sameModel ? confirmed?.contextWindow : pref?.contextWindow} : {}),
    };
  }

  function commitHumanControls(modelChanged = false) {
    const owner = durableOwner;
    if (!owner) return;
    // Capture before yielding so a rapid tab switch cannot redirect the edit.
    const captured = captureControls(modelChanged);
    const observedRevision = composerControlSync.read(owner).confirmed?.revision ?? 0;
    if (!captured) return;
    if (!modelChanged) {
      composerControlSync.edit(owner, captured, observedRevision);
      return;
    }
    // Model-dependent reasoning/speed settings settle after Svelte restores the
    // vendor catalog. If the user leaves first, retain the captured owner.
    void tick().then(() => {
      const current = durableOwner === owner ? captureControls() : undefined;
      composerControlSync.edit(owner, current?.model === captured.model &&
        current.provider === captured.provider ? current : captured, observedRevision);
    });
  }

  $effect(() => {
    const owner = durableOwner;
    const sessionExists = !!sessionStore.sessions?.some(item => item.id === owner);
    if (!owner || !sessionExists || hydratedDraftKey !== currentDraftKey() || currentDraftKey() !== owner ||
        durableServer || durableState.status !== 'idle' ||
        durableState.confirmed || !selectedModel || configurationWarning) return;
    const choice = captureControls();
    if (choice) untrack(() => composerControlSync.seed(owner, choice));
  });

  /** Shown strictly on the hover tooltip when a provider has more than one account,
   *  never on the surface-level pill. */
  let activeAccountLabel = $derived.by(() => {
    if (currentProviderAccounts.length <= 1 || !activeAccountId) return undefined;
    return currentProviderAccounts.find((account) => account.id === activeAccountId)?.label;
  });

  /** The composer button sits next to the provider's icon, so it names only the
   *  model; the tooltip and announcements keep the provider-qualified label. */
  let selectedModelShortLabel = $derived.by(() => {
    if (!selectedModel) return 'Select model';
    const parsed = parseProviderModelSelection(selectedModel, providerNames);
    if (!parsed.model || !parsed.provider) return selectedModel;
    return (
      findModelDef(parsed.provider, parsed.model)?.name ??
      unresolvedModelLabel(providerLabel(parsed.provider), parsed.model)
    );
  });

  // Cooldown to prevent duplicate sends (double Enter, key repeat, double-click)

  function getCaretPosition(): number {
    return inputRef?.selectionStart ?? value.length;
  }

  // `@` mentions and `/` commands+skills: the trigger watcher, candidate
  // lists and pick application live in the picker composable.
  const picker = createComposerPicker({
    value: () => value,
    setValue: (next) => {
      value = next;
    },
    caretPosition: () => getCaretPosition(),
    fileMentions: () => fileMentions,
    computerSession: () => {
      const session = targetSessionId || '';
      return !isPublicPreview &&
        agentSettingsStore.settings?.computerUse?.enabled &&
        !isDeviceSessionKey(session)
        ? session
        : null;
    },
    attachWindow: (item, screenshot) => {
      if (disabled || image.pending || composerUnmounted) return false;
      void media.queueWindowScreenshot(screenshot, item.label);
      return true;
    },
    slashCommands: () => slashCommands,
    refreshFileMentions: (query) => onRefreshFileMentions?.(query) ?? Promise.resolve(),
    executeCommand: executeOwnedCommand,
    focusComposer,
    setSelectionRange: (start, end) => inputRef?.setSelectionRange(start, end),
    resizeToMin,
    skillContextKey: () => skillInvocationContextKey,
  });

  async function focusComposer() {
    await Promise.resolve();
    inputRef?.focus();
  }

  async function executeSlashIfNeeded(): Promise<boolean> {
    const trimmed = value.trim();
    if (!trimmed.startsWith('/')) return false;
    const fast = trimmed.match(/^\/fast(?:\s+(on|off|status))?$/i);
    if (fast) {
      const arg = fast[1]?.toLowerCase();
      if (fusion.catalog && fusion.selection) {
        // Fusion owns its Fast switch on slot 1 (`leadFast`); the sidekick's
        // -priority tier follows automatically per the pairing matrix.
        const sel = fusion.selection;
        if (arg === 'status') {
          toastStore.info(`Fusion 1 Fast is ${sel.leadFast ? 'on' : 'off'}.`);
        } else if (
          (arg === 'on' || !arg) &&
          !sel.leadFast &&
          !leadFastAvailable(fusion.catalog, sel.lead, sel.sidekick, sel.sidekickEffort) &&
          !fusion.anyFastPairing
        ) {
          toastStore.error('Devin offers no fast pairing for this lead.');
        } else {
          const nextFast = arg === 'on' ? true : arg === 'off' ? false : !sel.leadFast;
          const adjusted = adjustFusionSelection(
            fusion.catalog,
            { ...sel, leadFast: nextFast },
            'leadFast',
          );
          fusion.selection = adjusted.selection;
          commitHumanControls();
          toastStore.info(
            adjusted.adjustedNote ??
              (nextFast ? 'Fusion 1 Fast enabled.' : 'Fusion 1 Fast disabled.'),
          );
        }
        value = '';
        resizeToMin();
        return true;
      }
      if (speed.tiers.length === 0) {
        toastStore.error('This model offers no alternate service modes.');
      } else if (arg === 'status') {
        const selected = speed.active ?? speed.defaultTier;
        toastStore.info(selected ? `${selected.label}. ${selected.description}` : 'Using the provider default.');
      } else if (arg === 'on') {
        speed.tier = speed.tiers[0].id;
        commitHumanControls();
        toastStore.info(`${speed.tiers[0].label} enabled. ${speed.tiers[0].description}`);
      } else if (arg === 'off') {
        speed.tier = null;
        commitHumanControls();
        toastStore.info(`Service mode set to ${speed.defaultLabel}.`);
      } else {
        speed.cycle();
        toastStore.info(
          speed.active
            ? `${speed.active.label} enabled. ${speed.active.description}`
            : `Service mode set to ${speed.defaultLabel}.`,
        );
      }
      value = '';
      resizeToMin();
      return true;
    }
    const handled = await executeOwnedCommand(trimmed);
    if (handled) {
      value = '';
      resizeToMin();
      return true;
    }
    return false;
  }

  function handleKeydown(e: KeyboardEvent) {
    if (isPublicPreview && e.key !== 'Enter') return;
    if (e.repeat) return; // ignore key repeat (e.g. holding Enter)
    if (picker.open && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      picker.dismiss();
      return;
    }
    if (picker.open && picker.items.length > 0) {
      const selected = picker.items[picker.selectedIndex];
      if (
        e.key === 'ArrowRight' &&
        !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey &&
        selected?.type === 'window' &&
        inputRef?.selectionStart === value.length &&
        inputRef?.selectionEnd === value.length
      ) {
        const previews = inputRef
          ?.closest('.composer-card')
          ?.querySelectorAll<HTMLButtonElement>('button[data-window-preview]');
        const preview = previews && Array.from(previews).find(
          (button) => button.dataset.windowPreview === selected.key,
        );
        if (preview) {
          e.preventDefault();
          preview.focus();
          return;
        }
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        picker.selectedIndex = (picker.selectedIndex + 1) % picker.items.length;
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        picker.selectedIndex = (picker.selectedIndex - 1 + picker.items.length) % picker.items.length;
        return;
      }
      if (
        e.key === 'Tab' ||
        (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey)
      ) {
        e.preventDefault();
        if (selected) void picker.apply(selected);
        return;
      }
    }
    // Mod+Shift+V (Ctrl on Windows/Linux, ⌘ on macOS) → force paste image
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'v' || e.key === 'V')) {
      e.preventDefault();
      void media.pasteImageFromClipboard();
      return;
    }
    // Mod+Shift+T → turn the current selection (or a huge draft) into a text
    // attachment chip, keeping the field readable. Inverse of the chip's
    // "Put back in text field".
    if (
      (e.ctrlKey || e.metaKey) &&
      e.shiftKey &&
      (e.key === 't' || e.key === 'T') &&
      inputRef &&
      inputRef.selectionStart !== inputRef.selectionEnd
    ) {
      e.preventDefault();
      const selected = value.slice(inputRef.selectionStart, inputRef.selectionEnd);
      if (media.addTextAttachment(selected)) {
        value =
          value.slice(0, inputRef.selectionStart) + value.slice(inputRef.selectionEnd);
        toastStore.info('Selected text moved to a text attachment.');
        void tick().then(autoResize);
      }
      return;
    }

    const plainEnter = e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
    const queueEnter = e.key === 'Enter' && !e.shiftKey && !e.altKey && (e.ctrlKey || e.metaKey);
    if (queueEnter && showBusyActions) {
      e.preventDefault();
      if (canSend) void send('queue');
      return;
    }
    if (shortcutStore.matches('send', e) || plainEnter) {
      e.preventDefault();
      primaryAction();
    }
  }

  function visibleTranscriptImageCount(): number {
    return wsStore.feed.reduce((count, entry) => {
      if (entry.type !== 'user_message') return count;
      const entryAttachments = (entry.metadata as { attachments?: Attachment[] } | undefined)
        ?.attachments;
      return (
        count + (entryAttachments?.filter((attachment) => attachment.type === 'image').length ?? 0)
      );
    }, 0);
  }

  /** Host waiting reasons are codes; the button says what is being waited on. */
  let waitingLabel = $derived(
    waitingReason === 'awaiting_user_input'
      ? 'Waiting for your answer'
      : waitingReason
        ? `Waiting · ${waitingReason.replaceAll('_', ' ')}`
        : '',
  );

  const showBusyActions = $derived((isRunning || isWaiting) && !isStopping);
  const primarySendAction = $derived<ChatSendAction>(
    showBusyActions && !queuePaused ? busySendAction : 'send',
  );
  const actionLabels: Record<ChatSendAction, string> = {
    send: 'Send', steer: 'Steer', queue: 'Queue', interrupt: 'Interrupt',
  };

  function captureIntent(action: ChatSendAction): ComposerSendIntent {
    return {
      sessionId: targetSessionId,
      agentId: targetAgentId,
      action,
      expectedRunId: action === 'send' ? undefined : activeRunId,
    };
  }

  /** Next-step replies share the selected chat and route without editing the draft. */
  export async function sendReply(text: string): Promise<boolean> {
    if (configurationWarning || !selectedModel) return false;
    return submit(text, captureIntent(primarySendAction), 'reject');
  }

  async function submit(
    text: string,
    intent: ComposerSendIntent,
    imageInputMode: ImageInputMode,
    attachments?: Attachment[],
  ): Promise<boolean> {
    try {
      const owner = durableOwner;
      if (owner && owner === intent.sessionId && !intent.agentId) {
        // Any model-dependent picker edit queued on this tick must be captured
        // before examining the CAS queue. Never invent a write from a restore.
        await tick();
        if (durableOwner !== owner) return false;
        const visibleSelection = captureControls();
        if (!visibleSelection) return false;
        let sync = composerControlSync.read(owner);
        if (!sync.confirmed && !sync.pending) composerControlSync.seed(owner, visibleSelection);
        sync = composerControlSync.read(owner);
        const selection = sync.pending ?? sync.confirmed;
        if (!selection ||
            selection.provider !== visibleSelection.provider ||
            selection.model !== visibleSelection.model ||
            selection.accountId !== visibleSelection.accountId ||
            !(await composerControlSync.ensure(owner, selection))) {
          toastStore.error('Chat controls have not been saved. Review your model and account selection before sending.');
          return false;
        }
        const now = captureControls();
        if (durableOwner !== owner || !now || now.provider !== selection.provider ||
            now.model !== selection.model || now.accountId !== selection.accountId ||
            !selectionEquals(selection, composerControlSync.read(owner).confirmed)) return false;
      }
      return (await onSend(
        text,
        selectedModel,
        reasoningLevel,
        attachments,
        speed.tier && speed.tiers.some((tier) => tier.id === speed.tier) ? speed.tier : undefined,
        imageInputMode,
        Object.keys(params.sanitized).length > 0 ? params.sanitized : undefined,
        fusion.catalog && fusion.selection ? fusion.selection : undefined,
        activeAccountId,
        intent,
      )) !== false;
    } catch (error) {
      toastStore.error(error instanceof Error ? error.message : 'Could not send message');
      return false;
    }
  }

  async function send(action: ChatSendAction = primarySendAction) {
    if (disabled || voice.isTranscribing || image.pending) return;
    const intent = captureIntent(action);
    const scope = currentDraftKey();
    const modelValue = selectedModel;
    const accountId = activeAccountId;
    const sameTarget = () =>
      currentDraftKey() === scope && targetSessionId === intent.sessionId &&
      targetAgentId === intent.agentId && selectedModel === modelValue && activeAccountId === accountId;

    // Local slash commands remain available before a provider is selected.
    if (await executeSlashIfNeeded()) return;
    if (!sameTarget() || image.pending || activatingAccounts.has(currentProvider)) return;
    if (configurationWarning) {
      onOpenSettings?.('providers');
      return;
    }
    if (!modelValue) {
      modelSel.openPicker();
      return;
    }
    image.pending = true;
    try {
      await Promise.all(media.pendingAttachmentReads());
      if (!sameTarget()) return;
      const draft = observeDraft(scope);
      const text = draft.text.trim();
      const outgoing = draft.attachments.length
        ? draft.attachments.map(
            ({ windowScreenshotLabel: _label, ...attachment }) => attachment,
          )
        : undefined;
      if (!text && !outgoing?.length) return;
      const currentImages = outgoing?.filter((attachment) => attachment.type === 'image').length ?? 0;
      const historicalImages =
        currentImages === 0 && visibleTranscriptImageCount() === 0
          ? 0
          : await image.authoritativeContextImageCount(modelValue);
      const sameDraft = () => sameTarget() && observeDraft(scope) === draft;
      if (!sameDraft()) return;

      const dispatch = async (mode: ImageInputMode) => {
        if (!sameDraft()) return;
        contextPreview.invalidate();
        const onAccepted = () => {
          if (currentImages && intent.sessionId && sameTarget() &&
              intent.action !== 'queue' && intent.action !== 'steer') {
            contextPreview.setImagePreview({
              sessionId: intent.sessionId,
              imageCount: historicalImages + currentImages,
            });
          }
          image.consumeOneShotOmitConsent(modelValue);
          image.consumeOneShotAllowConsent(modelValue);
          if (mode === 'omit') image.showOmitNotice(modelValue);
          clearSentDraft(scope, draft);
        };
        if (await submit(text, { ...intent, onAccepted }, mode, outgoing)) onAccepted();
      };

      const totalImages = historicalImages + currentImages;
      const model = findModelDef(currentProvider, currentModel);
      const hasOmitConsent = image.hasOmitConsent(modelValue);
      const hasAllowConsent = image.hasAllowConsent(modelValue);
      const capabilityUnproven = imageCapabilityIsUnproven(
        model,
        wsStore.providers.find((provider) => provider.name === currentProvider),
      );
      if (
        !capabilityUnproven &&
        needsImageInputChoice(totalImages, model, hasOmitConsent || hasAllowConsent)
      ) {
        image.fallbackWarning = {
          sessionId: intent.sessionId,
          mode: 'send',
          targetValue: modelValue,
          targetLabel: selectedModelLabel,
          imageCount: totalImages,
          confirm: async (mode) => {
            if (image.pending || !sameDraft()) return;
            image.pending = true;
            try { await dispatch(mode); }
            finally { image.pending = false; }
          },
        };
        return;
      }
      const mode = totalImages > 0 && hasAllowConsent
        ? 'allow'
        : totalImages > 0 && !modelHasVerifiedImageInput(model) && hasOmitConsent
          ? 'omit'
          : 'reject';
      await dispatch(mode);
    } finally {
      image.pending = false;
    }
  }

  function stop() {
    if (!isStopping) onStop?.();
  }

  function primaryAction() {
    if (image.pending || disabled) return;
    if (canSend) void send();
    else if (isRunning || isWaiting) stop();
  }

  const BASE_MIN_HEIGHT_PX = 88;
  const MAX_HEIGHT_PX = 280;

  function resizeToMin() {
    if (!inputRef) return;
    inputRef.style.height = 'auto';
    inputRef.style.height = BASE_MIN_HEIGHT_PX + 'px';
  }

  function autoResize() {
    if (!inputRef) return;
    inputRef.style.height = 'auto';
    const h = inputRef.scrollHeight;
    inputRef.style.height = Math.max(BASE_MIN_HEIGHT_PX, Math.min(h, MAX_HEIGHT_PX)) + 'px';
  }

  let composerMetricsFrame: number | null = null;

  /**
   * Re-measure the composer on the next frame, coalescing bursts.
   */
  function scheduleComposerMetrics(): void {
    if (typeof requestAnimationFrame === 'undefined') return;
    if (composerMetricsFrame !== null) return;
    composerMetricsFrame = requestAnimationFrame(() => {
      composerMetricsFrame = null;
      autoResize();
    });
  }

  function appendTranscription(transcript: string) {
    const text = transcript.trim();
    if (!text) return;
    value = `${value}${value && !value.endsWith(' ') ? ' ' : ''}${text}`;
    requestAnimationFrame(() => {
      autoResize();
      inputRef?.focus();
    });
  }


  onMount(() => {
    if (typeof window === 'undefined') return;

    // Global Esc listener to stop running agent
    const handleGlobalEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && modelSel.pickerOpen) {
        modelSel.pickerOpen = false;
        e.preventDefault();
        return;
      }
      if (e.key === 'Escape' && showReasoningMenu) {
        showReasoningMenu = false;
        e.preventDefault();
        return;
      }
      if (e.key === 'Escape' && speed.menuOpen) {
        speed.menuOpen = false;
        return;
      }
      if (e.key === 'Escape' && params.menuOpen) {
        params.menuOpen = false;
        return;
      }
      if (e.key === 'Escape' && (fusion.slot1Open || fusion.slot2Open)) {
        fusion.closeMenus();
        return;
      }
      if (
        e.key === 'Escape' &&
        isRunning &&
        !isPublicPreview &&
        !modelSel.pickerOpen &&
        !showReasoningMenu &&
        !picker.open
      ) {
        stop();
      }
    };
    window.addEventListener('keydown', handleGlobalEsc);
    const unmountVoiceCapture = voice.mount();

    const handleWindowResize = () => {
      scheduleComposerMetrics();
    };

    window.addEventListener('resize', handleWindowResize);
    scheduleComposerMetrics();

    return () => {
      if (composerMetricsFrame !== null) cancelAnimationFrame(composerMetricsFrame);
      composerMetricsFrame = null;
      window.removeEventListener('resize', handleWindowResize);
      window.removeEventListener('keydown', handleGlobalEsc);
      unmountVoiceCapture();
    };
  });

  $effect(() => {
    value; // track value so we resize when it changes (e.g. paste or programmatic set)
    if (typeof requestAnimationFrame === 'undefined') return;
    requestAnimationFrame(() => autoResize());
  });

  function selectReasoning(value: string) {
    if (value !== reasoningLevel) {
      modelSel.warnWarmCacheBreak(
        `Changing reasoning to ${reasoningLabel(value)}`,
        findModelDef(currentProvider, currentModel),
        true,
      );
    }
    reasoningLevel = value;
    showReasoningMenu = false;
    commitHumanControls();
  }

  function reasoningLabel(value: string): string {
    const config = effectiveReasoningConfig(currentProvider, currentModel);
    if (config) {
      const opt = config.options.find((o) => o.value === value);
      if (opt) return opt.label;
    }
    // Fallback for Auto/None/Max etc
    if (value === 'none') return 'None';
    if (value === 'low') return 'Low';
    if (value === 'medium') return 'Medium';
    if (value === 'high') return 'High';
    if (value === 'xhigh') return 'max/xhigh';
    if (value === 'max') return 'Max';
    if (value === 'adaptive') return 'Auto';
    return value;
  }

  let modelDisplayName = $derived.by(() => {
    if (!selectedModel) return '';
    const modelId = currentModel;
    if (!modelId) return currentProvider.charAt(0).toUpperCase() + currentProvider.slice(1);
    const modelDef = findModelDef(currentProvider, modelId);
    if (modelDef?.name) return modelDef.name;
    if (isAccountScopedModelId(modelId) || isFreebuffCatalogModelId(modelId)) {
      return unresolvedModelLabel(providerLabel(currentProvider), modelId);
    }
    return modelId
      .split('-')
      .map((word: string) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ');
  });

  function handleClickOutside(e: MouseEvent) {
    const target = e.target as HTMLElement;
    // Git's expand/collapse control is a neighboring composer control, not a
    // model-selection dismissal action. Keep the picker open while the Git
    // panel is opened or closed.
    if (!target.closest('.model-picker, .git-workspace, [data-desktop-action="models"]'))
      modelSel.pickerOpen = false;
    if (!target.closest('.fast-mode-picker')) speed.menuOpen = false;
    if (!target.closest('.model-params-picker')) params.menuOpen = false;
    if (!target.closest('.fusion-slot-1-picker') && fusion.slot1Open) fusion.closeMenus();
    if (!target.closest('.fusion-slot-2-picker') && fusion.slot2Open) fusion.closeMenus();
  }

  let canSend = $derived(
    !disabled &&
      !voice.isTranscribing &&
      !image.pending &&
      (value.trim().length > 0 || media.items.length > 0),
  );

  function formatFileReference(path: string): string {
    return path.includes(' ') ? `@"${path}"` : `@${path}`;
  }

  function insertFileReference(path: string): void {
    const ref = formatFileReference(path);
    const caret = getCaretPosition();
    const before = value.slice(0, caret);
    const after = value.slice(caret);
    const needsSpace = before.length > 0 && !/\s$/.test(before);
    value = before + (needsSpace ? ' ' : '') + ref + ' ' + after;
    void focusComposer();
    requestAnimationFrame(() => autoResize());
  }

  // Track whether we already handled this paste event (prevents double-fire
  // from the container + textarea both seeing the same bubbling event).
  let lastPasteEvent: ClipboardEvent | null = null;

  /** Preserve rich text before considering image-only clipboard contents. */
  function handlePaste(e: ClipboardEvent) {
    if (isPublicPreview || image.pending) {
      e.preventDefault();
      return;
    }
    // If this exact event was already handled (container + textarea both fire), skip.
    if (lastPasteEvent === e) return;
    lastPasteEvent = e;

    const converted = e.clipboardData ? clipboardMarkdown(e.clipboardData) : null;
    if (converted !== null && inputRef) {
      // A huge rich paste becomes a text attachment too — same rule as plain
      // text below — so a copied document never floods the composer.
      if (converted.length > largePasteThreshold() && media.addTextAttachment(converted)) {
        e.preventDefault();
        inputRef.focus();
        toastStore.info('Large paste added as a text attachment. Use “Show text” on it or “Put back in text field” to edit inline.');
        autoResize();
        return;
      }
      e.preventDefault();
      inputRef.focus();
      // insertText preserves browser undo history. Unsupported webviews use a
      // selection-aware fallback instead of replacing the entire draft.
      let inserted = false;
      try {
        inserted = document.execCommand('insertText', false, converted);
      } catch {
        /* fallback below */
      }
      if (inserted) {
        value = inputRef.value;
      } else {
        const start = inputRef.selectionStart;
        const end = inputRef.selectionEnd;
        value = value.slice(0, start) + converted + value.slice(end);
        void tick().then(() =>
          inputRef?.setSelectionRange(start + converted.length, start + converted.length),
        );
      }
      void tick().then(autoResize);
      return;
    }

    // A copied document may also offer an image representation. If its rich
    // structure cannot be recovered, preserve text rather than attach a bitmap.
    const plainText = e.clipboardData?.getData('text/plain') ?? '';
    if (plainText) {
      // Huge plain pastes detach into a text-file attachment chip instead of
      // bloating the draft (threshold tunable via localStorage
      // kory.largePasteChars; 0 disables). The chip can expand back inline.
      if (plainText.length > largePasteThreshold() && media.addTextAttachment(plainText)) {
        e.preventDefault();
        inputRef?.focus();
        toastStore.info('Large paste added as a text attachment. Use “Show text” on it or “Put back in text field” to edit inline.');
        autoResize();
      }
      return;
    }
    const imageFiles = media.clipboardImageFiles(e.clipboardData);
    if (imageFiles.length > 0) {
      e.preventDefault();
      for (const file of imageFiles) void media.addClipboardBlob(file, file.name || undefined);
      requestAnimationFrame(() => {
        lastPasteEvent = null;
      });
      return;
    }

    const hasText = Array.from(e.clipboardData?.types ?? []).some((type) =>
      type.startsWith('text/'),
    );
    if (!hasText && typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      // Some WebKitGTK builds omit images from the paste event. Fall back to
      // the Tauri clipboard path for an ordinary paste as well.
      e.preventDefault();
      void media.pasteImageFromClipboard();
    }
    // Preserve the textarea's native text paste, selection, input, and undo.

    // Clear the guard after a tick so a new paste works
    requestAnimationFrame(() => {
      lastPasteEvent = null;
    });
  }
  const appearance = $derived(desktopCustomization.current.composer);

  function desktopButtonDisabled(button: DesktopButton) {
    switch (button.action) {
      case 'insert':
      case 'focus':
        return disabled || !draftPayloadsReady;
      case 'settings':
        return !onOpenSettings;
      case 'workflows':
        return !onOpenWorkflows || !draftPayloadsReady;
      case 'models':
        return false;
    }
  }

  async function runDesktopButton(button: DesktopButton) {
    if (isPublicPreview || desktopButtonDisabled(button)) return;
    switch (button.action) {
      case 'insert': {
        const input = inputRef;
        const start = input?.selectionStart ?? value.length;
        const end = input?.selectionEnd ?? start;
        const next = value.slice(0, start) + button.text + value.slice(end);
        value = next;
        await tick();
        if (input && inputRef === input && value === next) {
          input.focus();
          const caret = start + button.text.length;
          input.setSelectionRange(caret, caret);
          autoResize();
        }
        break;
      }
      case 'settings': onOpenSettings?.(button.section); break;
      case 'models': modelSel.openPicker(); break;
      case 'workflows': onOpenWorkflows?.(); break;
      case 'focus': void focusComposer(); break;
    }
  }

</script>

<svelte:window onclick={handleClickOutside} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="command-input px-2 py-2 sm:px-4 sm:py-3"
  onpaste={handlePaste}
  ondrop={isPublicPreview ? (event) => event.preventDefault() : media.handleMediaDrop}
  ondragover={(event) => {
    if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
  }}
>
  <!-- No project: show error -->
  {#if disabled}
    <div
      class="mb-2 px-3 py-2 rounded-md text-sm flex items-center gap-2"
      style="background: var(--color-warning-bg); border: 1px solid color-mix(in srgb, var(--color-warning) 35%, var(--color-border)); color: var(--color-text-primary);"
    >
      <span class="text-[var(--color-warning)]">⚠</span>
      <span>{disabledMessage}</span>
    </div>
  {/if}

  <!-- No provider: show blocking setup state -->
  {#if !disabled && !configurationWarning && interrupted.runId}
    <InterruptedRunBanner {interrupted} />
  {/if}
  {#if !disabled && configurationWarning}
    <div
      class="mb-2 flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-md"
      style="background: var(--color-error-bg); border: 1px solid color-mix(in srgb, var(--color-error) 35%, var(--color-border)); color: var(--color-text-primary);"
    >
      <div class="flex-1 min-w-48">
        <span class="text-xs" style="color: var(--color-text-secondary);"
          >{configurationWarning}</span
        >
      </div>
      <button
        type="button"
        class="shrink-0 rounded px-2 py-1 text-xs text-[var(--color-text-primary)] hover:bg-[var(--color-surface-3)] focus-visible:outline focus-visible:outline-[var(--color-accent)]"
        onclick={() => modelSel.openPicker()}
      >
        Choose Model
      </button>
    </div>
  {/if}

  <div
    class="composer-card rounded-xl border px-2 py-2 sm:px-4 sm:py-3"
    style:background={appearance?.tint ? `color-mix(in srgb, ${appearance.tint} 16%, var(--color-surface-1))` : 'var(--color-surface-1)'}
    style:border-color={appearance?.border ?? 'var(--color-border)'}
    style:border-radius={appearance?.radius == null ? undefined : `${appearance.radius}px`}
    style:padding={appearance?.padding == null ? undefined : `${appearance.padding}px`}
  >
    <GoalComposerPanel {goal} />

    <ChecklistPanel sessionId={targetSessionId} open={checklists.open && !planInSidebar} onDismiss={() => (checklists.open = false)} />
    <GoalMode />

    {#if workflowStatus}
      <button
        type="button"
        class="mb-3 flex w-full items-center gap-2 rounded-xl border px-3 py-2 text-left transition-colors hover:bg-[var(--color-surface-3)]"
        style="border-color: color-mix(in srgb, var(--color-info) 35%, var(--color-border)); background: color-mix(in srgb, var(--color-info) 7%, transparent);"
        onclick={() => onOpenWorkflows?.()}
        aria-label={`Open active workflow: ${workflowStatus.name}`}
      >
        <Workflow size={14} class="shrink-0 text-[var(--color-info)]" />
        <span class="min-w-0 flex-1"
          ><span class="block truncate text-xs font-semibold text-[var(--color-text-primary)]"
            >{workflowStatus.name} · {workflowStatus.stage}</span
          ><span class="block truncate text-[11px] text-[var(--color-text-muted)]"
            >{workflowStatus.status} · {workflowStatus.task}</span
          ></span
        >
      </button>
    {/if}

    <!-- Input area -->
    <div class="min-w-0">
      <ComposerPickerMenu {picker} />

      <!-- Attachments Preview -->
      <ComposerAttachments
        {media}
        {voice}
        admissionPending={image.pending}
        onExpandText={({ name, text }) => {
          const restored = media.takeTextAttachment(name) ?? text;
          const caret = inputRef?.selectionStart ?? value.length;
          value = value.slice(0, caret) + restored + value.slice(caret);
          void focusComposer();
          void tick().then(autoResize);
        }}
      />

      <textarea
        bind:this={inputRef}
        bind:value
        oninput={(event) => {
          picker.onInput(event.currentTarget.value);
          autoResize();
        }}
        onkeydown={handleKeydown}
        onpaste={handlePaste}
        placeholder={disabled
          ? disabledMessage
          : image.pending
            ? 'Checking image input…'
            : appearance?.placeholder ?? placeholder}
        style:font-family={appearance?.font === 'mono' ? 'var(--font-mono)' : appearance?.font === 'interface' ? 'inherit' : undefined}
        rows="1"
        class="input block w-full"
        data-testid="composer-input"
        aria-label={placeholder}
        readonly={isPublicPreview}
        aria-readonly={isPublicPreview}
        disabled={disabled}
        style="resize: none; min-height: {BASE_MIN_HEIGHT_PX}px; max-height: 280px; font-size: {appearance?.fontSize ?? 15}px; line-height: 1.6; box-sizing: border-box; padding: 10px 12px; background: transparent; border: none; box-shadow: none; {disabled ||
        image.pending
          ? 'opacity: 0.6; cursor: not-allowed;'
          : ''}"
      ></textarea>
    </div>

    {#if desktopCustomization.current.buttons?.length && !isPublicPreview}
      <div class="mt-2 flex gap-2 overflow-x-auto" role="group" aria-label="Custom actions">
        {#each desktopCustomization.current.buttons as button}
          {@const hint = button.action === 'insert' ? 'Insert draft · ' + button.text : button.action === 'settings' ? 'Open settings · ' + button.section : 'Open ' + button.action}
          <button type="button" class="group shrink-0 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--color-accent)] disabled:opacity-50"
            title={hint} aria-label={button.label + ' · ' + hint} disabled={desktopButtonDisabled(button)}
            data-desktop-action={button.action}
            onclick={() => runDesktopButton(button)}><DesktopButtonFace {button} /></button>
        {/each}
      </div>
    {/if}

    <!-- Bottom toolbar: Configuration, attachments, agent modes, and send -->
    <div
      class="composer-config-row mt-3 flex flex-wrap items-center gap-2"
      data-testid="composer-config-row"
      use:toolbarCollapse
    >
      <ComposerModelControl
        {modelSel}
        {selectedModel}
        {selectedModelLabel}
        {selectedModelShortLabel}
        {activeAccountLabel}
        selectedAccounts={selectedAccountsByProvider}
        onSelectAccount={handleSelectAccount}
        {currentProvider}
        options={pickerOptions}
        catalogSize={availableModels.length}
        {providerLabel}
        {freebuff}
        {fusion}
        {activatingAccounts}
        onOpenSettings={onOpenSettings ? () => onOpenSettings('providers') : undefined}
      />

      <!-- Execution target: Local by default, or a paired compute node -->
      {#if !isPublicPreview}<MachinePicker />{/if}

      <!-- Reasoning toggle - shows/hides based on provider+model -->
      {#if reasoningSupported && reasoningConfig && !fusion.catalog}
        {#key isPublicPreview ? JSON.stringify([selectedModel, activeAccountId ?? null, reasoningConfig.options]) : 'desktop'}
          <ComposerReasoningControl
            bind:open={showReasoningMenu}
            config={reasoningConfig}
            level={reasoningLevel}
            isValid={reasoningIsValid}
            label={reasoningLabel}
            {modelDisplayName}
            sampleOrderScope={isPublicPreview ? JSON.stringify([selectedModel, activeAccountId ?? null]) : undefined}
            onSelect={selectReasoning}
          />
        {/key}
      {/if}

      {#if speed.tiers.length > 0 && !fusion.catalog}
        <SpeedTierMenu {speed} {modelDisplayName} onInspect={inspectModelCatalog} />
      {/if}

      <!-- Devin Fusion: one model, two editable slots -->
      <FusionSlotPickers {fusion} />

      <!-- Fallback chain: what runs after this model runs out or errors -->
      <FallbackChainButton
        sessionId={targetSessionId}
        primaryValue={selectedModel}
        primaryLabel={selectedModel ? selectedModelShortLabel : ''}
        primaryProvider={selectedModel ? currentProvider : ''}
        options={availableModels}
        {providerLabel}
      />

      {#if params.defs.length > 0 && !fusion.catalog}
        <ModelParametersMenu {params} {modelDisplayName} onInspect={inspectModelCatalog} />
      {/if}
      <button
        type="button"
        class="composer-control-button flex min-h-9 items-center gap-2 rounded-lg border px-3 text-sm font-medium transition-colors hover:brightness-110 {isGuidedDemo
          ? 'border-[var(--color-border)] bg-[var(--color-surface-3)] text-[var(--color-text-secondary)]'
          : interactionMode === 'plan'
            ? 'border-[var(--color-info)]/40 bg-[var(--color-info-bg)] text-[var(--color-info)]'
            : 'border-[var(--color-border)] bg-[var(--color-surface-3)] text-[var(--color-text-primary)]'}"
        aria-pressed={!isGuidedDemo && interactionMode === 'plan'}
        aria-disabled={isGuidedDemo}
        aria-label={isGuidedDemo ? 'Plan mode (not available in this demo)' : 'Plan mode'}
        onclick={() =>
          isGuidedDemo
            ? toastStore.info('Not available in this demo')
            : onInteractionModeChange?.(interactionMode === 'plan' ? 'act' : 'plan')}
        title={isGuidedDemo
          ? 'Not available in this demo'
          : posture.permissionMode === 'yolo'
            ? 'Plan mode asks the agent to plan first, but it is not read-only: YOLO skips implicit approval prompts; explicit Ask/Block and independent safeguards still apply'
            : 'Plan mode asks the agent to research, ask questions, and plan before implementing. It is not read-only: your permission preset still decides what is allowed. A planning note is preserved between restarts'}
      >
        <ClipboardList size={17} />
        <span class="composer-control-label" data-collapse-rank="3"
          >{isGuidedDemo
            ? 'Not available in this demo'
            : interactionMode === 'plan'
              ? 'Planning'
              : 'Plan'}</span
        >
      </button>
      <PermissionPicker
        {posture}
        showUnenforcedDot={!!selectedModel && !posture.permissionEnforced}
        onOpenPermissionSettings={() => onOpenSettings?.('agent', 'permissions')}
      />

      {#if targetSessionId}
        <!-- Rank 10 hides the branch name and chevron inside GitWorkspaceControl.
             A flex box, not display: contents: lineItems() skips zero-size
             boxes, and a contents wrapper would drop the git control from the fit. -->
        <div class="composer-git-slot" data-collapse-rank="10" data-collapse-mode="branch">
          {#if isPublicPreview}
            <span class="example-branch" role="img" title="Example branch: feature/weekly-signups" aria-label="Example branch: feature/weekly-signups">
              <GitBranchExample size={16} />
              <span class="branch-name">feature/weekly-signups</span>
            </span>
          {:else}
          <GitWorkspaceControl
            {onAdvancedGit}
            sessionId={targetSessionId}
            revision={sessionStore.sessions.find(
              (session) => session.id === targetSessionId,
            )?.version ?? 0}
            placement="composer"
            busy={isRunning || isWaiting}
          />
          {/if}
        </div>
        <!-- Per-chat isolation preset. Click cycles Auto → On → Off; on Auto
             the manager picks per task, On forces isolated worktrees, Off has
             workers write straight into this checkout. -->
        <button
          type="button"
          class="composer-control-button flex min-h-9 items-center gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-3)] px-3 text-sm font-medium text-[var(--color-text-primary)] transition-colors hover:brightness-110"
          aria-label="Worker isolation preset for delegated agents"
          data-testid="composer-worktree-toggle"
          data-collapse-rank="9"
          title={posture.worktreeModeTitle}
          onclick={posture.cycleWorktreeMode}
        >
          <GitFork size={17} class="shrink-0" />
          <span class="composer-control-label" data-collapse-rank="9"
            >Worktree: {posture.worktreeModeLabel}</span
          >
        </button>
      {/if}
      <div
        class="composer-action-row ml-auto flex max-w-full flex-wrap items-center justify-end gap-2"
        data-testid="composer-action-row"
        data-collapse-group
      >
        {#if value.length > 0}
          <span class="text-xs text-[var(--color-text-muted)]" data-collapse-rank="1"
            >{value.length} chars</span
          >
        {/if}
        {#if freebuff.turnCountdown}
          <span
            class="min-w-[5rem] shrink-0 whitespace-nowrap text-right text-xs tabular-nums text-[var(--color-text-muted)]"
            data-collapse-rank="2"
            title="Freebuff session time remaining"
            data-testid="freebuff-turn-countdown">{freebuff.turnCountdown} left</span
          >
        {/if}
        {#if !isPublicPreview}
        <div class="flex shrink-0 items-center gap-0.5 reference-picker">
          <ComposerMoreActionsMenu
            disabled={disabled || image.pending}
            {checklists}
            {onOpenSettings}
            {onOpenWorkflows}
          />
          <ComposerAttachMenu
            disabled={disabled || image.pending || !!configurationWarning}
            onPickMediaFiles={(files) => media.queueMediaFiles(files)}
            insertReference={insertFileReference}
            onAttachTextSelection={() => {
              const start = inputRef?.selectionStart ?? 0;
              const end = inputRef?.selectionEnd ?? value.length;
              const selected =
                start !== end ? value.slice(start, end) : value.trim() ? value : '';
              if (!selected) {
                toastStore.info('Select text first, or type a message, then attach it as a file.');
                return;
              }
              if (media.addTextAttachment(selected)) {
                if (start !== end) {
                  value = value.slice(0, start) + value.slice(end);
                } else {
                  value = '';
                }
                toastStore.info('Text moved to a text attachment.');
                void tick().then(autoResize);
                void focusComposer();
              }
            }}
          />
          <button
            type="button"
            class="flex items-center justify-center w-8 h-8 rounded-lg transition-colors hover:bg-[var(--color-surface-3)] disabled:opacity-40 disabled:cursor-not-allowed"
            style="color: var(--color-text-muted);"
            onclick={() => void media.pasteImageFromClipboard()}
            disabled={disabled ||
              image.pending ||
              !!configurationWarning ||
              media.isReadingClipboard}
            aria-label={media.isReadingClipboard
              ? 'Reading image from clipboard'
              : 'Paste image from clipboard'}
            title="Paste image from clipboard ({formatShortcut('Mod+Shift+V')})"
          >
            <Clipboard size={16} />
          </button>
          {#if voice.composerMicrophoneEnabled}
            <div
              class="flex shrink-0 items-center"
              data-testid="composer-voice-recorder"
              data-state={voice.isRecording ? 'recording' : voice.isTranscribing ? 'transcribing' : 'idle'}
            >
              <button
                type="button"
                class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-[var(--color-surface-3)] disabled:cursor-not-allowed disabled:opacity-40"
                style={voice.isRecording
                  ? 'color: var(--color-accent);'
                  : 'color: var(--color-text-muted);'}
                onclick={() => void voice.toggleRecording()}
                disabled={disabled ||
                  image.pending ||
                  !!configurationWarning ||
                  voice.isTranscribing}
                aria-pressed={voice.isRecording}
                aria-label={voice.isTranscribing
                  ? 'Transcribing recording'
                  : voice.isRecording
                    ? 'Stop recording and transcribe'
                    : 'Record a voice prompt'}
                title={voice.isTranscribing
                  ? 'Transcribing…'
                  : voice.isRecording
                    ? 'Stop recording and transcribe'
                    : `Click to record${voice.voiceShortcutHint ? ` · hold ${voice.voiceShortcutHint} to talk` : ''}${voiceConductor.enabled && voice.conductorShortcutHint ? ` · hold ${voice.conductorShortcutHint} for a voice command` : ''}`}
              >
                <Mic size={16} class={voice.isRecording || voice.isTranscribing ? 'animate-pulse' : ''} />
              </button>
            </div>
          {/if}
        </div>
        {/if}
        <AgentModePicker {posture} />

        <!-- Rank 11 (last to collapse): the critic trigger swaps to its short word. -->
        <div class="composer-critic-slot" data-collapse-rank="11" data-collapse-mode="swap">
          <CriticModeSelect
            compact
            shortLabels
            value={posture.criticMode}
            onchange={(criticMode) => posture.selectCriticMode(criticMode)}
          />
        </div>
        {#if interactionMode === 'plan' && planReady && !planInSidebar}
          <button
            type="button"
            class="min-h-9 rounded-lg bg-[var(--color-accent)] px-3 py-2 text-xs font-semibold text-[var(--color-on-accent)] hover:opacity-90"
            onclick={() => onApprovePlan?.()}>Approve plan & implement</button
          >
        {/if}

        {#if showBusyActions && canSend}
          {#each BUSY_SEND_ACTIONS.filter((option) => option.value !== primarySendAction) as option (option.value)}
            <button
              type="button"
              data-testid={`composer-${option.value}-now`}
              onclick={() => void send(option.value)}
              disabled={disabled || image.pending}
              class="btn btn-secondary flex shrink-0 items-center gap-1.5"
              title={option.value === 'queue'
                ? `${option.description} (${formatShortcut('Mod+Enter')})`
                : option.description}
            >
              {option.label}
            </button>
          {/each}
        {/if}
        {#if showBusyActions && (canSend || image.pending)}
          <button
            type="button"
            class="btn stop-btn flex shrink-0 items-center"
            title={`Stop (${formatShortcut('Esc')})`}
            aria-label="Stop current turn"
            onclick={stop}
          >
            <Square size={12} aria-hidden="true" />
          </button>
        {/if}

        <button
          type="button"
          data-testid="composer-primary-action"
          onclick={primaryAction}
          disabled={disabled || image.pending || (!canSend && (!showBusyActions || isStopping))}
          class="btn flex shrink-0 items-center justify-center gap-2 {canSend
            ? primarySendAction === 'send' ? 'btn-primary' : 'steer-btn'
            : 'stop-btn'}"
          style="height: 36px; padding: 0 16px; font-size: 14px"
          style:border-radius={canSend && primarySendAction === 'send' && appearance?.sendRadius != null ? appearance.sendRadius + 'px' : undefined}
          style:background={canSend && primarySendAction === 'send' ? appearance?.sendColor : undefined}
          style:color={canSend && primarySendAction === 'send' && appearance?.sendColor ? readableForeground(appearance.sendColor) : undefined}
          title={canSend
            ? `${actionLabels[primarySendAction]} (${formatShortcut('Enter')})`
            : isStopping
              ? 'Waiting for the current run to stop'
              : showBusyActions
                ? waitingLabel || `Stop (${formatShortcut('Esc')})`
                : 'Type a message to send'}
        >
          {#if image.pending}
            <span>Sending…</span>
          {:else if canSend}
            {#if primarySendAction === 'steer'}<Zap size={16} aria-hidden="true" />
            {:else if primarySendAction === 'interrupt'}<Square size={12} aria-hidden="true" />
            {:else}<Send size={16} aria-hidden="true" />{/if}
            <span data-collapse-rank="4">{actionLabels[primarySendAction]}</span>
          {:else if isStopping}
            <span>Stopping…</span>
          {:else if isFinalizing}
            <Square size={12} aria-hidden="true" /><span>Finalizing</span>
          {:else if showBusyActions}
            <Square size={12} aria-hidden="true" /><span>Stop</span>
          {:else}
            <Send size={16} aria-hidden="true" /><span>Send</span>
          {/if}
        </button>
      </div>
    </div>
  </div>
</div>

{#if image.fallbackWarning}
  <ImageInputFallbackDialog
    modelLabel={image.fallbackWarning.targetLabel}
    modelSupportsVision={availableModels.find(
      (model) => model.value === image.fallbackWarning?.targetValue,
    )?.vision === true}
    imageCount={image.fallbackWarning.imageCount}
    mode={image.fallbackWarning.mode}
    onallow={image.useImagesWithModel}
    oncontinue={image.continueWithoutImageInput}
    onchoosemodel={image.chooseVisionModelFromWarning}
    oncancel={() => (image.fallbackWarning = null)}
  />
{/if}

<ConfirmDialog
  open={voice.microphoneConsentOpen}
  title="“Koryphaios” Would Like to Access the Microphone"
  message="Koryphaios records audio only when you click the microphone or hold the voice shortcut, so it can transcribe your prompt."
  confirmLabel="Allow"
  cancelLabel="Don't Allow"
  variant="info"
  onConfirm={() => voice.settleMicrophoneConsent(true)}
  onCancel={() => voice.settleMicrophoneConsent(false)}
/>



{#if modelSel.overflowWarning}
  <ContextOverflowDialog
    warning={modelSel.overflowWarning}
    onSwitchModel={modelSel.overflowSwitchModel}
    onManualPrune={() => {
      modelSel.overflowWarning = null;
      toastStore.info(
        'Hover tool outputs in the feed and use the agent-hide button to prune them.',
      );
    }}
    onAgentPrune={modelSel.overflowAskAgentPrune}
    onCompact={modelSel.overflowCompact}
    onNewChat={modelSel.overflowNewChat}
    onCancel={() => (modelSel.overflowWarning = null)}
  />
{/if}

<style>
  .example-branch {
    display: inline-flex; gap: 6px; align-items: center; min-height: 36px;
    font-size: 12px; color: var(--color-text-secondary); padding-inline: 6px;
  }
  .example-branch .branch-name {
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 17ch;
  }
  /* Waiting is distinct from running, with a calm, theme-aware status tone. */
  :global(.waiting-btn) {
    background: var(--color-warning-bg);
    color: var(--color-warning);
    border: 1px solid color-mix(in srgb, var(--color-warning) 45%, transparent);
    animation: waiting-breathe 2.4s ease-in-out infinite;
  }
  @keyframes waiting-breathe {
    0%,
    100% {
      box-shadow: 0 0 0 0 transparent;
    }
    50% {
      box-shadow: 0 0 14px 0 color-mix(in srgb, var(--color-warning) 25%, transparent);
    }
  }
  /* A populated composer changes the running action from destructive stop to
   * a guided continuation. Keep it in the accent family so the distinction is
   * visible without making steering look like an error state. */
  :global(.steer-btn) {
    background: var(--color-accent);
    color: var(--color-on-accent);
    border: 1px solid color-mix(in srgb, var(--color-accent) 70%, transparent);
    font-weight: 600;
    transition:
      opacity 0.15s ease,
      background 0.15s ease;
  }
  :global(.steer-btn:hover) {
    opacity: 0.9;
  }

  /* Stop button — unmistakably "live, click to stop" with a pulsing ring. */
  :global(.stop-btn) {
    background: var(--color-error-bg);
    border: 1px solid color-mix(in srgb, var(--color-error) 45%, transparent);
    color: var(--color-error);
    font-weight: 600;
    transition:
      background 0.15s ease,
      border-color 0.15s ease,
      color 0.15s ease;
  }
  :global(.stop-btn:hover) {
    background: color-mix(in srgb, var(--color-error) 20%, var(--color-surface-1));
    border-color: var(--color-error);
    color: var(--color-error);
  }
  :global(.stop-pulse) {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    border-radius: 50%;
    background: var(--color-error-bg);
    color: var(--color-error);
    flex-shrink: 0;
  }
  :global(.stop-pulse::after) {
    content: '';
    position: absolute;
    inset: 0;
    border-radius: 50%;
    border: 2px solid color-mix(in srgb, var(--color-error) 70%, transparent);
    animation: stop-ping 1.4s cubic-bezier(0, 0, 0.2, 1) infinite;
  }
  @keyframes stop-ping {
    0% {
      transform: scale(1);
      opacity: 0.7;
    }
    75%,
    100% {
      transform: scale(2);
      opacity: 0;
    }
  }
  .command-input,
  .composer-card,
  .composer-config-row,
  .composer-action-row {
    min-width: 0;
    max-width: 100%;
  }

  .composer-config-row > *,
  .composer-action-row > * {
    max-width: 100%;
    min-width: 0;
  }

  .command-input {
    container: composer / inline-size;
  }

  /* Progressive collapse (utils/toolbar-density.ts). Each collapsible element
     has data-collapse-rank; the toolbar sets data-collapsed on the ones it
     collapses, and data-collapse-mode says what that means. Order, lowest rank
     first: 1 char count, 2 Fast, 3 Plan, 4 Send/Steer text, 5 agent mode,
     6 permissions, 7 reasoning, 8 model name truncated, 9 model name and
     chevron, 10 git branch, 11 critic short word. Stop, Waiting, Stopping and
     Finalizing keep their text. Every tooltip and aria-label keeps the full name.
     Attributes are set at runtime, so these selectors are :global under
     .command-input, which keeps them scoped to the composer. */
  .command-input :global(.composer-config-row [data-collapsed]:not([data-collapse-mode])) {
    display: none;
  }

  /* truncate: the model name caps its width and ellipsises. */
  .command-input :global(.composer-config-row [data-collapse-mode='truncate'][data-collapsed]) {
    max-width: 9rem;
  }

  /* branch: git hides its branch name and chevron; the tab keeps its icon. */
  .command-input
    :global(.composer-config-row [data-collapse-mode='branch'][data-collapsed] :is(.branch-name, .toggle-chevron)) {
    display: none;
  }
  .command-input
    :global(.composer-config-row [data-collapse-mode='branch'][data-collapsed] .git-toggle) {
    padding-inline: 0.625rem;
  }

  /* swap: the critic trigger shows its short word instead of "Critic: X" and drops its chevron. */
  .command-input
    :global(
      .composer-config-row [data-collapse-mode='swap'][data-collapsed]
        :is(.kory-select-label-full, .kory-select-chevron)
    ) {
    display: none;
  }
  .command-input
    :global(.composer-config-row [data-collapse-mode='swap'][data-collapsed] .kory-select-label-short) {
    display: inline;
  }

  /* A trigger whose label group has collapsed becomes a compact icon square.
     px-2.5 and gap-1.5 keep the Model settings icon and chevron contained. */
  .command-input
    :global(
      .composer-config-row
        :is(
          .fast-mode-control,
          .composer-control-button,
          .reasoning-picker-trigger,
          .permission-picker-trigger,
          .agent-mode-trigger,
          .model-picker-trigger
        ):has(> [data-collapsed])
    ) {
    min-width: 2.25rem;
    justify-content: center;
    padding-inline: 0.625rem;
    column-gap: 0.375rem;
  }

  /* Flex boxes, not display: contents, so the fit can still measure them. */
  .composer-git-slot,
  .composer-critic-slot {
    display: flex;
    min-width: 0;
  }

  @container composer (max-width: 760px) {
    .composer-action-row {
      gap: 0.375rem;
    }

    .composer-config-row {
      gap: 0.375rem;
    }

    .composer-control-button {
      gap: 0.375rem;
      padding-inline: 0.5rem;
      font-size: 0.75rem;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    :global(.stop-pulse::after),
    :global(.waiting-btn) {
      animation: none;
    }
  }
</style>
