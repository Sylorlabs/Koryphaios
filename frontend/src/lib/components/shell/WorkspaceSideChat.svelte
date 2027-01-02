<script lang="ts">
  import { tick, untrack } from 'svelte';
  import ArrowDown from 'lucide-svelte/icons/arrow-down';
  import ArrowUpRight from 'lucide-svelte/icons/arrow-up-right';
  import MessageSquare from 'lucide-svelte/icons/message-square';
  import type { FusionSelection } from '@koryphaios/shared';
  import { agentStore } from '$lib/stores/agents.svelte';
  import { loadComposerSessionState } from '$lib/stores/composer-session-state';
  import { feedStore } from '$lib/stores/feed.svelte';
  import { runStateStore } from '$lib/stores/run-state.svelte';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';
  import { wsStore } from '$lib/stores/websocket.svelte';
  import { theme } from '$lib/stores/theme.svelte';
  import { renderChatMarkdown } from '$lib/utils/chat-markdown';
  import { fitHtmlSandboxes } from '$lib/utils/html-sandbox';
  import { toolPresentation } from '$lib/utils/tool-presentation';
  import type { ComposerSendIntent } from '$lib/composer/send-intent';
  import type { ImageInputMode } from '$lib/utils/image-input-fallback';
  import type { SettingsTab } from '$lib/utils/settings-catalog';
  import ContextCacheBar from '../ContextCacheBar.svelte';
  import CommandInput, { type Attachment } from '../CommandInput.svelte';
  import SteeringStatus from '../SteeringStatus.svelte';
  import WorkspacePlan from './WorkspacePlan.svelte';
  import { workspacePlan, requestsPlanOpen, sessionPlanFeed } from './workspace-tabs.svelte';
  import { implementationPrompt, originalPlanRequest, validatePlanReadiness } from '$lib/utils/plan-handoff';
  import ThinkingBlock from '../ThinkingBlock.svelte';

  export type SideChatComposerSend = (
    message: string,
    model?: string,
    reasoningLevel?: string,
    attachments?: Attachment[],
    speedTier?: string,
    imageInputMode?: ImageInputMode,
    modelParameters?: Record<string, number | string>,
    fusion?: FusionSelection,
    accountId?: string,
    intent?: ComposerSendIntent,
  ) => Promise<boolean> | boolean;

  let {
    sessionId,
    active,
    model,
    onsend,
    onComposerSend,
    ontitle,
    onExecuteCommand,
    onOpenSettings,
    onOpenWorkflows,
    onAdvancedGit,
    slashCommands = [],
    fileMentions = [],
    onRefreshFileMentions,
  }: {
    sessionId: string;
    active: boolean;
    model: string;
    onsend: (message: string, onAccepted: () => void) => Promise<boolean>;
    onComposerSend?: SideChatComposerSend;
    ontitle: (title: string) => void;
    onExecuteCommand?: (command: string) => Promise<boolean> | boolean;
    onOpenSettings?: (section?: 'advanced' | SettingsTab, agentSection?: 'permissions') => void;
    onOpenWorkflows?: (draft: string) => void;
    onAdvancedGit?: (sessionId: string) => void;
    slashCommands?: Array<{ command: string; label: string; description: string }>;
    fileMentions?: string[];
    onRefreshFileMentions?: (query?: string) => Promise<string[] | void>;
  } = $props();

  let reader = $state.raw<ReturnType<typeof feedStore.sessionReader>>();
  let draft = $state('');
  let selectedModel = $state('');
  let selectedReasoning = $state('');
  let stopping = $state(false);
  let savingToSidebar = $state(false);
  let loading = $state(false);
  let hasEarlierMessages = $state(false);
  let historyError = $state('');
  let actionError = $state('');
  let scroll = $state<HTMLElement>();
  let follow = $state(true);
  let historyRequest: AbortController | undefined;
  let generation = 0;
  const owner = $derived(sessionId);
  const session = $derived(sessionStore.sessions.find((item) => item.id === owner));
  const interactionMode = $derived(session?.interactionMode ?? 'act');
  const rows = $derived((reader?.() ?? []).filter((entry) => !entry.userHidden));
  const planRows = $derived(sessionPlanFeed(rows, sessionId, session?.forkedAt));
  const planEntry = $derived(workspacePlan(planRows, interactionMode === 'plan'));
  const planReady = $derived(interactionMode === 'plan' && !!planEntry &&
    planRows.findLast((row) => row.type === 'content' && row.agentId !== 'user')?.id === planEntry.id &&
    validatePlanReadiness(planEntry.text).ready);
  let planShowing = $state(false);
  let consumedPlanRequest = $state('');
  $effect(() => {
    const request = interactionMode === 'plan' && requestsPlanOpen(planEntry) && planRows.findLast((row) => row.type === 'content' && row.agentId !== 'user')?.id === planEntry?.id ? planEntry!.id : '';
    if (active && request && request !== consumedPlanRequest) {
      consumedPlanRequest = request;
      planShowing = true;
    }
  });
  const isRunning = $derived(runStateStore.isRunning(sessionId) || wsStore.isSessionBusy(sessionId));
  const isWaiting = $derived(runStateStore.isWaiting(sessionId));
  const waitingReason = $derived(runStateStore.getWaitingReason(sessionId));
  const steering = $derived(agentStore.getSteeringSnapshot(owner, 'kory-manager'));
  const activeRunId = $derived(runStateStore.getRunId(sessionId) ?? steering.activeRunId ?? undefined);
  const busy = $derived(isRunning || isWaiting);
  const paused = $derived(
    wsStore.getManagerStatusForSession(sessionId) === 'waiting_user' ||
      wsStore.pendingPermissions.some((item) => item.sessionId === sessionId),
  );

  $effect(() => {
    const title = session?.title;
    if (title && title !== 'New Session') untrack(() => ontitle(title));
  });

  async function refresh() {
    const id = sessionId;
    if (!id) return;
    historyRequest?.abort();
    const controller = new AbortController();
    historyRequest = controller;
    loading = true;
    historyError = '';
    try {
      const [messages] = await Promise.all([
        sessionStore.fetchMessages(id, controller.signal),
        feedStore.loadFeedPersistence(id),
      ]);
      if (!controller.signal.aborted && id === sessionId) {
        hasEarlierMessages = sessionStore.getMessagePageInfo(messages)?.hasMore === true;
        reader = feedStore.sessionReader(id, messages);
      }
    } catch (error) {
      if (!controller.signal.aborted && id === sessionId)
        historyError = error instanceof Error ? error.message : 'Could not load this chat.';
    } finally {
      if (!controller.signal.aborted && id === sessionId) loading = false;
    }
  }

  $effect(() => {
    const id = owner;
    actionError = historyError = '';
    planShowing = false; consumedPlanRequest = '';
    stopping = loading = hasEarlierMessages = false;
    follow = true;
    if (id)
      untrack(() => {
        reader = feedStore.sessionReader(id, []);
        wsStore.subscribeToSession(id);
        void refresh();
      });
    else reader = undefined;
    return () => {
      generation++;
      historyRequest?.abort();
    };
  });

  // Reconcile the live lane with durable messages when a run finishes.
  let previousRun = '';
  $effect(() => {
    const id = sessionId;
    const finished = previousRun === id && !busy;
    previousRun = busy ? id : '';
    if (id && finished) untrack(() => void refresh());
  });

  function jump() {
    if (scroll) scroll.scrollTop = scroll.scrollHeight;
    follow = true;
  }

  $effect(() => {
    if (!active || !scroll || !follow) return;
    void rows.at(-1)?.text;
    void tick().then(() => {
      if (active && follow) jump();
    });
  });

  async function handleSend(
    message: string,
    chosenModel?: string,
    reasoningLevel?: string,
    attachments?: Attachment[],
    speedTier?: string,
    imageInputMode?: ImageInputMode,
    modelParameters?: Record<string, number | string>,
    fusion?: FusionSelection,
    accountId?: string,
    intent?: ComposerSendIntent,
  ): Promise<boolean> {
    if (!sessionId) return false;
    const token = generation;
    actionError = '';
    const originalOnAccepted = intent?.onAccepted;
    let accepted = false;
    const onAccepted = () => {
      if (accepted || token !== generation) return;
      accepted = true;
      originalOnAccepted?.();
      follow = true;
      void refresh();
    };
    const scopedIntent: ComposerSendIntent = {
      action: intent?.action ?? 'send',
      expectedRunId: intent?.expectedRunId,
      sessionId,
      onAccepted,
    };
    try {
      const ok = onComposerSend
        ? await onComposerSend(
            message,
            chosenModel || loadComposerSessionState(owner).model || undefined,
            reasoningLevel,
            attachments,
            speedTier,
            imageInputMode,
            modelParameters,
            fusion,
            accountId,
            scopedIntent,
          )
        : await onsend(message, onAccepted);
      if (ok) onAccepted();
      return !!ok;
    } catch (error) {
      if (token === generation)
        actionError = error instanceof Error ? error.message : 'Could not send this message.';
      return false;
    }
  }

  async function approveSidePlan() {
    const id = sessionId;
    const token = generation;
    if (!active || !id || !planReady || !planEntry || busy) return;
    const prompt = implementationPrompt(originalPlanRequest(planRows, session?.title ?? 'Approved plan'), planEntry.text);
    if (!(await sessionStore.setInteractionMode(id, 'act')) || token !== generation || !active || id !== sessionId) return;
    if (await handleSend(prompt, selectedModel, selectedReasoning) && token === generation) planShowing = false;
  }

  async function saveToSidebar() {
    if (!sessionId || savingToSidebar) return;
    const id = sessionId;
    const token = generation;
    savingToSidebar = true;
    try {
      if (await sessionStore.saveSideChat(id) && token === generation) {
        toastStore.info('Saved to sidebar');
      }
    } finally {
      if (token === generation) savingToSidebar = false;
    }
  }

  async function stop() {
    if (stopping || !sessionId) return;
    const token = generation;
    stopping = true;
    actionError = '';
    try {
      await wsStore.cancelSession(sessionId);
    } catch (error) {
      if (token === generation)
        actionError = error instanceof Error ? error.message : 'Could not stop this turn.';
    } finally {
      if (token === generation) stopping = false;
    }
  }
</script>

<section class="side-chat" aria-label="Side chat">
  {#if session?.temporarySideChat}
    <div class="temporary-banner">
      <span>Temporary side chat</span>
      <button type="button" disabled={savingToSidebar} onclick={saveToSidebar}>
        {savingToSidebar ? 'Saving…' : 'Save to sidebar'}
      </button>
    </div>
  {/if}
  <div class="plan-toggle">
    <button type="button" aria-expanded={planShowing} onclick={() => planShowing = !planShowing}>
      {planShowing ? 'Back to side chat' : 'View side chat plan'}
    </button>
  </div>
  {#if planShowing}
    <div class="side-plan" aria-label="Side chat plan">
      <WorkspacePlan {sessionId} text={planEntry?.text ?? ''} ready={planReady} {busy} approve={approveSidePlan} />
    </div>
  {:else}
  <div
    class="scroller"
    bind:this={scroll}
    onscroll={(event) => {
      const node = event.currentTarget;
      follow = node.scrollHeight - node.scrollTop - node.clientHeight < 56;
    }}
  >
    <div class="thread" role="log" aria-label="Side chat messages" use:fitHtmlSandboxes>
      {#if hasEarlierMessages}
        <button type="button" onclick={() => sessionStore.openSession(sessionId)}>
          Open full history <ArrowUpRight size={13} />
        </button>
      {/if}
      {#if historyError}
        <p role="alert">{historyError} <button type="button" onclick={refresh}>Retry</button></p>
      {/if}
      {#if !rows.length && !historyError && !busy && !paused}
        <div class="empty">
          {#if loading}Loading chat…
          {:else}
            <MessageSquare size={22} />
            <strong>Side chat</strong>
            <span>This conversation has its own history.</span>
          {/if}
        </div>
      {/if}
      {#each rows as row (row.id)}
        {#if row.type === 'user_message'}
          <div class="user">{row.text}</div>
        {:else if row.type === 'content'}
          <div class="markdown-content">
            {@html renderChatMarkdown(row.text, undefined, theme.renderKey)}
          </div>
        {:else if row.type === 'thinking'}
          <ThinkingBlock
            text={row.text}
            durationMs={row.durationMs}
            thinkingStartedAt={row.thinkingStartedAt}
            agentName={row.agentName}
            finalized={row.thinkingFinalized ?? false}
            thinkingTokens={row.metadata?.thinkingTokens as number | undefined}
            timeUnknown={row.durationUnknown === true}
            stepMs={row.metadata?.stepMs as number | undefined}
            active={row.metadata?.reasoningActive === true}
            reasoningKind={row.metadata?.reasoningKind as import('@koryphaios/shared').ReasoningKind | undefined}
          />
        {:else if row.type === 'tool_call' || row.type === 'tool_result'}
          <details>
            <summary
              >{toolPresentation(row).name || 'Tool'} · {row.type === 'tool_call'
                ? 'Running'
                : 'Result'}</summary
            >
            <pre>{row.text}</pre>
          </details>
        {:else if row.type === 'error'}
          <p role="alert">{row.text}</p>
        {:else if row.text}
          <p class="notice">{row.text}</p>
        {/if}
      {/each}
      {#if busy && !paused}<p class="notice" role="status">Working…</p>{/if}
    </div>
  </div>
  {/if}
  <div class="controls">
    {#if !follow}<button type="button" class="latest" aria-label="Jump to latest" onclick={jump}
        ><ArrowDown size={15} /></button
      >{/if}
    {#if paused}
      <p class="paused" role="status">
        Waiting for your input.
        <button type="button" onclick={() => sessionStore.openSession(sessionId)}
          >Open chat <ArrowUpRight size={13} /></button
        >
      </p>
    {/if}
    {#if actionError}<p class="error-line" role="alert">{actionError}</p>{/if}
    {#if active && sessionId}
      <ContextCacheBar {sessionId} includeGlobalCacheDiagnostics={false} compactUnavailableReason="Compaction is unavailable in a side chat until the selected account can be pinned safely." />
      <SteeringStatus {sessionId} running={busy} />
      <CommandInput
        {sessionId}
        draftKey={sessionId}
        bind:value={draft}
        bind:selectedModel
        bind:selectedReasoningLevel={selectedReasoning}
        initialModel={loadComposerSessionState(owner).model || ''}
        onSend={handleSend}
        {activeRunId}
        busySendAction={session?.busySendAction}
        queuePaused={steering.paused}
        {isRunning}
        isStopping={stopping}
        {isWaiting}
        {waitingReason}
        onStop={stop}
        {onExecuteCommand}
        {onOpenSettings}
        onOpenWorkflows={onOpenWorkflows ? () => onOpenWorkflows(draft) : undefined}
        {slashCommands}
        {fileMentions}
        {onRefreshFileMentions}
        placeholder="Message side chat…"
        {interactionMode}
        onInteractionModeChange={async (mode) => {
          if (!sessionId) return;
          if (await sessionStore.setInteractionMode(sessionId, mode)) {
            toastStore.info(
              mode === 'plan'
                ? 'Plan mode active. It does not block edits: your permission preset still decides what is allowed'
                : 'Act mode active',
            );
          }
        }}
        {onAdvancedGit}
      />
    {/if}
  </div>
</section>

<style>
  .temporary-banner {
    display:flex;
    align-items:center;
    justify-content:space-between;
    gap:8px;
    padding:6px 12px;
    color:var(--color-text-muted);
    font-size:var(--text-xs);
    border-bottom:1px solid var(--color-border);
  }
  .temporary-banner button { color:var(--color-text-primary); font-weight:500; }
  .plan-toggle { display:flex; justify-content:flex-end; padding:4px 12px; }
  .plan-toggle button { color:var(--color-text-secondary); padding:4px 8px; }
  .side-plan { flex:1; min-height:0; overflow:hidden; }
  .side-chat {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    min-width: 0;
    color: var(--color-text-primary);
    font-size: var(--text-sm);
    background: var(--color-surface-1);
  }
  .scroller {
    flex: 1;
    min-height: 0;
    overflow: auto;
    overscroll-behavior: contain;
  }
  .thread {
    box-sizing: border-box;
    width: 100%;
    max-width: 820px;
    margin-inline: auto;
    padding: 14px;
    overflow-wrap: anywhere;
    display: flex;
    flex-direction: column;
    min-height: 100%;
    gap: 14px;
    line-height: 1.6;
  }
  .controls {
    position: relative;
    flex: none;
    min-width: 0;
    background: var(--color-surface-1);
  }
  .empty {
    flex: 1;
    display: flex;
    flex-direction: column;
    justify-content: center;
    align-items: center;
    gap: 6px;
    text-align: center;
    color: var(--color-text-muted);
  }
  .empty strong {
    font-weight: var(--font-medium);
    color: var(--color-text-primary);
  }
  .user {
    align-self: flex-end;
    background: var(--color-surface-2);
    border-radius: var(--radius-xl);
    padding: 9px 14px;
    max-width: 92%;
    white-space: pre-wrap;
  }
  .markdown-content {
    min-width: 0;
    overflow-x: auto;
  }
  .notice,
  details,
  .paused {
    font-size: var(--text-xs);
    color: var(--color-text-muted);
  }
  details pre {
    white-space: pre-wrap;
    max-height: 15rem;
    overflow: auto;
    padding: 8px;
    background: var(--color-surface-0);
    font-family: var(--font-mono);
  }
  button,
  summary {
    cursor: pointer;
  }
  .thread button,
  .paused button,
  .latest {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    color: var(--color-accent);
  }
  .latest {
    position: absolute;
    left: 50%;
    bottom: calc(100% + 6px);
    transform: translateX(-50%);
    width: 30px;
    height: 30px;
    border-radius: 50%;
    border: 1px solid var(--color-border);
    background: var(--color-surface-2);
    color: var(--color-text-primary);
    z-index: 2;
  }
  .paused {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 14px;
    flex-wrap: wrap;
  }
  .error-line,
  .thread [role='alert'] {
    color: var(--color-error);
    white-space: pre-wrap;
    font-size: var(--text-xs);
    padding: 4px 14px;
  }
</style>
