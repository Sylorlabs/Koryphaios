import { sessionStore } from '$lib/stores/sessions.svelte';
import { projectStore } from '$lib/stores/project.svelte';
import { wsStore } from '$lib/stores/websocket.svelte';
import { toastStore } from '$lib/stores/toast.svelte';
import { deviceStore } from '$lib/stores/devices.svelte';
import { loadComposerSessionState } from '$lib/stores/composer-session-state';
import { isDemoMode, isFullDemo, isPublicPreview } from '$lib/demo.svelte';
import type { FusionSelection } from '@koryphaios/shared';
import type { ChatSendIntent, ComposerSendIntent } from '$lib/composer/send-intent';
import type { ImageInputMode } from '$lib/utils/image-input-fallback';
import {
  getModelConfigurationWarning,
  loadStoredAccounts,
  parseProviderModelSelection,
  resolveComposerAccount,
} from '$lib/utils/model-config';
import type { SettingsTab } from '$lib/utils/settings-catalog';

type Attachment = { type: string; data: string; name: string; mimeType?: string };

interface PendingSend {
  message: string;
  model?: string;
  reasoningLevel?: string;
  attachments?: Attachment[];
  speedTier?: string;
  imageInputMode?: ImageInputMode;
  modelParameters?: Record<string, number | string>;
  fusion?: FusionSelection;
  accountId?: string;
  intent: ComposerSendIntent;
}

interface SendOrchestratorDeps {
  selectedAgentId: () => string;
  openSettings: (tab: SettingsTab) => void;
  activeComposerModel: () => string;
  activeComposerReasoning: () => string;
}

export function createSendOrchestrator(deps: SendOrchestratorDeps) {
  let agenticConsent = $state(new Set<string>());
  let agenticConsentPrompt = $state<{
    hostName: string;
    pending: PendingSend;
    consentKey: string;
  } | null>(null);
  let noProjectPrompt = $state(false);

  async function sendPending(pending: PendingSend): Promise<boolean> {
    let {
      message,
      model,
      reasoningLevel,
      attachments,
      speedTier,
      imageInputMode,
      modelParameters,
      fusion,
      accountId: requestedAccount,
      intent,
    } = pending;
    if (isPublicPreview) {
      void import('$lib/public-preview.svelte').then((m) => m.previewSend());
      return true;
    }
    if (isDemoMode) {
      void import('$lib/demo.svelte').then((m) => {
        if (isFullDemo && intent.action === 'interrupt') m.demoStop();
        if (isFullDemo) void m.demoSend(message);
        else void m.replayDemo();
      });
      return true;
    }
    if (!intent.sessionId && !projectStore.currentPath && !deviceStore.activeChat) {
      noProjectPrompt = true;
      return false;
    }
    if (!message.trim() && !attachments?.length) return false;
    const controls = !intent.agentId
      ? sessionStore.sessions?.find((item) => item.id === intent.sessionId)?.composerControls
      : undefined;
    if (controls) {
      const selected = parseProviderModelSelection(
        model,
        wsStore.providers.map((p) => p.name),
      );
      if (
        (model && (selected.provider !== controls.provider || selected.model !== controls.model)) ||
        (requestedAccount && requestedAccount !== controls.accountId)
      ) {
        toastStore.error(
          'This chat’s model or account changed. Refresh its composer selection before sending.',
        );
        return false;
      }
      model = `${controls.provider}:${controls.model}`;
      reasoningLevel = controls.reasoningLevel;
      speedTier = controls.speedTier ?? undefined;
      modelParameters = controls.modelParameters;
      fusion = controls.fusion;
      requestedAccount = controls.accountId;
    }
    const provider = parseProviderModelSelection(
      model,
      wsStore.providers.map((p) => p.name),
    ).provider;
    // Side chats and conductor/overflow actions also use the composer's
    // account. Confirmation dialogs retain the original pin across refreshes.
    const { accountId, warning } = resolveComposerAccount(
      wsStore.providers,
      model,
      requestedAccount ?? (!controls && provider ? loadStoredAccounts()[provider] : undefined),
      !!controls || !!requestedAccount,
    );
    const configurationWarning =
      warning ??
      ((controls || requestedAccount) &&
      accountId &&
      accountId !== wsStore.providers.find((p) => p.name === provider)?.activeAccountId
        ? null // The recipient's pinned account is validated by backend admission.
        : getModelConfigurationWarning(wsStore.providers, model));
    if (configurationWarning) {
      toastStore.error(configurationWarning);
      deps.openSettings('providers');
      return false;
    }
    let sessionId = intent.sessionId;
    if (!sessionId) {
      if (!projectStore.currentPath) {
        deviceStore.openCreator();
        return false;
      }
      sessionId = await sessionStore.newChat();
      if (!sessionId) return false;
    }
    const remote = provider && wsStore.providers.find((item) => item.name === provider);
    const consentKey = JSON.stringify([sessionId, provider, remote && remote.remoteHostName]);
    if (remote && remote.remoteAgentic && !agenticConsent.has(consentKey)) {
      agenticConsentPrompt = {
        hostName: remote.remoteHostName ?? remote.label ?? 'the host',
        pending: { ...pending, accountId, intent: { ...intent, sessionId } },
        consentKey,
      };
      return false;
    }
    const target = { action: intent.action, expectedRunId: intent.expectedRunId };
    if (intent.agentId) {
      return wsStore.sendAgentMessage(sessionId, intent.agentId, message, model, reasoningLevel, {
        ...target,
        attachments,
        speedTier,
        imageInputMode,
        modelParameters,
        fusion,
        accountId,
      });
    }
    return wsStore.sendMessage(
      sessionId,
      message,
      model,
      reasoningLevel,
      attachments,
      speedTier,
      imageInputMode,
      modelParameters,
      fusion,
      target,
      accountId,
    );
  }

  function send(
    message: string,
    model?: string,
    reasoningLevel?: string,
    attachments?: Attachment[],
    speedTier?: string,
    imageInputMode?: ImageInputMode,
    modelParameters?: Record<string, number | string>,
    fusion?: FusionSelection,
    accountId?: string,
    intent: ComposerSendIntent = {
      sessionId: sessionStore.activeSessionId,
      agentId: deps.selectedAgentId() || undefined,
      action: 'send',
    },
  ): Promise<boolean> {
    return sendPending({
      message,
      model,
      reasoningLevel,
      attachments,
      speedTier,
      imageInputMode,
      modelParameters,
      fusion,
      accountId,
      intent,
    });
  }

  function sendSideChat(sessionId: string, message: string, onAccepted: () => void) {
    if (!sessionId) return Promise.resolve(false);
    const saved = loadComposerSessionState(sessionId);
    const controls = sessionStore.sessions?.find((item) => item.id === sessionId)?.composerControls;
    return sendPending({
      message,
      model: controls ? `${controls.provider}:${controls.model}` : saved.model || undefined,
      reasoningLevel: saved.reasoningLevel || undefined,
      speedTier: saved.speedTier ?? undefined,
      modelParameters: saved.modelParameters,
      fusion: saved.fusion,
      intent: { sessionId, action: 'send', onAccepted },
    });
  }

  async function confirmAgenticConsent() {
    const prompt = agenticConsentPrompt;
    if (!prompt) return;
    agenticConsentPrompt = null;
    agenticConsent = new Set([...agenticConsent, prompt.consentKey]);
    if (await sendPending(prompt.pending)) prompt.pending.intent.onAccepted?.();
  }

  /** The conductor explicitly requests steering of its captured chat. */
  function conductorSteerManager(
    sessionId: string,
    text: string,
    target: ChatSendIntent,
  ): Promise<boolean> {
    if (isDemoMode || !sessionId || !text.trim()) return Promise.resolve(false);
    const usesManagerComposer =
      sessionStore.activeSessionId === sessionId && !deps.selectedAgentId();
    const saved = loadComposerSessionState(sessionId);
    const controls = sessionStore.sessions?.find((item) => item.id === sessionId)?.composerControls;
    return sendPending({
      message: text,
      model: controls
        ? `${controls.provider}:${controls.model}`
        : (usesManagerComposer ? deps.activeComposerModel() : saved.model) || undefined,
      reasoningLevel:
        (usesManagerComposer ? deps.activeComposerReasoning() : saved.reasoningLevel) || undefined,
      intent: { ...target, sessionId },
    });
  }

  function stop() {
    if (isDemoMode) {
      void import('$lib/demo.svelte').then((m) => m.demoStop());
      return;
    }
    const sessionId = sessionStore.activeSessionId;
    const agentId = deps.selectedAgentId();
    if (!sessionId) return;
    if (agentId) {
      void wsStore.cancelAgent(sessionId, agentId).catch(() => undefined);
      return;
    }
    void wsStore.cancelSession(sessionId).catch(() => undefined);
  }

  return {
    get agenticConsentPrompt() {
      return agenticConsentPrompt;
    },
    set agenticConsentPrompt(next) {
      agenticConsentPrompt = next;
    },
    get noProjectPrompt() {
      return noProjectPrompt;
    },
    set noProjectPrompt(next: boolean) {
      noProjectPrompt = next;
    },
    send,
    sendSideChat,
    stop,
    confirmAgenticConsent,
    conductorSteerManager,
  };
}
