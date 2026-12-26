import { sessionStore } from '$lib/stores/sessions.svelte';
import { projectStore } from '$lib/stores/project.svelte';
import { wsStore } from '$lib/stores/websocket.svelte';
import { toastStore } from '$lib/stores/toast.svelte';
import { deviceStore } from '$lib/stores/devices.svelte';
import { runStateStore } from '$lib/stores/run-state.svelte';
import { isDemoMode, isFullDemo, isPublicPreview } from '$lib/demo.svelte';
import type { FusionSelection } from '@koryphaios/shared';
import type { ImageInputMode } from '$lib/utils/image-input-fallback';
import { getModelConfigurationWarning, parseProviderModelSelection } from '$lib/utils/model-config';
import type { SettingsTab } from '$lib/utils/settings-catalog';

/** A send held back until a gate is answered (project folder, host consent). */
export interface PendingSend {
  message: string;
  model?: string;
  reasoningLevel?: string;
  attachments?: Array<{ type: string; data: string; name: string }>;
  speedTier?: string;
  imageInputMode?: ImageInputMode;
  modelParameters?: Record<string, number | string>;
  fusion?: FusionSelection;
  accountId?: string;
}

interface SendOrchestratorDeps {
  /** Selected rail agent — sends steer to it instead of the manager. */
  selectedAgentId: () => string;
  setComposerDraft: (value: string) => void;
  /** Bump the composer's clear-draft counter after a confirmed send. */
  requestClearDraft: () => void;
  /** Open the settings drawer (provider configuration warnings). */
  openSettings: (tab: SettingsTab) => void;
  activeComposerModel: () => string;
  activeComposerReasoning: () => string;
}

/**
 * Send/steer/stop for the main page: demo replay, the no-project gate, model
 * configuration warnings, remote agentic host consent, session creation on
 * first send, agent-thread routing, and spoken steering via the conductor.
 */
export function createSendOrchestrator(deps: SendOrchestratorDeps) {
  // Session-scoped consent for remote CLI (agentic) providers that copy the
  // project to the host. Keyed by provider name.
  let agenticConsent = $state<Set<string>>(new Set());
  let agenticConsentPrompt = $state<{
    provider: string;
    hostName: string;
    pending: PendingSend;
  } | null>(null);
  // Set when the user tries to send without a project open — holds the pending
  // message so it can be dispatched after they pick a project or opt into home.
  let noProjectPrompt = $state<PendingSend | null>(null);

  async function send(
    message: string,
    model?: string,
    reasoningLevel?: string,
    attachments?: Array<{ type: string; data: string; name: string }>,
    speedTier?: string,
    imageInputMode?: ImageInputMode,
    modelParameters?: Record<string, number | string>,
    fusion?: FusionSelection,
    accountId?: string,
  ): Promise<boolean> {
    if (isPublicPreview) {
      // Public preview: only the selected example prompt can run, and only
      // through the scripted controller. Arbitrary chat is never dispatched.
      deps.setComposerDraft('');
      void import('$lib/public-preview.svelte').then((m) => m.previewSend());
      return true;
    }
    if (isDemoMode) {
      deps.setComposerDraft('');
      // Full demo: simulate a manager turn for the user's own prompt.
      // Guided demo: replay the scripted example turn.
      void import('$lib/demo.svelte').then((m) =>
        isFullDemo ? m.demoSend(message) : m.replayDemo(),
      );
      return true;
    }
    if (!projectStore.currentPath && !deviceStore.activeChat) {
      // Fail closed until the user chooses a current folder. Treating HOME as
      // an ephemeral project conflicted with authoritative workspace refresh:
      // the next snapshot correctly rejected the broad path and detached the
      // newly created session.
      noProjectPrompt = {
        message,
        model,
        reasoningLevel,
        attachments,
        speedTier,
        imageInputMode,
        modelParameters,
        fusion,
        accountId,
      };
      return false;
    }
    const configurationWarning = getModelConfigurationWarning(wsStore.providers, model);
    if (configurationWarning) {
      toastStore.error(configurationWarning);
      deps.openSettings('providers');
      return false;
    }
    // Remote CLI model: copies this project to the host to run there. Confirm
    // once per session so the client always knows their files are leaving.
    const providerName =
      parseProviderModelSelection(
        model,
        wsStore.providers.map((p) => p.name),
      ).provider ?? '';
    const remoteProvider = providerName
      ? wsStore.providers.find((p) => p.name === providerName)
      : undefined;
    if (remoteProvider?.remoteAgentic && !agenticConsent.has(providerName)) {
      agenticConsentPrompt = {
        provider: providerName,
        hostName: remoteProvider.remoteHostName ?? remoteProvider.label ?? 'the host',
        pending: {
          message,
          model,
          reasoningLevel,
          attachments,
          speedTier,
          imageInputMode,
          modelParameters,
          fusion,
          accountId,
        },
      };
      return false;
    }
    if (!message.trim() && !(attachments && attachments.length > 0)) return false;

    // A first send can use an already selected project, but every chat needs
    // an explicit folder. Returning false preserves the composer draft.
    if (!sessionStore.activeSessionId) {
      if (!projectStore.currentPath) {
        deviceStore.openCreator();
        return false;
      }
      const createdSessionId = await sessionStore.newChat();
      if (!createdSessionId) return false;
    }
    const sessionId = sessionStore.activeSessionId;
    const agentId = deps.selectedAgentId();
    if (agentId) {
      // Sub-agents get the same controls as the manager: the composer's model
      // and reasoning pickers apply to the selected agent's next turn.
      return wsStore.sendAgentMessage(sessionId, agentId, message, model, reasoningLevel);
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
      false,
      accountId,
    );
  }

  /** Steering is a cancel-then-continue handoff, not a second concurrent turn.
   * The websocket store waits for the captured cancellation to settle before
   * admitting the new instruction, so the provider never has two live turns
   * competing for the same session. */
  async function steer(
    message: string,
    model?: string,
    reasoningLevel?: string,
    attachments?: Array<{ type: string; data: string; name: string }>,
    speedTier?: string,
    imageInputMode?: ImageInputMode,
    modelParameters?: Record<string, number | string>,
    fusion?: FusionSelection,
    accountId?: string,
  ): Promise<boolean> {
    if (isDemoMode) {
      void import('$lib/demo.svelte').then((m) => {
        m.demoStop();
        void m.demoSend(message);
      });
      return true;
    }
    const sessionId = sessionStore.activeSessionId;
    if (!sessionId) return false;
    const agentId = deps.selectedAgentId();
    if (agentId) {
      if (!message.trim()) return false;
      try {
        await wsStore.cancelAgent(sessionId, agentId);
        return wsStore.sendAgentMessage(sessionId, agentId, message, model, reasoningLevel);
      } catch {
        return false;
      }
    }
    return wsStore.steerMessage(
      sessionId,
      message,
      model,
      reasoningLevel,
      attachments,
      speedTier,
      imageInputMode,
      modelParameters,
      fusion,
      accountId,
    );
  }

  async function confirmAgenticConsent() {
    const p = agenticConsentPrompt;
    if (!p) return;
    agenticConsent = new Set([...agenticConsent, p.provider]);
    agenticConsentPrompt = null;
    const pending = p.pending;
    const sent = await send(
      pending.message,
      pending.model,
      pending.reasoningLevel,
      pending.attachments,
      pending.speedTier,
      pending.imageInputMode,
      pending.modelParameters,
      pending.fusion,
      pending.accountId,
    );
    if (sent) deps.requestClearDraft();
  }

  /** Steering spoken to the voice conductor. Always addresses the manager of
   *  the chat the command was spoken in (never the rail's selected worker),
   *  with the composer's model and the same configuration checks as a send. */
  async function conductorSteerManager(sessionId: string, text: string): Promise<boolean> {
    if (isDemoMode || !sessionId || !text.trim()) return false;
    const model = deps.activeComposerModel() || undefined;
    const reasoningLevel = deps.activeComposerReasoning() || undefined;
    const configurationWarning = getModelConfigurationWarning(wsStore.providers, model);
    if (configurationWarning) {
      toastStore.error(configurationWarning);
      return false;
    }
    const providerName =
      parseProviderModelSelection(
        model,
        wsStore.providers.map((p) => p.name),
      ).provider ?? '';
    const remoteProvider = providerName
      ? wsStore.providers.find((p) => p.name === providerName)
      : undefined;
    if (remoteProvider?.remoteAgentic && !agenticConsent.has(providerName)) {
      toastStore.info('Send one message from the composer to approve the remote host first.');
      return false;
    }
    return runStateStore.isRunning(sessionId)
      ? wsStore.steerMessage(sessionId, text, model, reasoningLevel)
      : wsStore.sendMessage(sessionId, text, model, reasoningLevel);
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
      // Capture both identities before the asynchronous request. A late
      // response belongs to this turn only and cannot cancel a replacement
      // turn in another session or agent thread.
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
    set noProjectPrompt(next: PendingSend | null) {
      noProjectPrompt = next;
    },
    send,
    steer,
    confirmAgenticConsent,
    conductorSteerManager,
    stop,
  };
}

export type SendOrchestrator = ReturnType<typeof createSendOrchestrator>;
