// AgentThreadService — the agent steering and thread lane, extracted from
// KoryManager.
//
// One service owns the whole sub-agent lane: the durable steering queues
// (manager + per-agent), agent thread entries and runs, the per-agent and
// manager fallback chains (hop state lives on SessionRuntime), thread-local
// manage_context controls and archiving, and the control/introspection API
// the routes and tools consume (snapshots, set_controls, prune, cancel).
//
// Session claims, run lifecycle, routing, provider/tool registries and event
// emission stay manager-owned; the service reaches them through the narrow
// AgentThreadHost seam. Every host callback is an arrow that re-dispatches
// through `this.<method>` on the manager, so a test that installs an own
// property on the manager (runAgentThread, processProviderTurn,
// installAgentContextControls, executeToolCall, …) still intercepts the lane
// exactly as it did when this code lived on KoryManager itself.

import { skillContextControls } from '../../tools/skills';
import type { AsyncLocalStorage } from 'node:async_hooks';

import { nanoid } from 'nanoid';

import {
  DEFAULT_FALLBACK_TRIGGERS,
  SANDBOX_PRESETS,
  determineAutoReasoningLevel,
  normalizeReasoningLevel,
  type AgentControlsSnapshot,
  type AgentFallbackStep,
  type AgentIdentity,
  type AgentStatus,
  type AgentSteeringCommand,
  type FallbackChain,
  type FallbackChainRole,
  type FallbackStep,
  type ProviderName,
  type Session,
  type SessionAgentOverrides,
  type SessionFallbackHopPayload,
  type SessionManagerControl,
  type StreamThinkingPayload,
  type WSMessage,
  type WorkerDomain,
} from '@koryphaios/shared';
import { AGENT, DOMAIN } from '../../constants';
import {
  createIdleAbortSignal,
  mergeAbortSignals,
  splitProviderKey,
  type Provider,
  type ProviderEvent,
  type ProviderRegistry,
} from '../../providers';
import { projectWorkerContext } from './worker-context';
import { applyContextWindowOverride, resolveTrustedContextWindow } from '../../providers/models';
import { projectionMessagesTokenUpperBound } from '../../cache/context-window-projection';
import { projectMessagesForProvider, type ProviderMessage } from '../../providers/types';
import {
  appendToolExchange,
  ToolCallStream,
  ToolRepairExhausted,
  recordToolOutcome,
} from './tool-call-stream';
import { ProviderReplayBlocked, providerStreamFailure } from '../../providers/provider-retry';
import { usageLimitHintsFromError } from '../../providers/usage-limit-reset';
import {
  deriveToolContext,
  type ToolCallInput,
  type ToolCallOutput,
  type ToolContext,
  type ToolRegistry,
} from '../../tools';
import { toolResultDisplayImages, withoutToolImages } from '../../tools/tool-images';
import { filterToolDefsForNotesPermissions } from '../../notes/notes-settings';
import { koryLog, serverLog } from '../../logger';
import { redactSecretsInText } from '../../security';
import { ConflictError } from '../../errors/types';
import { canonicalSessionTurnInputHash } from '../../runs/session-run-store';
import {
  captureLinkedTurnGrant,
  withLinkedTurnGrant,
  DeviceTurnGrantUnavailableError,
} from '../../devices/turn-provider-scope';
import { attachmentInputBlocks, mediaInputAdmissionError } from '../../providers/media-input';
import {
  imageAttachmentAdmissionError,
  loadImageInputCapability,
  omitImageInputs,
} from '../../providers/attachment-admission';
import { normalizeSpeedTier } from '../../providers/speed-tiers';
import { ProviderWait, retryScheduledMessage } from './provider-wait';
import {
  hasReasoningUpdate,
  reasoningDeltaMetadata,
  reasoningStopMetadata,
  reasoningTokenCount,
} from './stream-reasoning';
import { providerMemoryContext } from '../../billing/provider-memory';
import { projectCoordinationContext } from './project-coordination';
import { captureDeliveredMemory } from '../../memory/user-memory';
import { bindSteering, canSteer, deliverSteer } from './NativeSteering';
import { agentSteeringStore } from '../../stores/agent-steering-store';
import {
  getSessionAgentOverrides,
  syncSessionAgentOverrides,
} from '../../stores/session-agent-overrides';
import type { ISessionStore } from '../../stores/session-store';
import type { SessionRunCoordinator } from '../../runs/session-run-coordinator';
import { loadAgentSettingsForSession, type AgentSettings } from '../../agent-settings';
import {
  shouldExposeWebSearchTool,
  multiSourceResearchGuidance,
} from '../../providers/cli-research';
import { supportsKoryControlPlaneTools } from '../../providers/provider-harness';
import { decideToolPermission } from '../../tools/permission-policy';
import { runAtDelegationDepth } from '../delegation-depth';
import { getContextArchive } from '../context-archive';
import { createCriticWorkspace } from '../critic-workspace';
import {
  WORKER_OUTPUT_TOKEN_LIMIT,
  compilePrompt,
  createTaskContract,
  estimateOccupiedContextTokenUpperBound,
} from '../prompts';
import { skillBudgetSelection } from '../skill-context-budget';
import {
  beginFallbackTurnState,
  classifyFallbackFailure,
  decideFallbackHop,
  fallbackReasonEnabled,
  formatFallbackExhaustedSummary,
  onFallbackChainExhausted,
  resolveFallbackChain,
  type FallbackHopRecord,
} from '../fallback-chain';
import { normalizeFallbackStepsInput, toAgentFallbackSteps } from '../fallback-chain-input';
import {
  TOOL_CONTEXT_SUMMARY_MAX_CHARS,
  fallbackToolOutputPreview,
  formatToolContextTimestamp,
  isSummaryWorthwhile,
  normalizeToolContextMode,
  renderHiddenToolOutput,
  renderSummaryHeader,
  type ToolContextMode,
} from '../../tool-context-policy';
import { hostSteerBatchId, type AgentThreadEntry, type AgentThreadState } from '../agent-thread';
import type {
  AdmittedTaskInput,
  AdmittedWorkContext,
  ManagerFallbackOutcome,
  SessionTurnAdmission,
  SessionTurnCommandInput,
  SessionTurnReason,
  SessionTurnSubmission,
  ThreadToolContextState,
} from '../manager';
import type { CriticGateResult } from './CriticService';
import type { EventEmitterService } from './EventEmitterService';
import type { ManagerRunHandle, ManagerRunLifecycle } from './ManagerRunLifecycle';
import type { SessionRuntimeManagerControl, SessionRuntimeRegistry } from './SessionRuntime';
import type { CompletedToolCall, InternalMessage } from './TurnRuntime.types';
import { TurnUsageFold } from './turn-usage-fold';
import type { WorkerLifecycleService } from './WorkerLifecycleService';
import { discardTree } from '../../runtime/discard-tree';
import { laneRun } from '../../runtime/lanes';

/** Encourages every manager to close a turn with buttons when a decision waits. */
const MAX_COMPLETED_AGENT_THREADS_PER_SESSION = 24;

/** Seams into KoryManager. Every entry is late-bound: the host closures call
 *  `this.<method>` on the manager so own-property test patches keep
 *  intercepting the lane, and store getters are read at call time because the
 *  manager's store fields can be swapped after construction. */
export interface AgentThreadHost {
  emitWSMessage(sessionId: string, type: string, payload: WSMessage['payload']): void;
  emitCompilationWarnings(
    sessionId: string,
    warnings: readonly string[] | undefined,
    provider: string,
    model: string | undefined,
  ): void;
  sessionStore(): ISessionStore | undefined;
  runCoordinator(): SessionRunCoordinator | undefined;
  getActiveSession(sessionId: string): Promise<Session | undefined>;
  settingsForSession(sessionId: string): AgentSettings;
  sessionSettingsRoot(sessionId: string): string;
  getWorktreeMode(sessionId: string): 'auto' | 'always' | 'never';
  ensureSessionAgentOverrides(sessionId: string): Promise<void>;
  resolveActiveRouting(
    preferredModel?: string,
    domain?: WorkerDomain,
    avoidLegacy?: boolean,
    prompt?: string,
    preferCheap?: boolean,
    workingDirectory?: string,
  ): { model: string; provider: ProviderName | undefined };
  resolveSessionWorkingDirectory(sessionId: string): Promise<string>;
  hasActiveSessionExecution(sessionId: string): boolean;
  startSessionTurn(
    input: SessionTurnCommandInput,
    allowRecoveryRetry?: boolean,
  ): Promise<SessionTurnSubmission>;
  reserveSessionTurn(
    sessionId: string,
    reason: SessionTurnReason,
  ): Promise<SessionTurnAdmission | null>;
  cancelSessionTurn(admission: SessionTurnAdmission, reason: string): Promise<void>;
  rejectSessionTurn(admission: SessionTurnAdmission, reason: string): Promise<void>;
  /** Read of the admission registry at call time; a live record always owns a
   *  controller, so this also answers "is this admission still unconsumed". */
  admissionController(admission: SessionTurnAdmission): AbortController | undefined;
  dispatchAdmittedWork<T>(
    admission: SessionTurnAdmission,
    work: (context: AdmittedWorkContext) => Promise<T>,
    completeReason: string,
  ): Promise<T>;
  requireRunHandle(sessionId: string): ManagerRunHandle;
  approveAgentAction(
    sessionId: string,
    agentId: string,
    objective: string,
    call: ToolCallInput,
    reason: string,
    signal: AbortSignal,
  ): Promise<boolean>;
  cleanupCriticSpecialists(criticId: string): void;
  runCriticGate(
    sessionId: string,
    workerMessages: InternalMessage[] | undefined,
    preferredModel?: string,
    task?: string,
    reviewDirectory?: string,
    producerIdentity?: { provider: ProviderName; model: string },
  ): Promise<CriticGateResult>;
  recordWorkerUsage(
    sessionId: string,
    usage: { provider?: string; model?: string; tokensIn?: number; tokensOut?: number },
  ): void;
  executeToolCall(
    sessionId: string,
    workerId: string,
    tc: CompletedToolCall,
    ctx: ToolContext,
  ): Promise<ToolCallOutput>;
  archiveToolResult(
    sessionId: string,
    tc: CompletedToolCall,
    toolResult: ToolCallOutput,
  ): Promise<string | undefined>;
  buildContextualToolMessage(input: {
    sessionId: string;
    tc: CompletedToolCall;
    toolResult: ToolCallOutput;
    archiveId: string | undefined;
    turnCount: number;
    settings: AgentSettings;
    provider: Provider;
    model: string;
    reasoningLevel?: string;
    workingDirectory: string;
    signal: AbortSignal;
    state?: ThreadToolContextState;
  }): Promise<InternalMessage>;
  buildViewImageMessage(toolResult: {
    name: string;
    output: string;
    isError: boolean;
    images?: Array<{ mimeType: string; data: string }>;
  }): InternalMessage | null;
  rewriteLiveToolMessages(
    messages: InternalMessage[],
    predicate: (meta: {
      archiveId?: string;
      name?: string;
      original: Record<string, unknown>;
    }) => boolean,
    build: (meta: {
      archiveId?: string;
      name?: string;
      original: Record<string, unknown>;
    }) => string | null,
  ): number;
  summarizeToolOutputForContext(input: {
    accountId?: string;
    provider: Provider;
    model: string;
    reasoningLevel?: string;
    projectRoot: string;
    sessionId: string;
    signal: AbortSignal;
    toolName: string;
    label: string;
    output: string;
  }): Promise<string | null>;
  contextSizeLabel(chars: number): string;
  updateUsageFromEvent(
    sessionId: string,
    workerId: string,
    modelId: string,
    provider: string,
    event: ProviderEvent,
  ): void;
  scheduleAsyncChildDelivery(sessionId: string): Promise<void>;
  hostBatchTurnInput(sessionId: string, batchId: string): SessionTurnCommandInput | undefined;
  /** Recover persisted user-message attachments when a queued steer drains
   *  after a backend restart and its in-memory parked input is gone. */
  loadPersistedSteerAttachments?(
    sessionId: string,
    sourceCommandId: string,
  ): Promise<SessionTurnCommandInput['attachments']>;
  /** Prompt-compiler instruction roots (config.contextPaths), read at call
   *  time so a config swap is honored. */
  contextPaths(): string[] | undefined;

  // ── Lane methods re-dispatched through the manager ────────────────────────
  // These were `this.<method>` calls on KoryManager. Routing them through the
  // host keeps own-property test patches authoritative: the manager keeps a
  // thin delegate for each, and the arrow below resolves whichever property
  // the instance currently carries.
  getAgentThreadsForSession(sessionId: string): Array<{
    agent: AgentIdentity;
    status: AgentStatus;
    kind: 'worker' | 'critic';
    updatedAt: number;
    task?: string;
    lastMessage?: string;
    busy: boolean;
    model: string;
    provider: ProviderName;
    reasoningLevel?: string;
    fallbacks: AgentFallbackStep[];
  }>;
  agentControlSnapshots(sessionId: string): AgentControlsSnapshot[];
  sendMessageToAgent(
    sessionId: string,
    agentId: string,
    content: string,
    options?: AgentSendOptions,
  ): Promise<{
    runId?: string;
    commandId: string;
    status: 'queued' | 'running' | 'steered' | 'uncertain';
    position: number;
  }>;
  updateAgentControls(
    sessionId: string,
    agentId: string,
    options: { model?: string; reasoningLevel?: string; fallbacks?: AgentFallbackStep[] },
  ): Promise<{
    model: string;
    provider: ProviderName | undefined;
    reasoningLevel?: string;
    fallbacks: AgentFallbackStep[];
  }>;
  persistManagerControls(
    sessionId: string,
    controls: Map<string, SessionRuntimeManagerControl>,
  ): Promise<void>;
  pruneAgentContext(sessionId: string, agentId: string, keepRecent?: number): number;
  stopWorkerQueue(sessionId: string, agentId: string): Promise<boolean>;
  interruptWorkerMessage(
    sessionId: string,
    agentId: string,
    commandId: string,
    expectedRunId?: string,
  ): Promise<AgentSteeringCommand[]>;
  publishAgentSteeringQueue(sessionId: string, agentId: string): Promise<void>;
  drainSessionSteeringQueues(sessionId: string): void;
  drainManagerSteeringQueue(sessionId: string): Promise<{ runId: string } | null>;
  drainAgentSteeringQueue(sessionId: string, agentId: string): Promise<{ runId: string } | null>;
  dispatchAgentSteeringCommand(
    sessionId: string,
    agentId: string,
    content: string,
    options?: AgentSendOptions,
    commandId?: string,
  ): Promise<{ runId: string }>;
  appendAgentThreadEntry(
    thread: AgentThreadState,
    role: AgentThreadEntry['role'],
    content: string,
    id?: string,
  ): AgentThreadEntry | undefined;
  releaseDeferredAgentResponse(
    thread: AgentThreadState,
    content: string,
    criticUnavailableFeedback?: string,
  ): void;
  recordAgentThreadRunMembership(thread: AgentThreadState, active: boolean): Promise<void>;
  runAgentThread(
    agentId: string,
    providerOverride?: Provider,
    reviewCompletion?: boolean,
  ): Promise<void>;
  agentFallbackChain(thread: AgentThreadState): FallbackChain;
  agentFallbackStepCount(thread: AgentThreadState): number;
  resolveFallbackRouteAsync(
    step: FallbackStep,
  ): Promise<{ model: string; provider: Provider } | undefined>;
  resolveAgentFallback(
    thread: AgentThreadState,
    start: number,
    failure?: Error,
  ): Promise<{ provider: Provider; cursor: number } | undefined>;
  discardIncompleteAgentTurn(thread: AgentThreadState): void;
  installAgentContextControls(thread: AgentThreadState): void;
  threadArchiveIds(thread: AgentThreadState): string[];
  manageAgentThreadContext(
    thread: AgentThreadState,
    request: Record<string, unknown>,
  ): Promise<string>;
  pruneAgentThreadContext(thread: AgentThreadState, keepRecent?: number): number;
  enforceCompletedAgentThreadLimit(sessionId: string): void;
  fallbackChainFor(sessionId: string, role: FallbackChainRole): FallbackChain;
  resolveFallbackStep(step: FallbackStep): { model: string; provider: Provider } | undefined;
  processAgentThreadTurn(thread: AgentThreadState, provider: Provider): Promise<boolean>;
  processProviderTurn(
    sessionId: string,
    workerId: string,
    modelId: string,
    provider: Provider,
    messages: InternalMessage[],
    ctx: ToolContext,
    reasoningLevel?: string,
  ): Promise<boolean>;
  toProviderMessages(messages: InternalMessage[], targetProvider?: string): ProviderMessage[];
}

export interface AgentThreadServiceDependencies {
  providers: ProviderRegistry;
  tools: ToolRegistry;
  runtimes: SessionRuntimeRegistry;
  /** Async execution provenance for run membership writes that must occur
   *  inside the owning manager run. */
  runContext: AsyncLocalStorage<ManagerRunHandle>;
  runLifecycle: ManagerRunLifecycle;
  /** The manager's live agent-thread registry (shared, never copied). */
  agentThreads: Map<string, AgentThreadState>;
  events: EventEmitterService;
  workers: WorkerLifecycleService;
  /** Agent id stamped on manager-row steering events (KORY_IDENTITY.id). */
  managerAgentId: string;
  /** Live manager identity; read at call time so model/provider refreshes
   *  are visible in snapshots. */
  managerIdentity(): AgentIdentity;
  host: AgentThreadHost;
}

export interface AgentSendOptions extends Pick<
  AdmittedTaskInput,
  | 'attachments'
  | 'accountId'
  | 'speedTier'
  | 'fastMode'
  | 'modelParameters'
  | 'fusion'
  | 'imageInputMode'
  | 'contextWindow'
> {
  model?: string;
  reasoningLevel?: string;
  clientMessageId?: string;
  /** Only authenticated user sends may teach durable memory. */
  userAuthored?: true;
  expectedRunId?: string;
  action?: import('@koryphaios/shared').SendAction;
}

export class AgentThreadService {
  constructor(private readonly deps: AgentThreadServiceDependencies) {}

  private get host(): AgentThreadHost {
    return this.deps.host;
  }

  getAgentThreadsForSession(sessionId: string): Array<{
    agent: AgentIdentity;
    status: AgentStatus;
    kind: 'worker' | 'critic';
    updatedAt: number;
    task?: string;
    lastMessage?: string;
    busy: boolean;
    model: string;
    provider: ProviderName;
    reasoningLevel?: string;
    fallbacks: AgentFallbackStep[];
  }> {
    return Array.from(this.deps.agentThreads.values())
      .filter((thread) => thread.sessionId === sessionId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((thread) => {
        const lastAssistant = [...thread.threadEntries]
          .reverse()
          .find((entry) => entry.role === 'assistant')?.content;
        return {
          agent: thread.identity,
          status: thread.status,
          kind: thread.kind,
          updatedAt: thread.updatedAt,
          task: thread.threadEntries.find((entry) => entry.role === 'manager')?.content,
          lastMessage: lastAssistant ?? thread.threadEntries.at(-1)?.content,
          busy: thread.busy,
          model: thread.modelId,
          provider: thread.providerName,
          ...(thread.reasoningLevel ? { reasoningLevel: thread.reasoningLevel } : {}),
          fallbacks: [...thread.fallbacks],
        };
      });
  }

  /** Full manager-visible control snapshot: every agent, view-only unless owned. */
  agentControlSnapshots(sessionId: string): AgentControlsSnapshot[] {
    const settings = this.host.settingsForSession(sessionId);
    const worktreeMode = this.host.getWorktreeMode(sessionId);
    // The chat's live route wins over the global default, so the settings row
    // never contradicts the model the chat is actually running on.
    const managerRouting =
      this.deps.runtimes.peek(sessionId)?.managerRouting ??
      this.host.resolveActiveRouting(undefined, 'general', true);
    const managerIdentity = this.deps.managerIdentity();
    const managerControl = this.deps.runtimes
      .peek(sessionId)
      ?.managerControls.get(managerIdentity.id);
    const manager: AgentControlsSnapshot = {
      agentId: managerIdentity.id,
      name: managerIdentity.name ?? 'Kory Manager',
      role: 'manager',
      status: 'active',
      busy: this.host.hasActiveSessionExecution(sessionId),
      controllable: true,
      model: managerControl?.model ?? managerRouting.model,
      provider: managerControl?.provider ?? managerRouting.provider ?? 'unknown',
      ...(managerControl?.reasoningLevel ? { reasoningLevel: managerControl.reasoningLevel } : {}),
      fallbacks: [...(managerControl?.fallbacks ?? [])],
      permissionMode: settings.permissionMode,
      worktreeMode,
      updatedAt: Date.now(),
    };
    const workers: AgentControlsSnapshot[] = this.host
      .getAgentThreadsForSession(sessionId)
      .map((thread) => ({
        agentId: thread.agent.id,
        name: thread.agent.name ?? thread.agent.id,
        role: thread.kind === 'critic' ? 'critic' : 'worker',
        status: thread.status,
        busy: thread.busy,
        controllable: true,
        model: thread.model,
        provider: thread.provider,
        ...(thread.reasoningLevel ? { reasoningLevel: thread.reasoningLevel } : {}),
        fallbacks: thread.fallbacks,
        permissionMode:
          settings.subAgentApproval === 'auto'
            ? 'yolo'
            : settings.subAgentApproval === 'user'
              ? 'sub-agent-user'
              : settings.permissionMode,
        worktreeMode,
        updatedAt: thread.updatedAt,
      }));
    return [manager, ...workers];
  }

  async manageAgentsForSession(sessionId: string, input: Record<string, unknown>): Promise<string> {
    await this.host.ensureSessionAgentOverrides(sessionId);
    const action = typeof input.action === 'string' ? input.action : '';
    const agentId = typeof input.agentId === 'string' ? input.agentId : undefined;
    if (action === 'list') return JSON.stringify(this.host.agentControlSnapshots(sessionId));
    if (!agentId) throw new Error('agentId is required for this worker action');
    if (agentId === this.deps.managerAgentId && action !== 'set_controls') {
      throw new Error('Only set_controls is available for the manager row.');
    }
    if (action === 'cancel') {
      const cancelled = await this.host.stopWorkerQueue(sessionId, agentId);
      return cancelled
        ? `Cancellation requested for ${agentId}.`
        : `Worker ${agentId} is not running.`;
    }
    if (action === 'prune_context') {
      const keepRecent = typeof input.keepRecent === 'number' ? input.keepRecent : 12;
      return `Pruned ${this.host.pruneAgentContext(sessionId, agentId, keepRecent)} older worker messages.`;
    }
    if (action === 'set_controls') {
      const fallbacks = Array.isArray(input.fallbacks)
        ? normalizeFallbackStepsInput(input.fallbacks)
        : undefined;
      const updated = await this.host.updateAgentControls(sessionId, agentId, {
        model: typeof input.model === 'string' ? input.model : undefined,
        reasoningLevel: typeof input.reasoningLevel === 'string' ? input.reasoningLevel : undefined,
        fallbacks,
      });
      const fallbackText = updated.fallbacks.length
        ? ` Fallbacks: ${updated.fallbacks.map((step) => `${step.model}${step.reasoningLevel ? `/${step.reasoningLevel}` : ''}`).join(' -> ')}.`
        : ' No fallback chain is configured.';
      const subject = agentId === this.deps.managerAgentId ? 'Manager' : 'Worker';
      return `${subject} ${agentId} will use ${updated.provider ?? 'auto'}:${updated.model}${updated.reasoningLevel ? ` with ${updated.reasoningLevel} reasoning` : ''} on its next turn.${fallbackText}`;
    }
    if (action === 'message') {
      if (typeof input.message !== 'string' || !input.message.trim()) {
        throw new Error('message is required for the message action');
      }
      const accepted = await this.host.sendMessageToAgent(sessionId, agentId, input.message);
      return accepted.status === 'queued'
        ? `Message queued for ${agentId} at position ${accepted.position}; it runs when the session frees.`
        : `Message sent to ${agentId}; run ${accepted.runId} started.`;
    }
    throw new Error(
      'Unknown worker action. Use list, message, cancel, set_controls, or prune_context.',
    );
  }

  getAgentThreadEntries(sessionId: string, agentId: string): AgentThreadEntry[] {
    const thread = this.deps.agentThreads.get(agentId);
    if (!thread || thread.sessionId !== sessionId) return [];
    return [...thread.threadEntries];
  }

  private captureWorkerMemory(sessionId: string, commandId: string, content: string) {
    return captureDeliveredMemory(
      sessionId,
      commandId,
      content,
      (id) => this.host.resolveSessionWorkingDirectory(id),
      (notices) => this.host.emitWSMessage(sessionId, 'memory.notice', { notices }),
    );
  }

  async sendMessageToAgent(
    sessionId: string,
    agentId: string,
    content: string,
    options: AgentSendOptions = {},
  ): Promise<{
    runId?: string;
    commandId: string;
    status: 'queued' | 'running' | 'steered' | 'uncertain';
    position: number;
    delivery?: AgentSteeringCommand['delivery'];
    replayed?: boolean;
  }> {
    const store = this.host.sessionStore();
    const session = store ? await this.host.getActiveSession(sessionId) : undefined;
    if (store && !session) {
      throw new ConflictError('Recover this archived chat before messaging this agent.');
    }
    const thread = this.deps.agentThreads.get(agentId);
    if (!thread || thread.sessionId !== sessionId) {
      throw new Error('Agent thread not found');
    }
    const trimmed = content.trim() || (options.attachments?.length ? 'See attached files.' : '');
    if (!trimmed) {
      throw new Error('Message cannot be empty');
    }
    // An idle agent follow-up must own a fresh SessionRun, so it can only run
    // once the session is free — but a busy session is a queue, never a
    // rejection. drainAgentSteeringQueue admits the command as soon as the
    // current work releases its claim (stale or orphaned runs are recovered at
    // admission), and endSessionRun re-fires the drain whenever a run ends.

    const linkedGrantId = captureLinkedTurnGrant(sessionId);
    const { userAuthored, ...requestOptions } = options;
    const hash = canonicalSessionTurnInputHash({
      sessionId,
      agentId,
      content: trimmed,
      ...requestOptions,
    });
    const id = options.clientMessageId
      ? 'worker_' + canonicalSessionTurnInputHash([sessionId, agentId, options.clientMessageId])
      : nanoid(16);
    const runtime = this.deps.runtimes.get(sessionId);
    const target = runtime.steeringTargets.get(agentId);
    const paused = agentSteeringStore.state(sessionId, agentId).paused;
    const action =
      options.action === 'send' && thread.busy && !paused
        ? (session?.busySendAction ?? 'steer')
        : options.action;
    const steer = action === 'steer' && thread.busy;
    const interrupt = action === 'interrupt' && thread.busy;
    let command: AgentSteeringCommand;
    try {
      command = await agentSteeringStore.enqueue({
        id,
        inputHash: hash,
        sessionId,
        agentId,
        content: trimmed,
        payload: JSON.stringify({ ...options, linkedGrantId }),
        model: options.model,
        reasoningLevel: options.reasoningLevel,
        bypassPause: action !== 'queue' && paused,
        priority: action === 'steer' || action === 'interrupt',
        initialStatus: steer || interrupt ? 'dispatching' : 'queued',
      });
    } catch (error) {
      const row = await agentSteeringStore.getById(id);
      if (!row) throw error;
      agentSteeringStore.verify(id, sessionId, agentId, hash);
      if (row.status === 'failed' || row.status === 'cancelled')
        throw new ConflictError('The worker message has already ended.');
      return {
        commandId: id,
        replayed: true,
        status:
          row.delivery === 'delivered'
            ? 'steered'
            : row.status === 'uncertain'
              ? 'uncertain'
              : row.status === 'queued'
                ? 'queued'
                : 'running',
        position: row.position,
        delivery: row.delivery,
      };
    }
    if (steer) {
      const compatible = canSteer(
        target,
        { ...options, preferredModel: options.model },
        linkedGrantId,
      );
      const delivery = await deliverSteer(
        runtime,
        agentId,
        command,
        compatible ? target : undefined,
        options.expectedRunId,
        () => this.host.publishAgentSteeringQueue(sessionId, agentId),
        userAuthored ? () => this.captureWorkerMemory(sessionId, id, trimmed) : undefined,
      );
      await this.host.publishAgentSteeringQueue(sessionId, agentId);
      if (!thread.busy) await this.host.drainAgentSteeringQueue(sessionId, agentId);
      return {
        commandId: id,
        position: command.position,
        delivery,
        status:
          delivery === 'delivered' ? 'steered' : delivery === 'uncertain' ? 'uncertain' : 'queued',
      };
    }
    if (interrupt) {
      await this.host.interruptWorkerMessage(sessionId, agentId, id, options.expectedRunId);
    } else {
      await this.host.publishAgentSteeringQueue(sessionId, agentId);
      if (!thread.busy) await this.host.drainAgentSteeringQueue(sessionId, agentId);
    }
    // An older command can win the drain. Its run id never belongs on this receipt.
    const current = await agentSteeringStore.getById(id);
    const started = current?.status === 'running' || current?.status === 'completed';
    return {
      commandId: id,
      status: started ? 'running' : current?.status === 'uncertain' ? 'uncertain' : 'queued',
      position: current?.position ?? command.position,
      delivery: current?.delivery,
      runId: current?.status === 'running' ? thread.steeringRunId : undefined,
    };
  }

  async getAgentSteering(sessionId: string, agentId: string): Promise<AgentSteeringCommand[]> {
    return agentSteeringStore.list(sessionId, agentId);
  }

  async editAgentSteering(
    sessionId: string,
    agentId: string,
    commandId: string,
    content: string,
    expectedRevision?: number,
  ): Promise<AgentSteeringCommand[]> {
    const existing = (await agentSteeringStore.list(sessionId, agentId)).find(
      (item) => item.id === commandId,
    );
    if (!existing) throw new ConflictError('Steering command belongs to another agent');
    const command = await agentSteeringStore.edit(commandId, content.trim(), expectedRevision);
    if (agentId === this.deps.managerAgentId) {
      const parked = this.deps.runtimes.peek(sessionId)?.pendingSteerInputs.get(commandId);
      if (parked) parked.userMessage = command.content;
    }
    await this.host.publishAgentSteeringQueue(sessionId, agentId);
    return agentSteeringStore.list(sessionId, agentId);
  }

  async deleteAgentSteering(
    sessionId: string,
    agentId: string,
    commandId: string,
    expectedRevision?: number,
  ): Promise<AgentSteeringCommand[]> {
    const commands = await agentSteeringStore.list(sessionId, agentId);
    const command = commands.find((item) => item.id === commandId);
    if (!command) throw new ConflictError('Steering command not found');
    if (command.status !== 'queued') throw new ConflictError('Only queued steering can be deleted');
    await agentSteeringStore.remove(commandId, expectedRevision);
    // Dispose of the parked input with its queue row.
    this.deps.runtimes.peek(sessionId)?.pendingSteerInputs.delete(commandId);
    await this.host.publishAgentSteeringQueue(sessionId, agentId);
    return agentSteeringStore.list(sessionId, agentId);
  }

  async reorderAgentSteering(
    sessionId: string,
    agentId: string,
    commandId: string,
    beforeId: string | null,
    expectedRevision?: number,
  ): Promise<AgentSteeringCommand[]> {
    const commands = await agentSteeringStore.list(sessionId, agentId);
    const command = commands.find((item) => item.id === commandId);
    if (!command) throw new ConflictError('Steering command not found');
    if (beforeId && !commands.some((item) => item.id === beforeId))
      throw new ConflictError('Reorder target not found');
    const result = await agentSteeringStore.reorder(commandId, beforeId, expectedRevision);
    await this.host.publishAgentSteeringQueue(sessionId, agentId);
    return result;
  }

  async publishAgentSteeringQueue(sessionId: string, agentId: string): Promise<void> {
    const thread = this.deps.agentThreads.get(agentId);
    const activeRunId =
      agentId === this.deps.managerAgentId
        ? this.deps.runLifecycle.handleForSession(sessionId)?.runId
        : thread?.busy && thread.sessionId === sessionId
          ? (thread.steeringRunId ?? thread.ownerRunHandle?.runId)
          : undefined;
    this.host.emitWSMessage(sessionId, 'agent.steering_queue', {
      agentId,
      activeRunId,
      ...agentSteeringStore.snapshot(sessionId, agentId),
    });
  }

  /** Speculatively drain every idle agent's steering queue for this session.
   *  Called when a run releases; a still-busy session simply re-queues. */
  drainSessionSteeringQueues(sessionId: string): void {
    if (this.deps.runLifecycle.isDetached) return;
    if (!this.deps.runtimes.peek(sessionId)?.asyncDeliveryHeld) {
      laneRun('steering.async-delivery', () =>
        runAtDelegationDepth(0, () => this.host.scheduleAsyncChildDelivery(sessionId)),
      );
    }
    for (const [agentId, thread] of this.deps.agentThreads) {
      if (thread.sessionId !== sessionId || thread.busy) continue;
      laneRun('steering.worker-drain', () => this.host.drainAgentSteeringQueue(sessionId, agentId));
    }
    laneRun('steering.manager-drain', () => this.host.drainManagerSteeringQueue(sessionId));
  }

  /** Resume steering drains that survived in the durable queue across a
   *  restart. Called once at boot for every session holding live queue rows. */
  resumeSessionSteering(sessionId: string): void {
    this.host.drainSessionSteeringQueues(sessionId);
  }

  /** Drain user sends parked behind a live run (agentId = the manager
   *  identity). Each command is admitted through the normal session-turn path
   *  as soon as the blocking run releases — the same write path a direct send
   *  takes, just deferred to a safe boundary instead of cancelling. */
  async drainManagerSteeringQueue(
    sessionId: string,
    preferredCommandId?: string,
  ): Promise<{ runId: string } | null> {
    const agentId = this.deps.managerAgentId;
    if (
      this.deps.runLifecycle.isDetached ||
      this.host.runCoordinator()?.get(sessionId)?.status === 'waiting'
    )
      return null;
    const { steeringDrains, steeringDrainRetries } = this.deps.runtimes.get(sessionId);
    const existing = steeringDrains.get(agentId);
    if (existing) {
      steeringDrainRetries.add(agentId);
      if (!preferredCommandId) return existing;
      // Wait for an in-flight drain to finish so an explicit Steer now never
      // drops its preferred command behind a stale drain.
      await existing.catch(() => undefined);
      return this.drainManagerSteeringQueue(sessionId, preferredCommandId);
    }
    const drain = (async (): Promise<{ runId: string } | null> => {
      const command = preferredCommandId
        ? this.deps.runtimes.get(sessionId).steeringInterrupts.has(preferredCommandId)
          ? agentSteeringStore.handoff(sessionId, agentId, preferredCommandId)
          : await agentSteeringStore.claimById(preferredCommandId)
        : await agentSteeringStore.claimNext(sessionId, agentId);
      if (!command) return null;
      try {
        await this.host.publishAgentSteeringQueue(sessionId, agentId);
      } catch (error) {
        agentSteeringStore.releaseClaim(sessionId, agentId, command.id);
        throw error;
      }
      const runtime = this.deps.runtimes.peek(sessionId);
      const hadLiveManagerRun = runtime?.runClaimed === true || runtime?.abort !== undefined;
      const hostBatchId = hostSteerBatchId(sessionId, command.id);
      try {
        // Legacy rows may already have a user projection. New rows hold full inputs.
        const hostInput =
          hostBatchId === undefined
            ? undefined
            : this.host.hostBatchTurnInput(sessionId, hostBatchId);
        if (hostBatchId !== undefined && !hostInput) {
          // Every result in this batch was claimed by wait_for_agents first.
          runtime?.pendingSteerInputs.delete(command.id);
          await agentSteeringStore.updateStatus(
            command.id,
            'cancelled',
            'results_already_delivered',
          );
          steeringDrainRetries.add(agentId);
          await this.host.publishAgentSteeringQueue(sessionId, agentId);
          return null;
        }
        if (command.id.startsWith(`usrsteer_${sessionId}_agent-chat-`)) {
          await agentSteeringStore.updateStatus(
            command.id,
            'cancelled',
            'legacy_agent_message_requires_explicit_retry',
          );
          steeringDrainRetries.add(agentId);
          await this.host.publishAgentSteeringQueue(sessionId, agentId);
          return null;
        }
        const parked = runtime?.pendingSteerInputs.get(command.id);
        const payload = agentSteeringStore.payload(command.id);
        let input: SessionTurnCommandInput;
        let linkedGrantId: string | undefined;
        if (payload) {
          const { linkedGrantId: grant, ...options } = JSON.parse(payload);
          linkedGrantId = grant;
          const isAgent = command.id.startsWith(`agentsteer_${sessionId}_`);
          const prefix = isAgent ? `agentsteer_${sessionId}_` : `usrsteer_${sessionId}_`;
          input = {
            ...options,
            source: isAgent ? 'agent' : 'user',
            sessionId,
            userMessage: command.content,
            sourceCommandId: command.id.slice(prefix.length),
            ...(isAgent ? { userAuthored: undefined, steerNow: undefined } : {}),
          };
        } else if (command.id.startsWith(`agentsteer_${sessionId}_`)) {
          throw new Error('Peer queue delivery metadata is missing; explicit retry required.');
        } else if (hostInput && hostBatchId !== undefined) {
          linkedGrantId = runtime?.asyncChildren.queuedBatch(hostBatchId)[0]?.linkedGrantId;
          input = hostInput;
        } else if (parked) {
          input = parked;
        } else {
          const usrPrefix = `usrsteer_${sessionId}_`;
          const sourceCommandId = command.id.startsWith(usrPrefix)
            ? command.id.slice(usrPrefix.length)
            : crypto.randomUUID();
          const persistedAttachments = command.id.startsWith(usrPrefix)
            ? await this.host
                .loadPersistedSteerAttachments?.(sessionId, sourceCommandId)
                .catch(() => undefined)
            : undefined;
          input = {
            sessionId,
            source: 'user',
            sourceCommandId,
            userMessage: command.content,
            preferredModel: command.model,
            reasoningLevel: command.reasoningLevel,
            ...(persistedAttachments?.length ? { attachments: persistedAttachments } : {}),
            inputAlreadyPersisted: true,
          };
        }
        if (input.source === 'user' || input.source === 'agent') {
          input.fromQueue = command.id;
        }
        if (this.deps.runLifecycle.isDetached || !agentSteeringStore.canDispatch(command.id)) {
          agentSteeringStore.releaseClaim(sessionId, agentId, command.id);
          await this.host.publishAgentSteeringQueue(sessionId, agentId);
          return null;
        }
        const submission = await withLinkedTurnGrant(sessionId, linkedGrantId, () =>
          this.host.startSessionTurn(input),
        );
        if (submission.accepted === true) {
          runtime?.pendingSteerInputs.delete(command.id);
          if (hostBatchId !== undefined) {
            this.deps.runtimes.get(sessionId).asyncChildren.markBatchDelivered(hostBatchId);
          }
          await agentSteeringStore.updateStatus(command.id, 'running');
          laneRun('steering.manager-completion', async () => {
            try {
              const result = await submission.completion;
              const successful = result.status === 'completed' || result.status === 'waiting';
              await agentSteeringStore.updateStatus(
                command.id,
                successful ? 'completed' : result.status === 'cancelled' ? 'cancelled' : 'failed',
                successful ? undefined : (result.reason ?? 'Queued turn did not complete'),
              );
            } catch (error) {
              await agentSteeringStore.updateStatus(
                command.id,
                'failed',
                error instanceof Error ? error.message : String(error),
              );
            }
            await this.host.publishAgentSteeringQueue(sessionId, agentId);
          });
          await this.host.publishAgentSteeringQueue(sessionId, agentId);
          return { runId: submission.runId };
        }
        if (submission.accepted === 'queued') {
          // Another run won the race, so the send re-parked itself on this
          // same row — it stays live in the queue (and its parked input) for
          // the next release rather than being terminalized un-dispatched.
          agentSteeringStore.releaseClaim(sessionId, agentId, command.id);
          await this.host.publishAgentSteeringQueue(sessionId, agentId);
          // If the blocking run released while this drain was admitting, its
          // end-of-run drain already fired and coalesced into this drain, so
          // no future release will re-trigger the row and it would sit in
          // the cue forever. Re-drain on the next macrotask; if that lands
          // while this drain is still settling, the coalescing flag in the
          // finally below re-runs the drain instead.
          const nowRuntime = this.deps.runtimes.peek(sessionId);
          const hasLiveManagerRun =
            nowRuntime?.runClaimed === true || nowRuntime?.abort !== undefined;
          if (hadLiveManagerRun && !hasLiveManagerRun) {
            // Lane contract: background re-drain runs under a named lane so a
            // fault degrades the steering drain instead of floating raw.
            const retryTimer = setTimeout(() => {
              laneRun('agent-steering-redrain', async () => {
                try {
                  this.host.drainSessionSteeringQueues(sessionId);
                } catch (error) {
                  koryLog.debug({ sessionId, agentId, error }, 'Steering re-drain stopped');
                }
              });
            }, 0);
            retryTimer.unref?.();
          }
          return null;
        }
        // Not admitted and not parked — replay of an already-terminal
        // command or a real rejection. The next run release re-drains only
        // 'queued' rows, so mark the record rather than leave it claimed.
        await agentSteeringStore.updateStatus(
          command.id,
          submission.result.status === 'completed' || submission.result.status === 'waiting'
            ? 'completed'
            : submission.result.status === 'cancelled'
              ? 'cancelled'
              : 'failed',
          submission.result.reason ?? undefined,
        );
        steeringDrainRetries.add(agentId);
        runtime?.pendingSteerInputs.delete(command.id);
        if (hostBatchId !== undefined) {
          this.deps.runtimes.get(sessionId).asyncChildren.releaseBatch(hostBatchId);
        }
        await this.host.publishAgentSteeringQueue(sessionId, agentId);
        return null;
      } catch (error) {
        if (error instanceof DeviceTurnGrantUnavailableError) {
          if (hostBatchId !== undefined) {
            runtime?.pendingSteerInputs.delete(command.id);
            runtime?.asyncChildren.holdForJoin(hostBatchId);
            await agentSteeringStore.updateStatus(
              command.id,
              'cancelled',
              'linked_device_unavailable',
            );
            this.host.emitWSMessage(sessionId, 'system.info', {
              message:
                'The linked device disconnected. Worker results are saved in this chat for the manager to read with wait_for_agents.',
            });
          } else agentSteeringStore.hold(command.id, error.message);
          steeringDrainRetries.add(agentId);
          await this.host.publishAgentSteeringQueue(sessionId, agentId);
          return null;
        }
        runtime?.pendingSteerInputs.delete(command.id);
        if (hostBatchId !== undefined) {
          this.deps.runtimes.get(sessionId).asyncChildren.releaseBatch(hostBatchId);
        }
        steeringDrainRetries.add(agentId);
        await agentSteeringStore.updateStatus(
          command.id,
          'failed',
          error instanceof Error ? error.message : String(error),
        );
        await this.host.publishAgentSteeringQueue(sessionId, agentId);
        throw error;
      }
    })().finally(() => {
      if (steeringDrains.get(agentId) === drain) steeringDrains.delete(agentId);
      if (steeringDrainRetries.delete(agentId)) {
        laneRun('steering.manager-retry', () => this.drainManagerSteeringQueue(sessionId));
      }
    });
    steeringDrains.set(agentId, drain);
    return drain;
  }

  async drainAgentSteeringQueue(
    sessionId: string,
    agentId: string,
    preferredCommandId?: string,
  ): Promise<{ runId: string } | null> {
    // Steering drains are per (session, agent); the runtime owns the map.
    const { steeringDrains, steeringDrainRetries } = this.deps.runtimes.get(sessionId);
    const existing = steeringDrains.get(agentId);
    if (existing) {
      steeringDrainRetries.add(agentId);
      if (!preferredCommandId) return existing;
      await existing.catch(() => undefined);
      return this.drainAgentSteeringQueue(sessionId, agentId, preferredCommandId);
    }
    const drain = (async () => {
      const thread = this.deps.agentThreads.get(agentId);
      if (
        this.deps.runLifecycle.isDetached ||
        !thread ||
        thread.sessionId !== sessionId ||
        thread.busy
      )
        return null;
      if (this.host.runCoordinator()?.get(sessionId)?.status === 'waiting') return null;
      const command = preferredCommandId
        ? this.deps.runtimes.get(sessionId).steeringInterrupts.has(preferredCommandId)
          ? agentSteeringStore.handoff(sessionId, agentId, preferredCommandId)
          : await agentSteeringStore.claimById(preferredCommandId)
        : await agentSteeringStore.claimNext(sessionId, agentId);
      if (!command) return null;
      try {
        await this.host.publishAgentSteeringQueue(sessionId, agentId);
      } catch (error) {
        agentSteeringStore.releaseClaim(sessionId, agentId, command.id);
        throw error;
      }
      try {
        if (this.deps.runLifecycle.isDetached || !agentSteeringStore.canDispatch(command.id)) {
          agentSteeringStore.releaseClaim(sessionId, agentId, command.id);
          await this.host.publishAgentSteeringQueue(sessionId, agentId);
          return null;
        }
        const payload = agentSteeringStore.payload(command.id);
        const { linkedGrantId, ...turnOptions } = payload ? JSON.parse(payload) : {};
        return await withLinkedTurnGrant(sessionId, linkedGrantId, () =>
          this.host.dispatchAgentSteeringCommand(
            sessionId,
            agentId,
            command.content,
            {
              ...turnOptions,
              model: command.model,
              reasoningLevel: command.reasoningLevel,
            },
            command.id,
          ),
        );
      } catch (error) {
        if (error instanceof DeviceTurnGrantUnavailableError) {
          agentSteeringStore.hold(command.id, error.message);
          steeringDrainRetries.add(agentId);
          await this.host.publishAgentSteeringQueue(sessionId, agentId);
          return null;
        }
        if (error instanceof ConflictError) {
          agentSteeringStore.releaseClaim(sessionId, agentId, command.id);
          await this.host.publishAgentSteeringQueue(sessionId, agentId);
          return null;
        }
        steeringDrainRetries.add(agentId);
        await agentSteeringStore.updateStatus(
          command.id,
          'failed',
          error instanceof Error ? error.message : String(error),
        );
        await this.host.publishAgentSteeringQueue(sessionId, agentId);
        throw error;
      }
    })().finally(() => {
      if (steeringDrains.get(agentId) === drain) steeringDrains.delete(agentId);
      if (steeringDrainRetries.delete(agentId)) {
        laneRun('steering.worker-retry', () => this.drainAgentSteeringQueue(sessionId, agentId));
      }
    });
    steeringDrains.set(agentId, drain);
    return drain;
  }

  async dispatchAgentSteeringCommand(
    sessionId: string,
    agentId: string,
    content: string,
    options?: AgentSendOptions,
    commandId?: string,
  ): Promise<{ runId: string }> {
    const thread = this.deps.agentThreads.get(agentId);
    if (!thread || thread.sessionId !== sessionId) throw new Error('Agent thread not found');
    const trimmed = content.trim();
    if (!trimmed) throw new Error('Message cannot be empty');

    // A follow-up is a new provider/tool turn, not a UI mutation and not an
    // extension that may silently borrow whichever manager run happens to be
    // active. It therefore acquires its own durable, cancellable SessionRun.
    if (commandId && this.host.runCoordinator()?.get(sessionId)?.status === 'waiting')
      throw new ConflictError('The chat is waiting for an answer or background work.');
    const admission = await this.host.reserveSessionTurn(sessionId, 'agent_followup_turn');
    if (!admission) {
      throw new ConflictError(
        'Wait for chat lifecycle work to finish before messaging this agent.',
      );
    }
    let dispatched = false;
    let reviewWorkspace: string | undefined;
    const releasePreparation = () => {
      // A failure before entering runAgentThread has no provider finally block.
      // Never clear a later owner's busy flag while settling this admission.
      if (thread.steeringRunId === admission.runId) {
        thread.busy = false;
        thread.followup = undefined;
        thread.steeringRunId = undefined;
      }
      if (reviewWorkspace) {
        discardTree(reviewWorkspace);
        reviewWorkspace = undefined;
        this.host.cleanupCriticSpecialists(agentId);
      }
    };
    const checkPreparation = () => {
      if (
        admission.signal.aborted ||
        this.deps.runLifecycle.isDetached ||
        (commandId && !agentSteeringStore.canDispatch(commandId))
      ) {
        throw new ConflictError('The queue was paused before worker admission.');
      }
      if (this.deps.agentThreads.get(agentId) !== thread || thread.sessionId !== sessionId) {
        throw new Error('Agent thread is no longer available');
      }
    };
    try {
      checkPreparation();
      if (thread.busy) {
        throw new Error('Agent is already working');
      }
      if (thread.reviewParentId)
        throw new Error(
          'This specialist belongs to a completed review. Ask the Critic to start a new verification task.',
        );
      const ownerController = this.host.admissionController(admission);
      if (!ownerController) throw new Error('Agent follow-up lost its session admission');
      // Let Stop abort even a large review copy. Wait for preparation before
      // committing the model, user message and workspace to the thread.
      thread.abort = ownerController;
      thread.busy = true;
      thread.steeringRunId = admission.runId;
      let context = deriveToolContext(thread.ctx, { signal: ownerController.signal });
      if (thread.toolRole === 'worker') {
        context.deferResponse = this.host.settingsForSession(sessionId).criticGateEnabled;
      }
      if (thread.toolRole === 'critic' && context.reviewWorkspaceRoot) {
        const settingsRoot = await this.host.resolveSessionWorkingDirectory(sessionId);
        checkPreparation();
        try {
          reviewWorkspace = await createCriticWorkspace(settingsRoot, {
            signal: ownerController.signal,
          });
        } catch (error) {
          checkPreparation();
          throw error;
        }
        checkPreparation();
        context = deriveToolContext(context, {
          workingDirectory: reviewWorkspace,
          allowedPaths: [reviewWorkspace],
          requiredWorkspaceRoot: reviewWorkspace,
          reviewWorkspaceRoot: reviewWorkspace,
          settingsRoot,
          requestToolApproval: (call, reason) =>
            this.host.approveAgentAction(
              sessionId,
              agentId,
              trimmed,
              call,
              reason,
              ownerController.signal,
            ),
        });
      }
      thread.ctx = context;
      // Same controls as the manager: the user can retarget a sub-agent's model
      // and reasoning tier per message (picker value is "provider:modelId").
      if (options?.model && options.model !== 'auto') {
        const { provider: prov, model: bareModel } = splitProviderKey(options.model);
        if (options.model.includes(':') && prov && bareModel) {
          thread.providerName = prov as ProviderName;
          thread.modelId = bareModel;
        } else {
          thread.modelId = options.model;
        }
        thread.identity.model = thread.modelId;
        thread.identity.provider = thread.providerName;
      }
      if (options?.reasoningLevel) thread.reasoningLevel = options.reasoningLevel;

      thread.updatedAt = Date.now();
      thread.followup = options;
      const blocks = attachmentInputBlocks(options?.attachments);
      thread.messages.push({
        role: 'user',
        content: blocks.length ? [{ type: 'text', text: trimmed }, ...blocks] : trimmed,
      });
      this.host.appendAgentThreadEntry(thread, 'user', trimmed);

      if (commandId) await agentSteeringStore.updateStatus(commandId, 'running');
      if (commandId && options?.userAuthored)
        await this.captureWorkerMemory(sessionId, commandId, trimmed);
      const work = this.host.dispatchAdmittedWork(
        admission,
        async ({ signal, phase }) => {
          try {
            await phase('thinking', 'agent_followup_started');
            signal.throwIfAborted();
            thread.ownerRunHandle = this.host.requireRunHandle(sessionId);
            await this.host.runAgentThread(agentId);
          } finally {
            releasePreparation();
          }
        },
        'agent_followup_completed',
      );
      dispatched = true;
      thread.activeRun = work;
      laneRun('steering.worker-completion', async () => {
        let workFailed = false;
        try {
          await work;
        } catch (err) {
          workFailed = true;
          const detail = {
            agentId,
            sessionId,
            err: err instanceof Error ? err.message : String(err),
          };
          if (admission.signal.aborted) koryLog.debug(detail, 'Direct agent message cancelled');
          else koryLog.error(detail, 'Direct agent message failed');
        } finally {
          if (thread.activeRun === work) thread.activeRun = undefined;
          releasePreparation();
          if (commandId) {
            await agentSteeringStore.updateStatus(
              commandId,
              admission.signal.aborted ? 'cancelled' : workFailed ? 'failed' : 'completed',
            );
            await this.host.publishAgentSteeringQueue(sessionId, agentId);
          }
          await this.host.drainAgentSteeringQueue(sessionId, agentId);
        }
      });
      return { runId: admission.runId };
    } catch (error) {
      releasePreparation();
      if (!dispatched && this.host.admissionController(admission) !== undefined) {
        await (
          admission.signal.aborted
            ? this.host.cancelSessionTurn(admission, 'agent_followup_cancelled_before_dispatch')
            : this.host.rejectSessionTurn(admission, 'agent_followup_dispatch_failed')
        ).catch((settleError) => {
          koryLog.error(
            { sessionId, agentId, settleError },
            'Failed to settle an undispatched agent follow-up',
          );
        });
      }
      throw error;
    }
  }

  appendAgentThreadEntry(
    thread: AgentThreadState,
    role: AgentThreadEntry['role'],
    content: string,
    id?: string,
  ): AgentThreadEntry | undefined {
    const trimmed = content.trim();
    if (!trimmed) return undefined;
    const entry: AgentThreadEntry = {
      id: id ?? nanoid(12),
      role,
      content: trimmed,
      createdAt: Date.now(),
    };
    thread.threadEntries.push(entry);
    thread.updatedAt = entry.createdAt;
    this.host.emitWSMessage(thread.sessionId, 'agent.thread_message', {
      agentId: thread.identity.id,
      entry,
    });
    return entry;
  }

  releaseDeferredAgentResponse(
    thread: AgentThreadState,
    content: string,
    criticUnavailableFeedback?: string,
  ): void {
    const trimmed = content.trim();
    if (!trimmed) return;
    const warning = criticUnavailableFeedback
      ? `UNVERIFIED: Critic could not run:\n${criticUnavailableFeedback}`
      : '';
    const alreadyRecorded = thread.threadEntries.some(
      (entry) => entry.role === 'assistant' && entry.content === trimmed,
    );
    if (!alreadyRecorded) {
      const delivered = warning ? `${trimmed}\n\n${warning}` : trimmed;
      const entry = this.host.appendAgentThreadEntry(thread, 'assistant', delivered);
      this.host.emitWSMessage(thread.sessionId, 'stream.delta', {
        agentId: thread.identity.id,
        content: delivered,
        model: thread.modelId,
        ...(entry ? { threadEntryId: entry.id } : {}),
      });
      return;
    }
    if (
      warning &&
      !thread.threadEntries.some((entry) => entry.role === 'manager' && entry.content === warning)
    ) {
      this.host.appendAgentThreadEntry(thread, 'manager', warning);
    }
  }

  /**
   * Worker/critic/direct-agent UI state has an identity separate from the
   * manager. Persist it on the authoritative run before advertising activity
   * so restart recovery can close the exact card instead of leaving a replayed
   * "thinking" worker alive forever. Calls outside an admitted manager run
   * deliberately do nothing: they have no durable generation to mutate.
   */
  async recordAgentThreadRunMembership(thread: AgentThreadState, active: boolean): Promise<void> {
    const runs = this.host.runCoordinator();
    if (!runs) return;
    const handle = this.deps.runContext.getStore();
    if (!handle || handle.sessionId !== thread.sessionId) return;
    const snapshot = runs.get(thread.sessionId);
    if (
      !snapshot ||
      snapshot.runId !== handle.runId ||
      snapshot.status !== 'active' ||
      !(
        snapshot.phase === 'analyzing' ||
        snapshot.phase === 'thinking' ||
        snapshot.phase === 'streaming' ||
        snapshot.phase === 'tool_calling' ||
        snapshot.phase === 'compacting'
      )
    ) {
      return;
    }
    const known = new Set(snapshot.activeAgentIds);
    if (active) known.add(thread.identity.id);
    else known.delete(thread.identity.id);
    const activeAgentIds = [...known].sort();
    if (
      activeAgentIds.length === snapshot.activeAgentIds.length &&
      activeAgentIds.every((agentId, index) => agentId === snapshot.activeAgentIds[index])
    ) {
      return;
    }
    await this.deps.runLifecycle.phase(
      handle,
      snapshot.phase,
      active ? 'agent_thread_started' : 'agent_thread_settled',
      activeAgentIds,
    );
  }

  async runAgentThread(
    agentId: string,
    providerOverride?: Provider,
    reviewCompletion = true,
  ): Promise<void> {
    const thread = this.deps.agentThreads.get(agentId);
    if (!thread) throw new Error('Agent thread not found');
    thread.busy = true;
    thread.steeringRunId ??= crypto.randomUUID();
    thread.status = 'thinking';
    thread.updatedAt = Date.now();
    thread.usageFold = new TurnUsageFold();

    try {
      await this.host.recordAgentThreadRunMembership(thread, true);
      await this.publishAgentSteeringQueue(thread.sessionId, agentId);
      this.host.emitWSMessage(thread.sessionId, 'agent.status', {
        agentId: thread.identity.id,
        status: thread.status,
      });
      let provider =
        providerOverride ??
        (await this.deps.providers.resolveProvider(thread.modelId, thread.providerName));
      thread.fallbackHops = [];
      let fallbackCursor = 0;
      if (!provider) {
        const fallback = await this.host.resolveAgentFallback(thread, fallbackCursor);
        if (!fallback) throw new Error('Agent provider unavailable');
        provider = fallback.provider;
        fallbackCursor = fallback.cursor;
      }
      thread.runAccountId = thread.followup?.accountId ?? provider.config?.activeAccountId;
      let turnCount = 0;
      thread.toolRepairAttempted = false;
      while (turnCount < thread.maxTurns) {
        thread.ctx.signal?.throwIfAborted();
        turnCount++;
        thread.ctx.activeProvider = provider.name;
        thread.ctx.activeModel = thread.modelId;
        thread.ctx.activeAccountId = thread.runAccountId;
        // Workers and Critics own their private prompt history. Reclaim bulky
        // old tool output before the next provider request, while preserving
        // the task message and recent tool exchange for protocol integrity.
        this.host.installAgentContextControls(thread);
        this.host.pruneAgentThreadContext(thread);
        let shouldContinue: boolean;
        try {
          shouldContinue =
            thread.kind === 'worker'
              ? await this.host.processProviderTurn(
                  thread.sessionId,
                  thread.identity.id,
                  thread.modelId,
                  provider,
                  thread.messages,
                  thread.ctx,
                  thread.reasoningLevel,
                )
              : await this.host.processAgentThreadTurn(thread, provider);
        } catch (err: unknown) {
          // A provider stream failure is exactly what a fallback chain is for:
          // the thread is still alive, so advance its route and replay the turn
          // rather than terminalizing the worker. Tool failures never reach
          // this branch; they are returned as tool results.
          if (
            thread.ctx.signal?.aborted ||
            err instanceof ToolRepairExhausted ||
            err instanceof ProviderReplayBlocked
          )
            throw err;
          const failure = err instanceof Error ? err : new Error(String(err));
          const fallback = await this.host.resolveAgentFallback(thread, fallbackCursor, failure);
          if (!fallback) {
            const hops = thread.fallbackHops ?? [];
            if (hops.length === 0) throw err;
            // Summarize every hop this run tried so the failure names the whole route.
            const summary = formatFallbackExhaustedSummary(
              hops,
              hops[0]!.fromModel,
              this.host.agentFallbackStepCount(thread),
            );
            throw new Error(`${failure.message}\n\n${summary}`);
          }
          provider = fallback.provider;
          thread.runAccountId = provider.config?.activeAccountId;
          fallbackCursor = fallback.cursor;
          this.host.discardIncompleteAgentTurn(thread);
          koryLog.warn(
            {
              sessionId: thread.sessionId,
              agentId: thread.identity.id,
              err: err instanceof Error ? err.message : String(err),
              fallback: `${thread.providerName}:${thread.modelId}`,
            },
            'Agent provider failed; continuing on fallback route',
          );
          continue;
        }
        if (!shouldContinue) break;
      }
      // Ordinary direct follow-ups to a worker use the same universal gate.
      // Pipeline workers are gated by their caller; review specialists return
      // evidence to the owning Critic instead of spawning recursive reviewers.
      if (
        reviewCompletion &&
        thread.toolRole === 'worker' &&
        this.host.settingsForSession(thread.sessionId).criticGateEnabled
      ) {
        const request = [...thread.messages].reverse().find((message) => message.role === 'user');
        const objective =
          typeof request?.content === 'string' ? request.content : 'Review agent response';
        const gate = await this.host.runCriticGate(
          thread.sessionId,
          thread.messages,
          `${thread.providerName}:${thread.modelId}`,
          objective,
          thread.ctx.workingDirectory,
          { provider: thread.providerName, model: thread.modelId },
        );
        thread.ctx.signal?.throwIfAborted();
        if (!gate.passed && !gate.criticUnavailable)
          throw new Error(`Critic did not approve this agent response: ${gate.feedback}`);
        const answer = [...thread.messages]
          .reverse()
          .find((message) => message.role === 'assistant' && !message.tool_calls?.length);
        if (thread.ctx.deferResponse && typeof answer?.content === 'string') {
          this.host.releaseDeferredAgentResponse(
            thread,
            answer.content,
            gate.criticUnavailable ? gate.feedback : undefined,
          );
        }
      }
      thread.status = 'done';
      thread.updatedAt = Date.now();
      this.host.emitWSMessage(thread.sessionId, 'agent.status', {
        agentId: thread.identity.id,
        status: 'done',
      });
    } catch (err) {
      const aborted = thread.abort?.signal.aborted === true;
      thread.status = aborted ? 'done' : 'error';
      thread.updatedAt = Date.now();
      if (!aborted) {
        this.host.emitWSMessage(thread.sessionId, 'agent.error', {
          agentId: thread.identity.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      this.host.emitWSMessage(thread.sessionId, 'agent.status', {
        agentId: thread.identity.id,
        status: thread.status,
      });
      throw err;
    } finally {
      thread.busy = false;
      thread.runAccountId = undefined;
      thread.followup = undefined;
      thread.steeringRunId = undefined;
      try {
        await this.publishAgentSteeringQueue(thread.sessionId, agentId);
        // A terminal agent.status was emitted immediately before this finally
        // block. If the durable membership cleanup cannot be acknowledged, it
        // is safer to leave the id for restart recovery to terminalize again.
        await this.host.recordAgentThreadRunMembership(thread, false);
      } catch (error) {
        koryLog.warn(
          { error, sessionId: thread.sessionId, agentId: thread.identity.id },
          'Could not clear durable agent-thread run membership',
        );
      }
      if (thread.kind === 'worker') {
        if (thread.reviewParentId) {
          const usage = this.deps.workers.getUsage(agentId);
          if (usage?.usageKnown)
            this.host.recordWorkerUsage(thread.sessionId, {
              provider: thread.providerName,
              model: thread.modelId,
              tokensIn: usage.tokensIn,
              tokensOut: usage.tokensOut,
            });
        }
        this.deps.workers.removeWorker(agentId);
      }
      // A completed worker/critic remains available for the current session's
      // agent feed, but retain a bounded recent set. Before this, every
      // completed thread (including its full prompt, responses, and tool
      // results) remained in agentThreads until the backend exited.
      this.host.enforceCompletedAgentThreadLimit(thread.sessionId);
    }
  }

  /** The chain a worker or critic thread walks: its own per-agent list when set,
   *  otherwise the chat's role chain. */
  agentFallbackChain(thread: AgentThreadState): FallbackChain {
    if (thread.fallbacks.length > 0) {
      return {
        steps: normalizeFallbackStepsInput(thread.fallbacks),
        triggers: { ...DEFAULT_FALLBACK_TRIGGERS },
        returnToPrimary: 'next_turn',
      };
    }
    return this.host.fallbackChainFor(thread.sessionId, thread.kind);
  }

  agentFallbackStepCount(thread: AgentThreadState): number {
    return this.host.agentFallbackChain(thread).steps.length;
  }

  /** Awaited route lookup for worker threads. Provider lookups may answer
   *  asynchronously, so the worker path must not treat a pending value as a route. */
  async resolveFallbackRouteAsync(
    step: FallbackStep,
  ): Promise<{ model: string; provider: Provider } | undefined> {
    const provider = step.provider
      ? await this.deps.providers.resolveProvider(step.model, step.provider as ProviderName)
      : await this.deps.providers.resolveProvider(step.model);
    if (!provider) return undefined;
    if (step.provider && provider.name !== step.provider) return undefined;
    return { model: step.model, provider };
  }

  /** Resolve the next configured fallback for an existing agent thread. The
   *  cursor is per run, so a later user follow-up starts again at the first
   *  fallback instead of inheriting a consumed chain. */
  async resolveAgentFallback(
    thread: AgentThreadState,
    start: number,
    failure?: Error,
  ): Promise<{ provider: Provider; cursor: number } | undefined> {
    const pin = thread.followup;
    if (pin?.accountId || (pin?.model && pin.model !== 'auto')) return undefined;
    // A per-agent list is the agent's own chain; otherwise the role's chain applies.
    const chain = this.host.agentFallbackChain(thread);
    const steps = chain.steps;
    const triggers = chain.triggers;
    const reason = failure ? classifyFallbackFailure(failure) : 'provider_error';
    // Auth and disabled triggers never hop; the thread fails as it does without a chain.
    if (!reason || !fallbackReasonEnabled(reason, triggers)) return undefined;
    for (let index = start; index < steps.length; index++) {
      const step = steps[index];
      if (!step) continue;
      const resolved = await this.host.resolveFallbackRouteAsync(step);
      if (!resolved) continue;
      const fromModel = thread.modelId;
      const fromProvider = thread.providerName;
      thread.providerName = resolved.provider.name as ProviderName;
      thread.modelId = resolved.model;
      thread.identity.provider = resolved.provider.name as ProviderName;
      thread.identity.model = resolved.model;
      if (step.reasoningLevel !== undefined) {
        thread.reasoningLevel = step.reasoningLevel;
      }
      thread.updatedAt = Date.now();
      this.host.emitWSMessage(thread.sessionId, 'agent.updated', {
        agentId: thread.identity.id,
        model: thread.modelId,
        provider: thread.providerName,
        reasoningLevel: thread.reasoningLevel,
        fallbacks: [...thread.fallbacks],
      });
      {
        const hop: FallbackHopRecord = {
          fromModel,
          fromProvider,
          toModel: resolved.model,
          toProvider: resolved.provider.name,
          reason,
          stepIndex: index,
          at: Date.now(),
        };
        thread.fallbackHops = [...(thread.fallbackHops ?? []), hop];
        // Worker and critic hops are not folded into a manager turn, so the
        // notice carries no turn messageId and the feed shows it as a system notice.
        const payload: SessionFallbackHopPayload & { agentId: string } = {
          sessionId: thread.sessionId,
          messageId: '',
          agentId: thread.identity.id,
          fromModel,
          toModel: resolved.model,
          fromProvider,
          toProvider: resolved.provider.name,
          reason,
          stepIndex: index,
        };
        this.host.emitWSMessage(
          thread.sessionId,
          'session.fallback.hop',
          payload as unknown as WSMessage['payload'],
        );
      }
      return { provider: resolved.provider, cursor: index + 1 };
    }
    if (failure && thread.fallbackHops?.length) {
      const summary = formatFallbackExhaustedSummary(
        thread.fallbackHops,
        thread.fallbackHops[0]!.fromModel,
        steps.length,
      );
      onFallbackChainExhausted(thread.sessionId, {
        role: thread.kind,
        hops: [...thread.fallbackHops],
        lastReason: reason ?? 'provider_error',
        lastError: failure.message,
        stepCount: steps.length,
        summary,
      });
    }
    return undefined;
  }

  /** Remove only an empty assistant row left by a failed provider attempt. A
   *  partial response or any tool call is preserved so fallback never erases
   *  evidence that was already produced. */
  discardIncompleteAgentTurn(thread: AgentThreadState): void {
    const last = thread.messages.at(-1);
    if (last?.role !== 'assistant' || last.tool_calls?.length) return;
    const content = typeof last.content === 'string' ? last.content.trim() : '';
    if (!content) thread.messages.pop();
  }

  installAgentContextControls(thread: AgentThreadState): void {
    thread.ctx = deriveToolContext(thread.ctx, {
      ...skillContextControls({
        owner: thread,
        messages: () => thread.messages,
        fullInPrompt: (name) =>
          thread.skillDelivery?.skills.some(
            (skill) => skill.name === name && skill.representation === 'full',
          ) === true,
      }),
      pruneOwnContext: async (keepRecent) => {
        const removed = this.host.pruneAgentThreadContext(thread, keepRecent ?? 16);
        return removed > 0
          ? `Pruned ${removed} older worker/critic tool outputs. Recent context and the visible transcript were retained.`
          : 'No older bulky tool outputs needed pruning.';
      },
      // Installed on every turn so it always wins over an inherited manager
      // handler: a Worker or Critic may reshape only its own prompt history.
      manageContext: (input) => this.host.manageAgentThreadContext(thread, input),
    });
  }

  /** Archive ids this thread is currently holding in its own prompt history. */
  threadArchiveIds(thread: AgentThreadState): string[] {
    const ids: string[] = [];
    for (const message of thread.messages) {
      const id = (message as { archiveId?: string }).archiveId;
      if (typeof id === 'string') ids.push(id);
    }
    return ids;
  }

  /**
   * `manage_context` for a Worker or Critic.
   *
   * Everything here is thread-local. A delegated agent may hide, summarize or
   * re-policy what IT sees, and may reclaim its own history, but it can never
   * change the Manager's context or a sibling agent's — the Manager owns the
   * chat-level controls. A thread has no post-turn compactor, so `compact`
   * reclaims older outputs immediately instead of queueing a checkpoint.
   */
  async manageAgentThreadContext(
    thread: AgentThreadState,
    request: Record<string, unknown>,
  ): Promise<string> {
    const action = typeof request.action === 'string' ? request.action.trim() : '';
    const ids = Array.isArray(request.ids)
      ? (request.ids as unknown[])
          .filter((value): value is string => typeof value === 'string')
          .slice(0, 20)
      : [];
    const overrides = (thread.toolContextOverrides ??= new Map<string, ToolContextMode>());
    const summaries = (thread.toolSummaries ??= new Map<
      string,
      { summary: string; toolName: string; ts: number; source: 'agent' | 'model' }
    >());
    const hidden = (thread.toolHidden ??= new Set<string>());
    const settings = this.host.settingsForSession(thread.sessionId);
    const archive = getContextArchive();
    const held = this.host.threadArchiveIds(thread);
    const heldSet = new Set(held);
    const sizeLabel = (chars: number) => this.host.contextSizeLabel(chars);

    if (action === 'report') {
      const recent = archive ? await archive.listRecent(thread.sessionId, 80) : [];
      const mine = recent.filter((entry) => heldSet.has(entry.id));
      const lines = mine.map((entry) => {
        const mode = summaries.has(entry.id)
          ? 'summarized'
          : hidden.has(entry.id)
            ? 'hidden'
            : 'full';
        return `[${entry.id}] ${formatToolContextTimestamp(entry.ts)} ${entry.label} — ${sizeLabel(entry.originalByteCount)} chars — ${mode}`;
      });
      const userPolicies = Object.entries(settings.toolContextPolicies ?? {}).slice(0, 20);
      return (
        `Context control for this agent's private history.\n` +
        `User per-tool policies: ${userPolicies.length ? userPolicies.map(([tool, mode]) => `${tool}=${mode}`).join(', ') : 'none (everything is full)'}.\n` +
        `Your overrides: ${overrides.size ? [...overrides].map(([tool, mode]) => `${tool}=${mode}`).join(', ') : 'none'}.\n` +
        `Your tool output (newest last):\n${lines.length ? lines.join('\n') : '[nothing archived for this agent yet]'}\n\n` +
        `Actions: hide (ids), summarize (ids, optional summary text), restore (ids), ` +
        `set_policy (tool, mode: full|summary|hidden), compact (reason). ` +
        `Changes affect only this agent; the Manager's context is untouched.`
      );
    }

    if (action === 'hide') {
      if (ids.length === 0) throw new Error('hide needs at least one archive id from report.');
      const hiddenIds: string[] = [];
      for (const id of ids) {
        if (!heldSet.has(id)) continue;
        hidden.add(id);
        const entry = archive ? await archive.get(thread.sessionId, id) : undefined;
        this.host.rewriteLiveToolMessages(
          thread.messages,
          (meta) => meta.archiveId === id,
          (meta) =>
            renderHiddenToolOutput({
              toolName: meta.name || entry?.label.split(' ')[0] || 'tool',
              outputChars: entry?.originalByteCount ?? String(meta.original.output ?? '').length,
              ts: entry?.ts ?? Date.now(),
              archiveId: id,
            }),
        );
        hiddenIds.push(id);
      }
      return hiddenIds.length
        ? `Hidden from your context: ${hiddenIds.join(', ')}. The tool name, time and size remain; fetch_context id returns the preview.`
        : 'None of those ids are in your context.';
    }

    if (action === 'summarize') {
      if (ids.length === 0) throw new Error('summarize needs at least one archive id from report.');
      const agentSummaries = new Map<string, string>();
      const single = typeof request.summary === 'string' ? request.summary.trim() : '';
      if (single && ids.length === 1) agentSummaries.set(ids[0]!, single);
      if (Array.isArray(request.summaries)) {
        for (const item of request.summaries as unknown[]) {
          if (!item || typeof item !== 'object') continue;
          const record = item as Record<string, unknown>;
          const id = typeof record.id === 'string' ? record.id : '';
          const summary = typeof record.summary === 'string' ? record.summary.trim() : '';
          if (id && summary)
            agentSummaries.set(id, summary.slice(0, TOOL_CONTEXT_SUMMARY_MAX_CHARS));
        }
      }
      let provider: Provider | undefined;
      const signal = thread.ctx.signal ?? new AbortController().signal;
      const summarized: string[] = [];
      let modelCalls = 0;
      for (const id of ids) {
        if (!heldSet.has(id)) continue;
        const entry = archive ? await archive.get(thread.sessionId, id) : undefined;
        const toolName = entry?.label.split(' ')[0] || 'tool';
        const content = entry?.content ?? '';
        let summary = agentSummaries.get(id);
        if (!summary && modelCalls < 3 && isSummaryWorthwhile(content.length)) {
          provider ??= await this.deps.providers.resolveProvider(
            thread.modelId,
            thread.providerName,
          );
          if (provider) {
            modelCalls++;
            summary =
              (await this.host.summarizeToolOutputForContext({
                accountId:
                  thread.runAccountId ??
                  thread.followup?.accountId ??
                  provider.config?.activeAccountId,
                provider,
                model: thread.modelId,
                reasoningLevel: thread.reasoningLevel,
                projectRoot: thread.ctx.workingDirectory,
                sessionId: thread.sessionId,
                signal,
                toolName,
                label: entry?.label ?? toolName,
                output: content,
              })) ?? undefined;
          }
        }
        if (!summary) {
          summary = fallbackToolOutputPreview(content, TOOL_CONTEXT_SUMMARY_MAX_CHARS);
        }
        summaries.set(id, {
          summary,
          toolName,
          ts: entry?.ts ?? Date.now(),
          source: agentSummaries.get(id) === summary ? 'agent' : 'model',
        });
        hidden.delete(id);
        this.host.rewriteLiveToolMessages(
          thread.messages,
          (meta) => meta.archiveId === id,
          (meta) =>
            `${renderSummaryHeader({
              toolName: toolName || meta.name || 'tool',
              outputChars: entry?.originalByteCount ?? 0,
              ts: entry?.ts ?? Date.now(),
              archiveId: id,
            })}\n${summary}`,
        );
        summarized.push(id);
      }
      return summarized.length
        ? `Replaced ${summarized.join(', ')} with summaries (${modelCalls > 0 ? 'model-written where you gave no text' : 'your own text'}). The full outputs stay in the archive and via fetch_context.`
        : 'None of those ids are in your context.';
    }

    if (action === 'restore') {
      if (ids.length === 0) throw new Error('restore needs at least one archive id from report.');
      const restored: string[] = [];
      for (const id of ids) {
        if (!heldSet.has(id)) continue;
        hidden.delete(id);
        summaries.delete(id);
        const entry = archive ? await archive.get(thread.sessionId, id) : undefined;
        this.host.rewriteLiveToolMessages(
          thread.messages,
          (meta) => meta.archiveId === id,
          (meta) =>
            `${entry?.label ?? meta.name ?? 'tool'}\n${fallbackToolOutputPreview(
              entry?.content ?? String(meta.original.output ?? ''),
              TOOL_CONTEXT_SUMMARY_MAX_CHARS * 2,
            )}`,
        );
        restored.push(id);
      }
      return restored.length
        ? `Restored ${restored.join(', ')} to your context (bounded archived preview).`
        : 'None of those ids are in your context.';
    }

    if (action === 'set_policy') {
      const tool = typeof request.tool === 'string' ? request.tool.trim() : '';
      const mode = normalizeToolContextMode(request.mode);
      if (!tool) throw new Error('set_policy needs a tool name.');
      if (!mode) throw new Error("set_policy needs mode: 'full', 'summary' or 'hidden'.");
      overrides.set(tool, mode);
      let applied = 0;
      if (mode === 'hidden') {
        applied = this.host.rewriteLiveToolMessages(
          thread.messages,
          (meta) => meta.name === tool,
          (meta) =>
            renderHiddenToolOutput({
              toolName: tool,
              outputChars: String(meta.original.output ?? '').length,
              ts: Date.now(),
              ...(meta.archiveId ? { archiveId: meta.archiveId } : {}),
            }),
        );
      }
      return (
        `Your context now receives '${mode}' for ${tool}: ` +
        (mode === 'hidden'
          ? `future and ${applied} existing result(s) show only the tool name, time and size.`
          : mode === 'summary'
            ? 'future outputs are compressed by a model call before they enter your context.'
            : 'future outputs enter your context in full.') +
        ` This override applies to this agent only.`
      );
    }

    if (action === 'compact') {
      const reason =
        typeof request.reason === 'string' && request.reason.trim()
          ? request.reason.trim().slice(0, 240)
          : 'agent requested compaction';
      const removed = this.host.pruneAgentThreadContext(thread, 8);
      return (
        `Reclaimed ${removed} older tool output(s) from your context (${reason}). ` +
        `This agent runs no post-turn compaction, so nothing was queued; older outputs are ` +
        `recoverable with fetch_context, and prune_context keepRecent reclaims more.`
      );
    }

    throw new Error(
      `Unknown action '${action}'. Use report, hide, summarize, restore, set_policy or compact.`,
    );
  }

  /** Replace old tool payloads with protocol-safe stubs instead of deleting
   * tool-call/result pairs and creating malformed provider histories. */
  pruneAgentThreadContext(thread: AgentThreadState, keepRecent = 16): number {
    const keep = Math.max(4, Math.min(100, Math.floor(keepRecent)));
    const cutoff = Math.max(1, thread.messages.length - keep);
    let pruned = 0;
    for (let index = 1; index < cutoff; index++) {
      const message = thread.messages[index];
      if (!message || message.role !== 'tool') continue;
      if (typeof message.content === 'string') {
        if (message.content.length <= 400) continue;
        message.content =
          '[Earlier tool output pruned to reclaim context. Rerun the tool if needed.]';
        pruned++;
        continue;
      }
      let changed = false;
      message.content = message.content.map((block) => {
        if (block.type !== 'tool_result' || (block.toolOutput?.length ?? 0) <= 400) return block;
        changed = true;
        return {
          ...block,
          toolOutput: '[Earlier tool output pruned to reclaim context. Rerun the tool if needed.]',
        };
      });
      if (changed) pruned++;
    }
    return pruned;
  }

  // ── Fallback chain ────────────────────────────────────────────────────────
  // Policy lives in fallback-chain.ts; this block owns the provider lookups,
  // the hop state on SessionRuntime, and the transcript notice.

  /** The chain that applies to a role in this chat: chat override, role, default. */
  fallbackChainFor(sessionId: string, role: FallbackChainRole): FallbackChain {
    return resolveFallbackChain({
      sessionOverride: getSessionAgentOverrides(sessionId).fallbackChain,
      roleChains: this.host.settingsForSession(sessionId).fallbackChains,
      role,
    });
  }

  /** A step's live route, or undefined when its provider cannot serve it now. */
  resolveFallbackStep(step: FallbackStep): { model: string; provider: Provider } | undefined {
    const provider = step.provider
      ? this.deps.providers.resolveProvider(step.model, step.provider as ProviderName)
      : this.deps.providers.resolveProvider(step.model);
    if (!provider) return undefined;
    if (step.provider && provider.name !== step.provider) return undefined;
    return { model: step.model, provider };
  }

  private resolveManagerFallbackStep(
    sessionId: string,
    step: FallbackStep,
  ): { model: string; provider: Provider } | undefined {
    if (!this.deps.runtimes.peek(sessionId)?.recipientSelection)
      return this.host.resolveFallbackStep(step);
    if (!step.provider) return undefined;
    const provider = this.deps.providers.resolveExactProvider(
      step.model,
      step.provider as ProviderName,
    );
    return provider?.name === step.provider ? { model: step.model, provider } : undefined;
  }

  /** Start the manager's hop state for a turn. Returns the sticky route to begin
   *  on when a `never` or `after_reset` chain still points at a fallback step. */
  beginManagerFallbackTurn(
    sessionId: string,
  ): { model: string; provider: Provider; reasoningLevel?: string } | undefined {
    const runtime = this.deps.runtimes.get(sessionId);
    const chain = this.host.fallbackChainFor(sessionId, 'manager');
    const began = beginFallbackTurnState({
      role: 'manager',
      chain,
      sticky: runtime.fallbackSticky,
      now: Date.now(),
    });
    runtime.fallbackTurn = began.state;
    runtime.fallbackSticky = began.sticky;
    if (began.state.activeIndex < 0) return undefined;
    const step = chain.steps[began.state.activeIndex]!;
    const resolved = this.resolveManagerFallbackStep(sessionId, step);
    if (!resolved) {
      // The sticky step is no longer connected, so this turn starts on the primary.
      began.state.activeIndex = -1;
      runtime.fallbackSticky = undefined;
      return undefined;
    }
    return { ...resolved, reasoningLevel: step.reasoningLevel };
  }

  /**
   * Apply the pure hop decision to this manager turn: store the new state, emit
   * the notice on a hop, and fire the exhaustion hook when the chain runs out.
   */
  tryManagerFallbackHop(
    sessionId: string,
    current: { model: string; provider: string },
    failure: Error,
  ): ManagerFallbackOutcome | undefined {
    const runtime = this.deps.runtimes.peek(sessionId);
    const prior = runtime?.fallbackTurn;
    if (!runtime || !prior || (runtime.selectedAccountId && !runtime.recipientSelection))
      return undefined;
    const decision = decideFallbackHop<Provider>({
      state: prior,
      sticky: runtime.fallbackSticky,
      failure: {
        message: failure.message,
        name: failure.name,
        resetHints: usageLimitHintsFromError(failure, Date.now()),
      },
      current,
      now: Date.now(),
      sourceRunId: this.deps.runContext.getStore()?.runId ?? null,
      resolve: (step) => {
        const route = this.resolveManagerFallbackStep(sessionId, step);
        return (
          route && {
            model: route.model,
            provider: route.provider,
            providerName: route.provider.name,
          }
        );
      },
    });
    runtime.fallbackTurn = decision.state;
    if (decision.kind === 'none') return undefined;
    if (decision.kind === 'exhausted') {
      onFallbackChainExhausted(sessionId, decision.info);
      return { kind: 'exhausted', summary: decision.info.summary };
    }
    runtime.fallbackSticky = decision.sticky;
    const { hop, route } = decision;
    const payload: SessionFallbackHopPayload = {
      sessionId,
      messageId: this.deps.events.transcript.currentMessageId(sessionId) ?? '',
      fromModel: hop.fromModel,
      toModel: hop.toModel,
      fromProvider: hop.fromProvider,
      toProvider: hop.toProvider,
      reason: hop.reason,
      stepIndex: hop.stepIndex,
    };
    this.host.emitWSMessage(
      sessionId,
      'session.fallback.hop',
      payload as unknown as WSMessage['payload'],
    );
    koryLog.warn(
      {
        sessionId,
        from: `${hop.fromProvider}:${hop.fromModel}`,
        to: `${hop.toProvider}:${hop.toModel}`,
        reason: hop.reason,
        stepIndex: hop.stepIndex,
      },
      'Fallback chain hop',
    );
    return {
      kind: 'hop',
      model: route.model,
      provider: route.provider,
      reasoningLevel: decision.step.reasoningLevel,
    };
  }

  async processAgentThreadTurn(thread: AgentThreadState, provider: Provider): Promise<boolean> {
    // Auto means Koryphaios decides the effort from the task, so resolve it here
    // too — a thread turn must not hand a literal "auto" to the provider.
    const normalizedReasoning = normalizeReasoningLevel(
      provider.name,
      thread.modelId,
      thread.reasoningLevel === 'auto'
        ? determineAutoReasoningLevel(
            typeof thread.messages[thread.messages.length - 1]?.content === 'string'
              ? (thread.messages[thread.messages.length - 1].content as string)
              : '',
          )
        : thread.reasoningLevel,
    );
    // Idle timeout (resets on every event) replaces the old hard 10-minute
    // wall-clock cap that cut actively-streaming models mid-generation. A
    // genuinely hung provider is still aborted after the idle window.
    const { ensureProjectMcpServers } = await import('../../mcp/server-service');
    const threadSettingsRoot = thread.ctx.settingsRoot ?? thread.ctx.workingDirectory;
    await ensureProjectMcpServers(threadSettingsRoot);
    const threadSettings = loadAgentSettingsForSession(threadSettingsRoot, thread.sessionId);
    const exposeWebSearch = shouldExposeWebSearchTool(
      threadSettings.localWebSearch,
      this.deps.providers,
      provider.name,
      thread.modelId,
    );
    const options = thread.followup;
    let providerMessages = this.host.toProviderMessages(thread.messages, provider.name);
    if (options?.imageInputMode === 'omit') providerMessages = omitImageInputs(providerMessages);
    const tools = filterToolDefsForNotesPermissions(
      this.deps.tools.getToolDefsForRole(thread.toolRole, threadSettingsRoot),
      threadSettingsRoot,
    ).filter(
      (tool) =>
        (exposeWebSearch || tool.name !== 'web_search') &&
        (!thread.ctx.allowedToolNames || thread.ctx.allowedToolNames.has(tool.name)),
    );
    thread.ctx.capabilityToolNames = new Set(supportsKoryControlPlaneTools(provider.name) ? tools.filter(tool => provider.name !== 'codebuff' || tool.name !== 'describe_capabilities').map((tool) => tool.name) : []);
    thread.ctx.capabilityProvider = provider.name;
    const runtime = this.deps.runtimes.get(thread.sessionId);
    const window = applyContextWindowOverride(
      resolveTrustedContextWindow(thread.modelId, provider.name),
      options?.contextWindow,
    ).contextWindow;
    const instructions = [
      thread.systemPrompt,
      providerMemoryContext(this.deps.providers),
      multiSourceResearchGuidance(
        threadSettings.multiSourceResearch,
        tools.some((tool) => tool.name === 'web_search'),
      ),
      thread.ctx.capabilityToolNames?.has('describe_capabilities') && decideToolPermission(thread.ctx.permissionPolicy, 'describe_capabilities').action !== 'deny'
        ? 'Use describe_capabilities to discover current Kory tools, exact schemas, and action approval previews. Availability is not authorization.'
        : provider.name === 'codebuff'
          ? 'The legacy Codebuff SDK exposes its own restricted custom-tool catalog; Kory capability inventory is not available on this adapter.'
          : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    const baseOverhead = Math.ceil((instructions.length + JSON.stringify(tools).length) / 4);
    const usage = {
      model: thread.modelId,
      provider: provider.name,
      max: window ?? 0,
      used: baseOverhead + projectionMessagesTokenUpperBound(providerMessages),
      estimated: true,
    };
    runtime.agentOccupancy.set(thread.identity.id, usage);
    const projectContext = await projectCoordinationContext(
      thread.sessionId,
      thread.identity.id,
      thread.toolRole,
      provider.name,
      thread.modelId,
    );
    const systemPrompt = [instructions, projectContext].filter(Boolean).join('\n\n');
    const overheadTokens = baseOverhead + Math.ceil(projectContext.length / 4);
    const projected = projectWorkerContext({
      sessionId: thread.sessionId,
      agentId: thread.identity.id,
      model: provider.name + ':' + thread.modelId,
      window: options?.contextWindow ? window : undefined,
      maxTokens: thread.maxTokens,
      overheadTokens,
      messages: providerMessages,
    });
    providerMessages = projected.messages;
    usage.used = overheadTokens + projectionMessagesTokenUpperBound(providerMessages);
    await loadImageInputCapability(provider, thread.modelId, providerMessages);
    const error =
      imageAttachmentAdmissionError(
        provider,
        thread.modelId,
        providerMessages,
        options?.imageInputMode ?? 'reject',
      ) ?? mediaInputAdmissionError(provider, providerMessages);
    if (error) throw new Error(error);
    const idle = createIdleAbortSignal(
      thread.toolRole === 'critic'
        ? AGENT.CRITIC_LLM_STREAM_TIMEOUT_MS
        : AGENT.LLM_STREAM_TIMEOUT_MS,
    );
    const streamSignal = mergeAbortSignals(thread.ctx.signal, idle.signal);
    const onSteeringReady = bindSteering(
      this.deps.runtimes.get(thread.sessionId),
      thread.identity.id,
      thread.sessionId,
      {
        runId: thread.steeringRunId ?? thread.ownerRunHandle?.runId ?? crypto.randomUUID(),
        provider: provider.name,
        model: thread.modelId,
        signal: streamSignal,
        options: { ...options, reasoningLevel: thread.reasoningLevel },
        record: (id, content) => {
          thread.messages.push({ role: 'user', content });
          this.host.appendAgentThreadEntry(thread, 'user', content, id);
        },
      },
    );
    const stream = this.deps.providers.executeWithRetry(
      {
        onSteeringReady,
        model: thread.modelId,
        systemPrompt,
        messages: providerMessages,
        requiredProvider: thread.providerName,
        accountId: thread.runAccountId ?? options?.accountId ?? provider.config?.activeAccountId,
        speedTier: normalizeSpeedTier(provider.name, options?.speedTier, options?.fastMode),
        modelParameters: options?.modelParameters,
        fusion: options?.fusion,
        ...(options?.imageInputMode === 'allow'
          ? { imageInputOverride: { provider: provider.name, model: thread.modelId } }
          : {}),
        tools,
        maxTokens: projected.maxTokens,
        signal: streamSignal,
        workingDirectory: thread.ctx.workingDirectory,
        sessionId: thread.sessionId,
        sandbox: SANDBOX_PRESETS.readonly,
        harnessRole: thread.toolRole,
        harnessAgentId: thread.identity.id,
        // Critic verification is isolated to its disposable workspace. It is
        // an active interaction posture there so approved verification tools
        // remain callable; the host ToolContext still enforces the actual
        // permission preset and sandbox boundary.
        interactionMode: thread.ctx.permissionPolicy?.interactionMode ?? 'act',
        permissionMode:
          thread.ctx.permissionPolicy?.mode === 'sub-agent-user'
            ? undefined
            : thread.ctx.permissionPolicy?.mode,
        promptManifestHash: thread.promptManifestHash,
        taskContractHash: thread.taskContractHash,
        promptCache: thread.promptCache,
        cacheLaneKind: thread.cacheLaneKind,
        ...(normalizedReasoning !== undefined && { reasoningLevel: normalizedReasoning }),
      },
      provider.name,
    );

    let assistantContent = '';
    let assistantThreadEntryId: string | undefined;
    let reasoningContent: string | undefined;
    const toolStream = new ToolCallStream();
    const completedToolCalls: CompletedToolCall[] = [];
    const emitTool = (type: string, payload: WSMessage['payload']) =>
      this.host.emitWSMessage(thread.sessionId, type, payload);
    let observedReasoning = false;
    let reportedReasoningTokens: number | undefined;
    let streamError: Error | undefined;
    const providerWait = new ProviderWait();

    try {
      for await (const event of stream) {
        // Any event means the producer is alive — push the idle deadline forward
        // so an actively-streaming model is never cut mid-generation.
        idle.reset();
        const progress = providerWait.update(
          event.type === 'retry_scheduled'
            ? { type: 'waiting', waitingReason: retryScheduledMessage(event) }
            : event,
        );
        if (progress) {
          thread.status = progress.status;
          thread.updatedAt = Date.now();
          this.host.emitWSMessage(thread.sessionId, 'agent.status', {
            agentId: thread.identity.id,
            ...progress,
          });
        }
        if (event.type === 'attempt_reset') {
          this.host.emitWSMessage(thread.sessionId, 'stream.clear_content', {
            agentId: thread.identity.id,
            scope: 'attempt',
            threadEntryId: assistantThreadEntryId,
          });
          assistantContent = '';
          reasoningContent = undefined;
          observedReasoning = false;
          reportedReasoningTokens = undefined;
          toolStream.discardAttempt(completedToolCalls, thread.identity.id, emitTool);
          continue;
        }
        if (event.type === 'error') {
          // Preserve any content received before a provider-side terminal error
          // so the Critic result can distinguish "never ran" from "ran and
          // failed after producing evidence".
          streamError = providerStreamFailure(event);
          break;
        }
        if (event.type === 'content_delta' && event.content) {
          assistantContent += event.content;
          assistantThreadEntryId ??= nanoid(12);
          thread.status = 'streaming';
          thread.updatedAt = Date.now();
          this.host.emitWSMessage(thread.sessionId, 'stream.delta', {
            agentId: thread.identity.id,
            content: event.content,
            model: thread.modelId,
            threadEntryId: assistantThreadEntryId,
          });
        } else if (event.type === 'thinking_delta') {
          if (event.thinking !== undefined && event.reasoningKind !== 'summary')
            reasoningContent = (reasoningContent ?? '') + event.thinking;
          // Workers reason too — without this branch their thinking text was
          // silently dropped and never reached the agent thread feed.
          if (hasReasoningUpdate(event)) {
            observedReasoning = true;
            thread.status = 'thinking';
            thread.updatedAt = Date.now();
            this.host.emitWSMessage(thread.sessionId, 'stream.thinking', {
              agentId: thread.identity.id,
              thinking: event.thinking ?? '',
              ...reasoningDeltaMetadata(event, thread.updatedAt),
            } satisfies StreamThinkingPayload);
          }
        } else if (event.type === 'thinking_stop') {
          observedReasoning ||= typeof event.durationMs === 'number' && event.durationMs > 0;
          this.host.emitWSMessage(thread.sessionId, 'stream.thinking_stop', {
            agentId: thread.identity.id,
            ...reasoningStopMetadata(event, Date.now()),
          });
        } else if (event.type === 'usage_update') {
          reportedReasoningTokens =
            reasoningTokenCount(event.thinkingTokens) ?? reportedReasoningTokens;
          this.host.updateUsageFromEvent(
            thread.sessionId,
            thread.identity.id,
            thread.modelId,
            provider.name,
            event,
          );
        } else if (event.type === 'file_edit') {
          if (event.filePath) {
            thread.status = 'tool_calling';
            thread.updatedAt = Date.now();
            const content = event.fileContent ?? '';
            const operation = event.fileOperation ?? 'edit';
            thread.ctx.emitFileEdit?.({
              path: event.filePath,
              delta: content,
              totalLength: content.length,
              operation,
              oldStr: event.fileOldContent,
            });
            thread.ctx.emitFileComplete?.({
              path: event.filePath,
              totalLines: content ? content.split('\n').length : 0,
              operation,
            });
          }
        } else if (event.type === 'tool_executed') {
          thread.status = 'tool_calling';
          thread.updatedAt = Date.now();
          const callId = event.toolCallId?.trim() || `native-${nanoid(8)}`;
          let input: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(event.toolInput || '{}') as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              input = parsed as Record<string, unknown>;
            }
          } catch (err: unknown) {
            serverLog.debug(
              { err: err instanceof Error ? err.message : String(err) },
              'Malformed agentic tool input JSON, defaults to {}',
            );
          }
          const name = event.toolName ?? '';
          this.host.emitWSMessage(thread.sessionId, 'stream.tool_call', {
            agentId: thread.identity.id,
            sourceProvider: provider.name,
            toolCall: { id: callId, name, input },
          });
          this.host.emitWSMessage(thread.sessionId, 'stream.tool_result', {
            agentId: thread.identity.id,
            sourceProvider: provider.name,
            toolResult: {
              callId,
              name,
              output: event.toolOutput ?? '',
              isError: event.isError === true,
              durationMs:
                typeof event.durationMs === 'number' &&
                Number.isFinite(event.durationMs) &&
                event.durationMs > 0
                  ? Math.round(event.durationMs)
                  : 0,
            },
          });
        } else if (event.type === 'tool_use_start') {
          const toolCall = toolStream.start(event);
          if (!toolCall) continue;
          thread.status = 'tool_calling';
          thread.updatedAt = Date.now();
          emitTool('stream.tool_call', { agentId: thread.identity.id, toolCall });
        } else if (event.type === 'tool_use_delta') {
          toolStream.delta(event);
        } else if (event.type === 'tool_use_stop') {
          const outcome = toolStream.stop(event);
          if (outcome) recordToolOutcome(outcome, thread.identity.id, completedToolCalls, emitTool);
        }
      }
      if (!streamError && !streamSignal.aborted) {
        for (const outcome of toolStream.finish())
          recordToolOutcome(outcome, thread.identity.id, completedToolCalls, emitTool);
      }
    } finally {
      onSteeringReady(null);
      idle.clear();
    }

    if (reportedReasoningTokens !== undefined) {
      this.host.emitWSMessage(thread.sessionId, 'stream.thinking_usage', {
        agentId: thread.identity.id,
        thinkingTokens: reportedReasoningTokens,
        ...(!observedReasoning && { standalone: true as const }),
      });
    }

    if (assistantContent.trim()) {
      this.host.appendAgentThreadEntry(
        thread,
        'assistant',
        assistantContent,
        assistantThreadEntryId,
      );
    }

    if (streamError || streamSignal.aborted)
      toolStream.discardAttempt(completedToolCalls, thread.identity.id, emitTool);
    appendToolExchange(
      thread.messages,
      {
        role: 'assistant',
        producerProvider: provider.name,
        content: assistantContent,
        reasoningContent,
      },
      completedToolCalls,
      toolStream.rejected,
    );

    if (streamError) throw streamError;
    streamSignal.throwIfAborted();

    if (completedToolCalls.length === 0) {
      if (!toolStream.rejected.length) return false;
      if (thread.toolRepairAttempted || thread.maxTurns === 1) throw new ToolRepairExhausted();
      thread.toolRepairAttempted = true;
      return true;
    }

    // Snapshot the user's per-tool policy once per turn; the thread's own
    // overrides are read live so a `set_policy` midway still applies.
    const threadContextSettings = this.host.settingsForSession(thread.sessionId);
    for (const tc of completedToolCalls) {
      const result =
        thread.toolRole === 'critic'
          ? await this.deps.tools.execute(thread.ctx, { id: tc.id, name: tc.name, input: tc.input })
          : await this.host.executeToolCall(thread.sessionId, thread.identity.id, tc, thread.ctx);
      const displayImages = toolResultDisplayImages(result);
      this.host.emitWSMessage(thread.sessionId, 'stream.tool_result', {
        agentId: thread.identity.id,
        toolResult: {
          ...withoutToolImages(result),
          ...(displayImages.length ? { images: displayImages } : {}),
        },
      });
      if (thread.toolRole === 'critic')
        this.host.appendAgentThreadEntry(
          thread,
          'manager',
          `Verification tool ${tc.name}:\n${redactSecretsInText(result.output, 8_000)}`,
        );
      // Archived and policy-filtered exactly like a manager result: the id is
      // what `manage_context`/`fetch_context` address, and the per-tool policy
      // (user default plus this thread's own override) decides what the agent
      // actually reads.
      const archiveId = await this.host.archiveToolResult(thread.sessionId, tc, result);
      thread.messages.push(
        await this.host.buildContextualToolMessage({
          sessionId: thread.sessionId,
          tc,
          toolResult: result,
          archiveId,
          turnCount: 0,
          settings: threadContextSettings,
          provider,
          model: thread.modelId,
          reasoningLevel: thread.reasoningLevel,
          workingDirectory: thread.ctx.workingDirectory,
          signal: thread.ctx.signal ?? new AbortController().signal,
          state: {
            overrides: thread.toolContextOverrides,
            summaries: thread.toolSummaries,
            hidden: thread.toolHidden,
          },
        }),
      );
      const visionMsg = this.host.buildViewImageMessage(result);
      if (visionMsg) thread.messages.push(visionMsg);
    }

    return true;
  }

  async processProviderTurn(
    sessionId: string,
    workerId: string,
    modelId: string,
    provider: Provider,
    messages: InternalMessage[],
    ctx: ToolContext,
    reasoningLevel?: string,
  ): Promise<boolean> {
    const latestWorkerRequest = [...messages].reverse().find((message) => message.role === 'user');
    const workerGoal =
      typeof latestWorkerRequest?.content === 'string'
        ? latestWorkerRequest.content
        : 'Continue the assigned worker task.';
    const thread = this.deps.agentThreads.get(workerId);
    if (thread) {
      thread.sessionId = sessionId;
      thread.modelId = modelId;
      thread.providerName = provider.name;
      thread.messages = messages;
      thread.ctx = ctx;
      thread.reasoningLevel = reasoningLevel;
      return this.host.processAgentThreadTurn(thread, provider);
    }

    const fallbackCompilation = compilePrompt({
      enforceSkillPreviewAdmission: true,
      role: 'worker',
      provider: provider.name,
      model: modelId,
      occupiedContextTokenUpperBound: estimateOccupiedContextTokenUpperBound(messages),
      reservedOutputTokens: WORKER_OUTPUT_TOKEN_LIMIT,
      requireVerifiedContextWindow: true,
      workingDirectory: ctx.workingDirectory,
      taskContract: createTaskContract(workerGoal, {
        scope: ctx.allowedPaths ?? [],
        goalContext: this.deps.runtimes.peek(sessionId)?.goalContext,
      }),
      contextPaths: this.host.contextPaths(),
      skillSelection: {
        collisionChoices: this.deps.runtimes.peek(sessionId)?.skillCollisionChoices,
        ...skillBudgetSelection(this.host.sessionSettingsRoot(sessionId), sessionId),
      },
    });
    this.host.emitCompilationWarnings(
      sessionId,
      fallbackCompilation.warnings,
      provider.name,
      modelId,
    );
    const fallbackSettings = this.host.settingsForSession(sessionId);
    const fallbackMaxTurns =
      fallbackSettings.autonomyLimitsEnabled === true ? 1 : Number.MAX_SAFE_INTEGER;

    const fallbackThread: AgentThreadState = {
      sessionId,
      identity: {
        id: workerId,
        name: 'Worker',
        role: 'coder',
        model: modelId,
        provider: provider.name,
        domain: 'general',
        glowColor: DOMAIN.GLOW_COLORS.general,
      },
      kind: 'worker',
      fallbacks: [],
      status: 'thinking',
      providerName: provider.name,
      modelId,
      systemPrompt: fallbackCompilation.systemPrompt,
      promptManifestHash: fallbackCompilation.manifest.hash,
      taskContractHash: fallbackCompilation.manifest.taskContractHash,
      promptCache: fallbackCompilation.promptCache,
      cacheLaneKind: 'worker',
      toolRole: 'worker',
      reasoningLevel,
      maxTurns: fallbackMaxTurns,
      maxTokens: WORKER_OUTPUT_TOKEN_LIMIT,
      messages,
      threadEntries: [],
      ctx,
      busy: true,
      updatedAt: Date.now(),
    };
    return this.host.processAgentThreadTurn(fallbackThread, provider);
  }

  /** Build provider messages with tool_call_id for role "tool" and tool_calls for assistant so APIs accept tool results.
   *
   *  Cross-provider handoff: `reasoningContent` is provider input (AGENTS.md
   *  Invariant 3) — a thinking block from provider A must never be replayed to
   *  provider B (foreign signatures/encrypted reasoning are rejected). When a
   *  target provider is known, drop reasoning whose producer differs. Unknown
   *  provenance keeps the legacy replay (same-provider parity tests rely on it).
   *  Orphaned tool results (no preceding assistant tool_call with that id, e.g.
   *  after compaction/pruning/shrink dropped the call) are dropped instead of
   *  crashing strict wire adapters. */
  toProviderMessages(messages: InternalMessage[], targetProvider?: string): ProviderMessage[] {
    return projectMessagesForProvider(messages, targetProvider);
  }

  /** Persist the manager-control map in the chat's durable agent overrides.
   *  A failed write must fail the control change rather than leaving a setting
   *  that works only until the process exits. */
  async persistManagerControls(
    sessionId: string,
    controls: Map<string, SessionRuntimeManagerControl>,
  ): Promise<void> {
    const managerControls: Record<string, SessionManagerControl> = {};
    for (const [managerId, control] of controls) {
      managerControls[managerId] = {
        model: control.model,
        ...(control.provider ? { provider: control.provider } : {}),
        ...(control.reasoningLevel ? { reasoningLevel: control.reasoningLevel } : {}),
        fallbacks: control.fallbacks.map((step) => ({ ...step })),
      };
    }
    const overrides: SessionAgentOverrides = { ...getSessionAgentOverrides(sessionId) };
    if (Object.keys(managerControls).length > 0) {
      overrides.managerControls = managerControls;
    } else {
      delete overrides.managerControls;
    }
    const store = this.host.sessionStore();
    if (store) {
      const current = await store.get(sessionId).catch(() => undefined);
      if (!current) throw new Error('Session not found while saving manager controls');
      const updated =
        typeof store.updateWithCurrentVersion === 'function'
          ? await store.updateWithCurrentVersion(sessionId, {
              agentOverrides: overrides,
            })
          : await store.update(sessionId, { agentOverrides: overrides }, current.version);
      if (!updated) throw new ConflictError('Manager controls changed concurrently; retry');
    }
    syncSessionAgentOverrides(sessionId, overrides);
  }

  /** Update a stopped worker's route controls for its next follow-up turn. */
  async updateAgentControls(
    sessionId: string,
    agentId: string,
    options: { model?: string; reasoningLevel?: string; fallbacks?: AgentFallbackStep[] },
  ): Promise<{
    model: string;
    provider: ProviderName | undefined;
    reasoningLevel?: string;
    fallbacks: AgentFallbackStep[];
  }> {
    if (agentId === this.deps.managerAgentId) {
      await this.host.ensureSessionAgentOverrides(sessionId);
      const runtime = this.deps.runtimes.get(sessionId);
      const current = runtime.managerControls.get(agentId);
      const base =
        runtime.managerRouting ?? this.host.resolveActiveRouting(undefined, 'general', true);
      let model = current?.model ?? base.model;
      let provider = current?.provider ?? base.provider;
      let reasoningLevel = current?.reasoningLevel;
      let fallbacks = current?.fallbacks ?? [];
      if (options.model && options.model !== 'auto') {
        const parsed = splitProviderKey(options.model);
        const resolved = await this.deps.providers.resolveProvider(
          parsed.model,
          parsed.provider as ProviderName,
        );
        if (!resolved) throw new Error('The selected manager provider/model is unavailable');
        model = parsed.model;
        provider = resolved.name;
      }
      if (options.reasoningLevel !== undefined) {
        reasoningLevel = options.reasoningLevel || undefined;
      }
      if (options.fallbacks !== undefined) {
        fallbacks = [];
        // Saved even when not connected yet: an unverifiable step is skipped at
        // runtime, never rejected at control-setting time.
        fallbacks.push(...toAgentFallbackSteps(options.fallbacks));
      }
      const nextControl = { model, provider, reasoningLevel, fallbacks: [...fallbacks] };
      const controls = new Map(runtime.managerControls);
      controls.set(agentId, nextControl);
      await this.host.persistManagerControls(sessionId, controls);
      runtime.managerControls.set(agentId, nextControl);
      this.host.emitWSMessage(sessionId, 'agent.updated', {
        agentId: this.deps.managerAgentId,
        model,
        provider,
        reasoningLevel,
        fallbacks: [...fallbacks],
      });
      return {
        model,
        provider,
        ...(reasoningLevel ? { reasoningLevel } : {}),
        fallbacks: [...fallbacks],
      };
    }

    const thread = this.deps.agentThreads.get(agentId);
    if (!thread || thread.sessionId !== sessionId) throw new Error('Agent thread not found');
    if (thread.busy) throw new ConflictError('Stop the agent before changing its controls');

    if (options.model && options.model !== 'auto') {
      const { provider, model } = splitProviderKey(options.model);
      const resolved = await this.deps.providers.resolveProvider(model, provider as ProviderName);
      if (!resolved) throw new Error('The selected worker provider/model is unavailable');
      thread.providerName = provider as ProviderName;
      thread.modelId = model;
      thread.identity.provider = thread.providerName;
      thread.identity.model = thread.modelId;
    }
    if (options.reasoningLevel !== undefined) {
      thread.reasoningLevel = options.reasoningLevel || undefined;
    }
    if (options.fallbacks !== undefined) {
      const normalized: AgentFallbackStep[] = [];
      // Saved even when not connected yet; the runtime skips unconnected steps.
      normalized.push(...toAgentFallbackSteps(options.fallbacks));
      thread.fallbacks = normalized;
    }
    thread.updatedAt = Date.now();
    this.host.emitWSMessage(sessionId, 'agent.updated', {
      agentId,
      model: thread.modelId,
      provider: thread.providerName,
      reasoningLevel: thread.reasoningLevel,
    });
    return {
      model: thread.modelId,
      provider: thread.providerName,
      ...(thread.reasoningLevel ? { reasoningLevel: thread.reasoningLevel } : {}),
      fallbacks: [...thread.fallbacks],
    };
  }

  /**
   * Drop old worker prompt messages while retaining the visible transcript.
   * This is deliberately available only while the worker is idle, so a
   * provider request can never observe a half-pruned message list.
   */
  pruneAgentContext(sessionId: string, agentId: string, keepRecent = 12): number {
    const thread = this.deps.agentThreads.get(agentId);
    if (!thread || thread.sessionId !== sessionId) throw new Error('Agent thread not found');
    if (thread.busy) throw new ConflictError('Stop the agent before pruning its context');
    const keep = Math.max(2, Math.min(100, Math.floor(keepRecent)));
    const removed = Math.max(0, thread.messages.length - keep);
    if (!removed) return 0;
    thread.messages = thread.messages.slice(-keep);
    thread.updatedAt = Date.now();
    this.host.appendAgentThreadEntry(
      thread,
      'manager',
      `Worker context pruned: removed ${removed} older prompt messages; the visible transcript was retained.`,
    );
    this.host.emitWSMessage(sessionId, 'agent.updated', {
      agentId,
      contextPruned: removed,
    });
    return removed;
  }

  cancelWorker(agentId: string): boolean {
    const thread = this.deps.agentThreads.get(agentId);
    if (thread?.abort && thread.busy) {
      thread.abort.abort(new DOMException('Worker cancelled by user', 'AbortError'));
      // The owner stack clears busy and emits its terminal state only after
      // provider/tool work acknowledges the signal. Clearing it here allowed
      // a second follow-up to overlap the still-running cancelled one.
      return true;
    }
    if (thread) return false;
    return this.deps.workers.cancelWorker(agentId);
  }

  async waitForAgentIdle(agentId: string, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const thread = this.deps.agentThreads.get(agentId);
      if (!thread || (!thread.busy && !thread.activeRun)) return;
      if (Date.now() >= deadline) {
        throw new Error(
          `Agent ${agentId} cancellation timed out waiting for active work to settle`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** Keep the live agent-feed cache bounded even during a very active session. */
  enforceCompletedAgentThreadLimit(sessionId: string): void {
    const completed = [...this.deps.agentThreads.entries()]
      .filter(([, thread]) => thread.sessionId === sessionId && !thread.busy && !thread.activeRun)
      .sort(([, a], [, b]) => b.updatedAt - a.updatedAt);
    for (const [agentId] of completed.slice(MAX_COMPLETED_AGENT_THREADS_PER_SESSION)) {
      if (agentSteeringStore.hasWorkerWork(sessionId, agentId)) continue;
      this.deps.agentThreads.delete(agentId);
    }
  }
}
