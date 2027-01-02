import { projectRoleGuidancePrompt } from '../role-guidance-prompt';
// ManagerTurnService — the manager's own turn lane, extracted from KoryManager.
//
// One service owns the whole manager-turn lifecycle: the durable turn-start
// boundary (startSessionTurn — command-ledger receipt, idempotent replay,
// steer queueing, admission), the claimed-run execution shell
// (executeClaimedTask → processTaskWithClaim), the direct tool loop
// (handleDirectly → processManagerTurn), and the context/tool-result plumbing
// the loop depends on (archival, per-tool context policy, pruning, skill
// feeding, manage_context/manage_skill_feeding, ctx policy getters).
//
// Run claims, admissions, durable-run lifecycle, workflow state, routing,
// agent threads, critic review and event emission stay manager-owned; the
// service reaches them through the narrow ManagerTurnHost seam. Every host
// callback is an arrow that re-dispatches through `this.<method>` on the
// manager, so a test that installs an own property on the manager
// (executeManagerToolCall, processManagerTurn, waitForUserInputInternal, …)
// still intercepts the turn lane exactly as it did when this code lived on
// KoryManager itself.

import { nanoid } from 'nanoid';
import type { AsyncLocalStorage } from 'node:async_hooks';

import type {
  AgentIdentity,
  AgentStatus,
  AgentFallbackStep,
  ContextBreakdown,
  Session,
  SessionAgentOverrides,
  FusionSelection,
  ModelParameterValues,
  ProviderName,
  SessionRunSnapshot,
  StoredMessage,
  WorkerDomain,
  WSMessage,
} from '@koryphaios/shared';
import {
  DEFAULT_FALLBACK_TRIGGERS,
  SANDBOX_PRESETS,
  SessionRunTransitionError,
  hasOpaqueContextHarness,
  isNoteToolName,
  normalizeReasoningLevel,
  determineAutoReasoningLevel,
  resolveCriticMode,
  NEXT_STEP_TOOL,
} from '@koryphaios/shared';

import { AGENT } from '../../constants';
import { ProviderRegistry, applyContextWindowOverride, type Provider } from '../../providers';
import type { ProviderMessage } from '../../providers/types';
import { isContextCheckpointMessage } from '../../providers/types';
import { attachmentInputBlocks, mediaInputAdmissionError } from '../../providers/media-input';
import {
  imageAttachmentAdmissionError,
  loadImageInputCapability,
  omitImageInputs,
  type ImageInputMode,
} from '../../providers/attachment-admission';
import { createPromptCachePlan } from '../../providers/prompt-cache';
import { normalizeSpeedTier } from '../../providers/speed-tiers';
import { collectProviderEvents, ProviderReplayBlocked } from '../../providers/provider-retry';
import { supportsKoryControlPlaneTools } from '../../providers/provider-harness';
import {
  shouldExposeWebSearchTool,
  multiSourceResearchGuidance,
} from '../../providers/cli-research';
import { isContextLimitFailureMessage } from '../../providers/provider-diagnostics';
import { getCliConversationRevision } from '../../providers/cli-session-state';
import { usageLimitHintsFromError } from '../../providers/usage-limit-reset';
import {
  ToolRegistry,
  resolveToolPermissionPolicy,
  decideToolPermission,
  resolveSandboxOptions,
  type WorkspaceSandboxMode,
  buildExposedToolset,
  type ToolContext,
  type ToolCallOutput,
} from '../../tools';
import type { DelegateToWorkerOptions, QuestionOptions } from '../../tools/registry';
import type { WaitForAgentsInput } from '../async-children';
import { runAskUser } from '../../tools/interaction';
import { toolResultDisplayImages, withoutToolImages } from '../../tools/tool-images';
import { koryLog, serverLog } from '../../logger';
import { buildCriticRoutingNotes } from './CriticService';
import { getContextArchive } from '../context-archive';
import { recipientComposerSelection } from '../recipient-composer-selection';
import { sanitizeForPrompt } from '../../security';
import { checkAndEnforceCaps } from '../../security/spend-caps-enforced';
import {
  checkNoteToolPermission,
  filterToolDefsForNotesPermissions,
  buildNotesNetworkSystemHint,
  hasAnyVisibleNoteTools,
} from '../../notes/notes-settings';
import {
  getSessionAgentOverrides,
  syncSessionAgentOverrides,
} from '../../stores/session-agent-overrides';
import type { ISessionStore } from '../../stores/session-store';
import type { IMessageStore, RegenerationBranchReservation } from '../../stores/message-store';
import type { ITaskStore } from '../../stores/task-store';
import type { TimeTravelService } from '../../services';
import { agentSteeringStore } from '../../stores/agent-steering-store';
import { captureLinkedTurnGrant, withLinkedTurnGrant } from '../../devices/turn-provider-scope';
import { laneRun } from '../../runtime/lanes';
import type { SessionRunCoordinator } from '../../runs/session-run-coordinator';
import {
  canonicalSessionTurnInputHash,
  deriveSessionTurnCommandIdentity,
  isSessionTurnInputNotPersistedFailure,
  SESSION_TURN_INPUT_NOT_PERSISTED_REASON,
  SessionTurnCommandConflictError,
  type SessionTurnCommandRecord,
} from '../../runs/session-run-store';
import { continuationMarkerText } from '../../runs/continuation-prompt';
import { ConflictError } from '../../errors/types';
import { processSupervisor } from '../../process-supervisor/supervisor';
import { computeCostUsd } from '../../pricing';
import { GitManager } from '../git-manager';
import { sessionWorkspaceOwnership } from '../session-workspace';
import {
  buildAutoIsolatedPromptSection,
  buildSiblingChatsPromptSection,
  findSiblingChats,
} from '../sibling-chats';
import { forkChatCoordinated } from '../../services/session-fork-coordinator';
import {
  assembleAgentContext,
  loadAgentSettings,
  loadAgentSettingsForSession,
  type AgentSettings,
} from '../../agent-settings';
import {
  assembleMemoryContext,
  formatMemoryForContext,
  formatMemoryForContextWithRecall,
} from '../../memory/unified-memory';
import { automaticMemoryPrompt } from '../settings-contract';
import { buildDelegationPromptContext } from '../delegation-context';
import { ensurePlanNote, syncPlanNote } from '../plan-mode';
import { isAutoCompactCoolingDown } from '../auto-compact';
import { evaluateAutoCompactPressure } from '../auto-compact-pressure';
import { collaborationManager } from '../../collaboration/manager';
import {
  getCollaborationToolPolicy,
  setCollaborationToolPolicy,
  clearCollaborationToolPolicy,
  type CollaborationToolPolicy,
} from '../../collaboration/tool-policy';
import {
  MANAGER_OUTPUT_TOKEN_LIMIT,
  TOKEN_CHARS,
  compilePrompt,
  PromptContextWindowExceededError,
  createTaskContract,
  estimateOccupiedContextTokenUpperBound,
  nonSkillTokensForCompaction,
  requiresMultiAgentDelegation,
  textTokenUpperBound,
} from '../prompts';
import {
  estimateProviderMessagesChars,
  shouldContinueAfterOutputLimit,
  shouldRequestFinalAnswer,
} from '../turn-policy';
import { listSkills } from '../skills';
import { skillContextControls, toolResultsContain } from '../../tools/skills';
import { requestedSkillContextBudget } from '../skill-context-budget';
import { recordSkillUsage } from '../skill-usage';
import type { SkillAssignment } from '../skill-assignment';
import { decideCriticReview, isConsequentialCriticTool } from '../critic-policy';
import { fallbackChainExhausted, onFallbackChainExhausted } from '../fallback-chain';
import { normalizeFallbackStepsInput } from '../fallback-chain-input';
import {
  TOOL_CONTEXT_SUMMARY_MAX_CHARS,
  boundToolSummary,
  buildToolSummaryPrompt,
  capToolOutputForContext,
  fallbackToolOutputPreview,
  formatToolContextTimestamp,
  isSummaryWorthwhile,
  normalizeToolContextMode,
  renderHiddenToolOutput,
  renderSummaryHeader,
  resolveToolContextMode,
} from '../../tool-context-policy';
import type { OutputLoopDetection } from '../output-loop-detector';
import { finalizeParts, finalTextStreamUpdate } from './TurnTranscriptRecorder';
import { providerMemoryContext } from '../../billing/provider-memory';
import { projectCoordinationContext } from './project-coordination';
import { captureDeliveredMemory } from '../../memory/user-memory';
import { bindSteering } from './NativeSteering';
import { TurnRuntime } from './TurnRuntime';
import { appendToolExchange, ToolRepairExhausted } from './tool-call-stream';
import {
  durableRunOwnsTurn,
  TurnOwnershipLostError,
  TurnStreamFailure,
  type CompletedToolCall,
  type InternalMessage,
  type TurnStreamResult,
} from './TurnRuntime.types';
import { isUsageLimitMessage } from './usage-limit-resume';
import {
  contextShrinkHintKey,
  type SessionRuntime,
  type SessionRuntimeRegistry,
} from './SessionRuntime';
import type { EventEmitterService } from './EventEmitterService';
import type { SessionStateService } from './SessionStateService';
import type { ProcessCompletionCoordinator } from './ProcessCompletionCoordinator';
import type { ManagerRunHandle, ManagerRunLifecycle } from './ManagerRunLifecycle';
import type { WorkerLifecycleService } from './WorkerLifecycleService';
import type {
  AdmissionRecord,
  AdmittedTaskInput,
  CriticGateResult,
  DelegatedWorkerRequest,
  ManagerFallbackOutcome,
  SessionTurnAdmission,
  SessionTurnCommandInput,
  SessionTurnReason,
  SessionTurnReplay,
  SessionTurnResult,
  SessionTurnSubmission,
  ThreadToolContextState,
} from '../manager';
import type { ChatModeRequest } from '../chat-mode';
import { isSteeredByUserAbort, isTurnTimeLimit } from '../turn-limits';

import {
  alwaysPinnedSkills,
  atSafeHopBoundary,
  MAX_FINAL_ANSWER_CONTINUATIONS,
  MAX_OUTPUT_LIMIT_CONTINUATIONS,
  NEXT_STEP_GUIDANCE,
  turnProducedNoOutput,
  UnsupportedFreshRegenerationError,
  type LLMTurnResult,
} from './manager-turn-outcomes';

export { alwaysPinnedSkills, type LLMTurnResult } from './manager-turn-outcomes';

/** Seams into KoryManager. Every entry is late-bound: the host closures call
 *  `this.<method>` on the manager so own-property test patches keep
 *  intercepting the turn lane, and store getters are read at call time
 *  because the manager's store fields can be swapped after construction. */
export interface ManagerTurnHost {
  /* Late-bound environment reads. */
  contextPaths(): string[] | undefined;
  setProcessing(value: boolean): void;
  isSessionErased(sessionId: string): boolean;

  /* Run claims and lifecycle. */
  requireRunHandle(sessionId: string): ManagerRunHandle;
  assertRunHandleActive(handle: ManagerRunHandle): void;
  consumeBridgeToolEcho?(
    sessionId: string,
    toolName: string,
    toolInput?: string,
    toolOutput?: string,
  ): { emitted: boolean; durationMs?: number };
  tryBeginSessionRun(sessionId: string): boolean;
  endSessionRun(sessionId: string): void;
  hasDurableSessionRun(sessionId: string): boolean;
  recoverStaleAbortedClaim(
    sessionId: string,
    reason: string,
    forceAborted?: boolean,
  ): Promise<boolean>;
  steerUserTurnPastBusy(
    input: SessionTurnCommandInput,
    identity: ReturnType<typeof deriveSessionTurnCommandIdentity>,
    commandAttachments:
      Array<{ type: 'image' | 'file'; data: string; name: string; mimeType?: string }> | undefined,
  ): Promise<{ steeringCommandId: string; userMessageId: string } | 'steered' | false>;
  rejectSessionTurn(admission: SessionTurnAdmission, reason: string): Promise<void>;
  dispatchAdmittedTask(
    admission: SessionTurnAdmission,
    input: AdmittedTaskInput,
  ): Promise<SessionTurnResult>;
  finishRunAndProject(
    handle: ManagerRunHandle,
    outcome: 'complete' | 'fail' | 'cancel',
    reason: string,
    workflowState: 'idle' | 'error',
  ): Promise<void>;
  submitSessionTurn(input: SessionTurnCommandInput): Promise<SessionTurnResult>;

  /* Session settings, routing and models. */
  getActiveSession(sessionId: string): Promise<Session | undefined>;
  settingsForSession(sessionId: string): AgentSettings;
  sessionSettingsRoot(sessionId: string): string;
  hydrateSessionAgentOverrides(
    sessionId: string,
    overrides: SessionAgentOverrides | undefined,
  ): void;
  ensureSessionAgentOverrides(sessionId: string): Promise<void>;
  resolveSessionWorkingDirectory(sessionId: string): Promise<string>;
  workspaceSandboxMode(): WorkspaceSandboxMode;
  resolveEffectiveSessionContextWindow(
    sessionId: string,
    modelId: string,
    providerName: ProviderName,
  ): ReturnType<typeof applyContextWindowOverride>;
  resolveActiveRouting(
    preferredModel?: string,
    domain?: WorkerDomain,
    avoidLegacy?: boolean,
    prompt?: string,
    preferCheap?: boolean,
    workingDirectory?: string,
    sessionId?: string,
  ): { model: string; provider: ProviderName | undefined };
  reprobeAdmissionCandidates(routing: {
    model: string;
    provider?: ProviderName;
  }): Promise<Provider | undefined>;
  getModelConfigurationError(preferredModel?: string): string;
  formatProviderName(provider: string): string;
  getWorkerReasoningLevel(): string;
  resolveSkillCollisionsForTask(
    sessionId: string,
    workingDirectory: string,
    goal: string,
    collisionChoices?: Record<string, 'personal' | 'project'>,
  ): Promise<Record<string, 'personal' | 'project'>>;
  beginManagerFallbackTurn(
    sessionId: string,
  ): { model: string; provider: Provider; reasoningLevel?: string } | undefined;
  tryManagerFallbackHop(
    sessionId: string,
    current: { model: string; provider: string },
    failure: Error,
  ): ManagerFallbackOutcome | undefined;

  /* Events, status and workflow projection. */
  emitWSMessage(sessionId: string, type: string, payload: WSMessage['payload']): void;
  emitError(sessionId: string, error: string): void;
  emitNotification(sessionId: string, type: 'info' | 'warning' | 'success', message: string): void;
  emitThought(sessionId: string, phase: string, thought: string): void;
  emitCompilationWarnings(
    sessionId: string,
    warnings: readonly string[] | undefined,
    provider: string,
    model: string | undefined,
  ): void;
  emitUsageUpdate(
    sessionId: string,
    agentId: string,
    model: string,
    provider: ProviderName,
    tokensIn: number,
    tokensOut: number,
    usageKnown: boolean,
    breakdown?: ContextBreakdown,
    cachedInputTokens?: number,
    estimated?: boolean,
    contextWindowOverride?: number,
    cacheWriteInputTokens?: number,
  ): void;
  setHeartbeatPhase(sessionId: string, phase: AgentStatus): void;
  startHeartbeat(sessionId: string): void;
  stopHeartbeat(sessionId: string): void;
  updateWorkflowState(sessionId: string, state: string): Promise<void>;

  /* History, titles, context budget and persistence. */
  loadHistory(sessionId: string, boundaryMessageId?: string): Promise<InternalMessage[]>;
  generateSessionTitle(
    sessionId: string,
    userMessage: string,
    preferredModel?: string,
    signal?: AbortSignal,
  ): Promise<void>;
  projectMessagesForTargetWindow(input: {
    sessionId: string;
    modelId: string;
    provider: Provider;
    reasoningLevel?: string;
    messages: InternalMessage[];
    abort: AbortController;
    sourceBoundaryMessageId?: string;
  }): Promise<InternalMessage[]>;
  persistCompletedManagerUsage(
    sessionId: string,
    expectedActiveMessageId: string,
    model: string,
    provider: ProviderName,
    tokensIn: number,
    tokensOut: number,
    breakdown?: ContextBreakdown,
    cachedInputTokens?: number,
    estimated?: boolean,
  ): Promise<boolean>;
  scheduleAutoCompaction(
    sessionId: string,
    selectedModel: string,
    reasoningLevel: string | undefined,
    deps?: { sleep?: (ms: number) => Promise<void>; defer?: boolean },
  ): void;
  isSessionRunning(sessionId: string): boolean;
  criticModelChoices(workingDirectory: string): string[];
  supersedeUsageLimitResume(sessionId: string): void;
  takeCriticRequest(
    sessionId: string,
  ): { reason: string; compareGroupId?: string; model?: string } | undefined;
  requestCriticReview(
    sessionId: string,
    workingDirectory: string,
    request: { reason: string; compareGroupId?: string; model?: string },
  ): string | undefined;
  waitForUserInputInternal(
    sessionId: string,
    question: string,
    options: string[],
    opts?: QuestionOptions,
  ): Promise<string>;
  delegateWorkerForCaller(sessionId: string, request: DelegatedWorkerRequest): Promise<string>;
  waitForAsyncChildren(
    sessionId: string,
    input: WaitForAgentsInput & { signal?: AbortSignal },
  ): Promise<string>;
  manageAgentsForSession(sessionId: string, input: Record<string, unknown>): Promise<string>;
  markWorkspaceMutatedThisTurn(sessionId: string): void;
  renameSession(sessionId: string, title: string): Promise<string>;
  setChatMode(sessionId: string, request: ChatModeRequest): Promise<string>;
  truncateToolPreview(value: string | undefined, maxLen?: number): string | undefined;
  buildViewImageMessage(toolResult: {
    name: string;
    output: string;
    isError: boolean;
    images?: Array<{ mimeType: string; data: string }>;
  }): InternalMessage | null;
  toProviderMessages(messages: InternalMessage[], targetProvider?: string): ProviderMessage[];

  /* Critic lane delegates (re-dispatched through the manager). */
  runCriticGate(
    sessionId: string,
    workerMessages: InternalMessage[] | undefined,
    preferredModel?: string,
    task?: string,
    reviewDirectory?: string,
    producerIdentity?: { provider: ProviderName; model: string },
    skillReviewContext?: import('../skill-assignment').SkillReviewContext,
    reviewOptions?: {
      responseOnly?: boolean;
      purpose?: 'worker' | 'goal' | 'image';
      decisionAnnounced?: boolean;
      autoDecisionMade?: boolean;
      criticModel?: string;
      compareGroupId?: string;
    },
  ): Promise<CriticGateResult>;

  /* Turn-lane methods re-dispatched through the manager so own-property test
   * patches stay authoritative inside the extracted service. */
  startSessionTurn(
    input: SessionTurnCommandInput,
    allowRecoveryRetry?: boolean,
  ): Promise<SessionTurnSubmission>;
  executeClaimedTask(
    sessionId: string,
    intentAbort: AbortController,
    input: AdmittedTaskInput,
    admittedHandle?: ManagerRunHandle,
  ): Promise<SessionTurnResult>;
  readSessionTurnResult(
    sessionId: string,
    runId?: string,
    snapshot?: SessionRunSnapshot,
  ): SessionTurnResult;
  processTaskWithClaim(
    sessionId: string,
    userMessage: string,
    preferredModel?: string,
    reasoningLevel?: string,
    attachments?: Array<{ type: string; data: string; name: string; mimeType?: string }>,
    collaborationToolPolicy?: CollaborationToolPolicy,
    responseVariant?: { groupId: string; index: number },
    goalContext?: import('../prompts').TaskContract['goalContext'],
    interactionMode?: 'act' | 'plan',
    fastMode?: boolean,
    speedTier?: string,
    modelParameters?: ModelParameterValues,
    fusion?: FusionSelection,
    inputAlreadyPersisted?: boolean,
    imageInputMode?: ImageInputMode,
    intentAbort?: AbortController,
    regenerationBranch?: RegenerationBranchReservation,
    responseMessageId?: string,
    contextWindow?: number,
  ): Promise<void>;
  handleDirectly(
    sessionId: string,
    userMessage: string,
    reasoningLevel?: string,
    preferredModel?: string,
    attachments?: Array<{ type: string; data: string; name: string; mimeType?: string }>,
    responseVariant?: { groupId: string; index: number },
    interactionMode?: 'act' | 'plan',
    fastMode?: boolean,
    speedTier?: string,
    modelParameters?: ModelParameterValues,
    fusion?: FusionSelection,
    inputAlreadyPersisted?: boolean,
    imageInputMode?: ImageInputMode,
    regenerationBranch?: RegenerationBranchReservation,
    responseMessageId?: string,
    contextWindow?: number,
  ): Promise<void>;
  createRewindCheckpoint(
    sessionId: string,
    provider: string,
    model: string,
    prompt: string,
    messageId: string | undefined,
    tokensIn?: number,
    tokensOut?: number,
    changedFiles?: Array<{ path: string; operation: 'create' | 'edit' | 'delete' }>,
    signal?: AbortSignal,
  ): Promise<void>;
  processManagerTurn(
    sessionId: string,
    modelId: string,
    provider: Provider,
    messages: InternalMessage[],
    ctx: ToolContext,
    signal?: AbortSignal,
    reasoningLevel?: string,
    interactionMode?: 'act' | 'plan',
    fastMode?: boolean,
    speedTier?: string,
    modelParameters?: ModelParameterValues,
    fusion?: FusionSelection,
    providerConversationRevision?: number,
    forceFreshConversation?: boolean,
    shrinkLevelParam?: number,
    imageInputMode?: ImageInputMode,
  ): Promise<LLMTurnResult>;
  streamAgentFileEdit(
    ctx: ToolContext,
    path: string,
    content: string,
    operation: 'create' | 'edit',
    oldStr?: string,
  ): void;
  gateNoteToolCall(
    sessionId: string,
    tc: CompletedToolCall,
    ctx: ToolContext,
  ): Promise<ToolCallOutput | null>;
  archiveToolResult(
    sessionId: string,
    tc: CompletedToolCall,
    toolResult: ToolCallOutput,
    messageId?: string,
  ): Promise<string | undefined>;
  buildManagerToolMessage(
    tc: CompletedToolCall,
    toolResult: ToolCallOutput,
    archiveId: string | undefined,
    turnCount: number,
    outputOverride?: string,
  ): InternalMessage;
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
  applyContextPruning(
    sessionId: string,
    messages: InternalMessage[],
    currentTurn: number,
  ): Promise<void>;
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
  contextSizeLabel(chars: number): string;
  blockedSkillsFor(sessionId: string, runtime?: SessionRuntime): string[];
  persistSkillFeedBlocks(sessionId: string, runtime: SessionRuntime): Promise<void>;
  manageSessionSkillFeeding(sessionId: string, request: Record<string, unknown>): Promise<string>;
  manageSessionContext(input: {
    sessionId: string;
    messages: InternalMessage[];
    request: Record<string, unknown>;
    workingDirectory: string;
    provider?: Provider;
    model: string;
    reasoningLevel?: string;
    signal: AbortSignal;
  }): Promise<string>;
  executeManagerToolCall(
    sessionId: string,
    tc: CompletedToolCall,
    ctx: ToolContext,
  ): Promise<ToolCallOutput>;
  installManagerSessionGetters(
    ctx: ToolContext,
    sessionId: string,
    permissionInteractionMode: 'act' | 'plan',
    directNaturalSandboxed: boolean,
    hostReadOnly: boolean,
  ): void;
}

export interface ManagerTurnServiceDependencies {
  providers: ProviderRegistry;
  tools: ToolRegistry;
  runtimes: SessionRuntimeRegistry;
  /** Async execution provenance for callbacks that must run inside the owning
   *  manager run. */
  runContext: AsyncLocalStorage<ManagerRunHandle>;
  /** The manager's run-controller registry (shared, never copied). */
  runControllerByHandle: WeakMap<ManagerRunHandle, AbortController>;
  /** The manager's single-use admission registry (shared, never copied). */
  turnAdmissions: Map<SessionTurnAdmission, AdmissionRecord>;
  events: EventEmitterService;
  state: SessionStateService;
  runLifecycle: ManagerRunLifecycle;
  processCompletionCoordinator: ProcessCompletionCoordinator;
  workers: WorkerLifecycleService;
  /** The mutable manager identity holder (KORY_IDENTITY), read at call time. */
  managerIdentity(): AgentIdentity;
  /** Stores read at call time because the manager's store fields can be
   *  swapped after construction. */
  sessionStore(): ISessionStore | undefined;
  messageStore(): IMessageStore | undefined;
  taskStore(): ITaskStore | undefined;
  timeTravelService(): TimeTravelService | undefined;
  runCoordinator(): SessionRunCoordinator | undefined;
  host: ManagerTurnHost;
}

export class ManagerTurnService {
  private readonly processDeadlines = new WeakMap<
    AbortSignal,
    { at: number; expire: () => void }
  >();

  constructor(private readonly deps: ManagerTurnServiceDependencies) {}

  // A timer cannot run while synchronous prompt preparation owns the JS thread.
  // Check the same monotonic deadline at provider admission, even before its
  // timer callback gets a chance to execute. Recovery/no-limit turns have no entry.
  private expireProcessDeadline(signal?: AbortSignal): void {
    if (!signal) return;
    const deadline = this.processDeadlines.get(signal);
    if (deadline && performance.now() >= deadline.at) deadline.expire();
  }

  private get host(): ManagerTurnHost {
    return this.deps.host;
  }
  /** Canonical submission boundary for non-HTTP producers. Input persistence,
   * SessionRun admission, stable completion identity, and typed outcome are one
   * contract. Once a command input exists without its response, automatic
   * replay is rejected because provider/tool side effects may have occurred. */
  async startSessionTurn(
    input: SessionTurnCommandInput,
    allowRecoveryRetry = true,
  ): Promise<SessionTurnSubmission> {
    if (!this.deps.messageStore()!)
      throw new Error('Message store unavailable for session turn submission');
    const sourceId = input.sourceCommandId;
    const agentOrigin = input.source === 'agent';
    const queueable =
      input.source === 'user' || (agentOrigin && sourceId.startsWith('agent-chat-'));
    const identity = deriveSessionTurnCommandIdentity({
      sessionId: input.sessionId,
      source: input.source,
      sourceCommandId: sourceId,
    });
    const commandAttachments = input.attachments?.map((attachment) => ({
      type: attachment.type === 'image' ? ('image' as const) : ('file' as const),
      data: attachment.data,
      name: attachment.name,
      mimeType: attachment.mimeType,
    }));
    // Bind every caller-controlled field that can change execution. A stable
    // producer id with a changed model, policy, branch, mode, or attachment is
    // a conflict, not an idempotent retry.
    const inputHash = canonicalSessionTurnInputHash({
      version: 1,
      action: input.action,
      ...(input.steerNow && !input.action ? { steerNow: true } : {}),
      expectedRunId: agentOrigin ? undefined : input.expectedRunId,
      userMessage: input.userMessage,
      preferredModel: input.preferredModel ?? null,
      reasoningLevel: input.reasoningLevel ?? null,
      contextWindow: input.contextWindow ?? null,
      attachments: (input.attachments ?? []).map((attachment) => ({
        type: attachment.type,
        data: attachment.data,
        name: attachment.name,
        mimeType: attachment.mimeType ?? null,
      })),
      collaborationToolPolicy: input.collaborationToolPolicy ?? null,
      responseVariant: input.responseVariant ?? null,
      goalContext: input.goalContext ?? null,
      interactionMode: input.interactionMode ?? null,
      fastMode: input.fastMode ?? null,
      // undefined stays OUT of the canonical JSON — a command persisted before
      // speedTier/modelParameters existed must hash identically so its
      // idempotent retry still replays instead of double-executing.
      speedTier: input.speedTier,
      modelParameters: input.modelParameters,
      fusion: input.fusion,
      ...(input.accountId ? { accountId: input.accountId } : {}),
      imageInputMode: input.imageInputMode ?? 'reject',
      regenerationBranch: input.regenerationBranch ?? null,
      // Absent for ordinary turns, so their canonical hash (and idempotent
      // replay) is unchanged. A continuation binds its own identity.
      ...(input.hostContinuation ? { hostContinuation: input.hostContinuation } : {}),
    });
    // A host continuation's transcript row is a system marker; every other turn
    // persists the user's own row.
    const commandRole: StoredMessage['role'] = input.hostContinuation ? 'system' : 'user';
    const commandContent = input.hostContinuation
      ? continuationMarkerText(
          input.hostContinuation.kind === 'restart_resume' ? 'restart' : 'usage_limit',
        )
      : input.userMessage;
    const matchesCommandUser = (message: StoredMessage | undefined): boolean => {
      if (!message || message.role !== commandRole || message.content !== commandContent)
        return false;
      const stored = message.attachments ?? [];
      const expected = commandAttachments ?? [];
      return (
        stored.length === expected.length &&
        stored.every(
          (attachment, index) =>
            attachment.type === expected[index]?.type &&
            attachment.data === expected[index]?.data &&
            attachment.name === expected[index]?.name &&
            (!expected[index]?.mimeType || attachment.mimeType === expected[index]?.mimeType),
        )
      );
    };
    const receiptSubmission = async (
      command: SessionTurnCommandRecord,
    ): Promise<{ result: SessionTurnResult; replay: SessionTurnReplay }> => {
      if (command.inputHash !== inputHash) {
        throw new ConflictError(
          'The producer command id is already bound to a different execution payload.',
        );
      }
      const [existingUser, existingResponse] = await Promise.all([
        this.deps.messageStore()!.getById(input.sessionId, command.userMessageId),
        this.deps.messageStore()!.getById(input.sessionId, command.responseMessageId),
      ]);
      if (command.status === 'completed') {
        if (!matchesCommandUser(existingUser) || existingResponse?.role !== 'assistant') {
          return {
            result: {
              sessionId: input.sessionId,
              runId: command.runId,
              status: 'failed',
              phase: 'error',
              reason: 'command_completion_projection_missing_or_corrupt',
            },
            replay: 'terminal',
          };
        }
        return {
          result: {
            sessionId: input.sessionId,
            runId: command.runId,
            status: 'completed',
            phase: 'done',
            reason: command.terminalReason,
          },
          replay: 'completed',
        };
      }
      if (command.status === 'failed' || command.status === 'cancelled') {
        return {
          result: {
            sessionId: input.sessionId,
            runId: command.runId,
            status: command.status,
            phase: command.status === 'cancelled' ? 'cancelled' : 'error',
            reason: command.terminalReason,
          },
          replay: 'terminal',
        };
      }
      const current = this.deps.runCoordinator()?.get(input.sessionId);
      if (!current || current.runId !== command.runId) {
        return {
          result: {
            sessionId: input.sessionId,
            runId: command.runId,
            status: 'failed',
            phase: 'error',
            reason: 'command_execution_was_interrupted; explicit retry required',
          },
          replay: 'interrupted',
        };
      }
      return {
        result: {
          sessionId: input.sessionId,
          runId: command.runId,
          status: command.status === 'waiting' ? 'waiting' : 'rejected',
          phase: current.phase,
          reason:
            command.status === 'waiting'
              ? current.terminalReason
              : 'command_execution_is_already_active',
        },
        replay: 'in_flight',
      };
    };

    const replaySubmission = async (
      command: SessionTurnCommandRecord,
    ): Promise<SessionTurnSubmission> => {
      const receipt = await receiptSubmission(command);
      return {
        accepted: false,
        result: receipt.result,
        userMessageId: command.userMessageId,
        replay: receipt.replay,
      };
    };
    // A pending send owns a command ID before it has a transcript row. Keep
    // the original fingerprint across edits so a network retry cannot undo one.
    if (queueable && !input.fromQueue && !input.inputAlreadyPersisted) {
      const agentId = this.deps.managerIdentity().id;
      const id = `${agentOrigin ? 'agentsteer' : 'usrsteer'}_${input.sessionId}_${sourceId}`;
      const row = await agentSteeringStore.getById(id);
      if (row) {
        agentSteeringStore.verify(id, input.sessionId, agentId, inputHash);
        if (row.status === 'cancelled' || row.status === 'failed')
          throw new ConflictError(
            'This command has already ended. Send a new message to try again.',
          );
        if (
          row.status !== 'completed' ||
          row.delivery === 'delivered' ||
          row.content !== input.userMessage
        )
          return {
            accepted: 'queued',
            sessionId: input.sessionId,
            steeringCommandId: id,
            userMessageId: identity.userMessageId,
            replayed: true,
          };
      }
      input = { ...input, queueHash: inputHash };
    }
    const existingCommand = this.deps.runCoordinator()?.getSessionTurnCommand(identity.commandKey);
    // A command that failed before its input was persisted had no side effect.
    // The same canonical input may reclaim that receipt; anything else replays it.
    const reclaimInputNotPersisted =
      !!existingCommand &&
      existingCommand.inputHash === inputHash &&
      isSessionTurnInputNotPersistedFailure(existingCommand) &&
      !(await this.deps.messageStore()!.getById(input.sessionId, existingCommand.userMessageId));
    if (existingCommand && !reclaimInputNotPersisted) return replaySubmission(existingCommand);
    if (agentOrigin && !existingCommand) {
      const legacySource = sourceId.startsWith('agent-chat-')
        ? 'user'
        : sourceId.startsWith('agent-msg-')
          ? 'internal'
          : undefined;
      if (legacySource) {
        const legacy = deriveSessionTurnCommandIdentity({
          sessionId: input.sessionId,
          source: legacySource,
          sourceCommandId: sourceId,
        });
        const old = this.deps.runCoordinator()?.getSessionTurnCommand(legacy.commandKey);
        const oldProjection = await this.deps
          .messageStore()!
          .getById(input.sessionId, legacy.userMessageId);
        const oldQueue =
          legacySource === 'user'
            ? await agentSteeringStore.getById(`usrsteer_${input.sessionId}_${sourceId}`)
            : undefined;
        if (old || oldProjection || oldQueue)
          return {
            accepted: false,
            result: {
              sessionId: input.sessionId,
              runId: old?.runId ?? '',
              phase: 'error',
              status: 'rejected',
              reason: 'legacy_agent_message_already_recorded; explicit new message required',
            },
          };
      }
    }
    // The user moved on: a retry still waiting on an old usage limit must not
    // start later on the old route.
    if (input.source === 'user') this.host.supersedeUsageLimitResume(input.sessionId);

    // Databases upgraded from the pre-ledger build may contain deterministic
    // message projections without a terminal witness. Never infer completion
    // from those rows; doing so turns cancelled partial output into success.
    const [legacyUser, legacyResponse] = await Promise.all([
      this.deps.messageStore()!.getById(input.sessionId, identity.userMessageId),
      this.deps.messageStore()!.getById(input.sessionId, identity.responseMessageId),
    ]);
    if (legacyUser || legacyResponse) {
      // A queued steer persists its user message before the command exists.
      // Its replayed admission must see that row as its own parked input, not
      // as a corrupt legacy projection — the content match still has to hold.
      const ownPrePersistedInput =
        input.inputAlreadyPersisted === true &&
        !!legacyUser &&
        !legacyResponse &&
        matchesCommandUser(legacyUser);
      if (!ownPrePersistedInput) {
        if (
          !matchesCommandUser(legacyUser) ||
          (legacyResponse && legacyResponse.role !== 'assistant')
        ) {
          throw new ConflictError(
            'The producer command id is already bound to different durable input or output.',
          );
        }
        return {
          accepted: false,
          result: {
            sessionId: input.sessionId,
            runId: '',
            status: 'failed',
            phase: 'error',
            reason: 'legacy_command_has_no_terminal_receipt; explicit retry required',
          },
        };
      }
    }

    const reason: SessionTurnReason =
      input.source === 'goal'
        ? 'goal_turn'
        : input.source === 'collaboration'
          ? 'collaboration_turn'
          : input.source === 'user'
            ? 'user_turn'
            : 'internal_turn';
    // A question or background process can own a durable wait without a
    // local stack. Automatic queue admission must never recover it as orphaned.
    const waiting = this.deps.runCoordinator()?.get(input.sessionId)?.status === 'waiting';
    if (
      queueable &&
      input.fromQueue &&
      (waiting || !agentSteeringStore.canDispatch(input.fromQueue))
    ) {
      return {
        accepted: 'queued',
        sessionId: input.sessionId,
        steeringCommandId: input.fromQueue,
        userMessageId: identity.userMessageId,
      };
    }
    const managerId = this.deps.managerIdentity().id;
    const mustPark =
      queueable &&
      !input.fromQueue &&
      (waiting ||
        ((input.action === 'queue' || agentOrigin) &&
          agentSteeringStore.state(input.sessionId, managerId).paused) ||
        agentSteeringStore.hasPendingDispatch(input.sessionId, managerId));
    // A chat Stop can land during the ledger/projection reads, before there
    // is a local controller for cancelSessionWorkers to abort.
    if (input.source === 'goal' && input.admissionSignal?.aborted) {
      return {
        accepted: false,
        result: {
          sessionId: input.sessionId,
          runId: '',
          status: 'cancelled',
          phase: 'cancelled',
          reason: 'cancelled_by_user',
        },
      };
    }
    if (mustPark || !this.host.tryBeginSessionRun(input.sessionId)) {
      if (allowRecoveryRetry) {
        if (
          !agentOrigin &&
          (await this.host.recoverStaleAbortedClaim(input.sessionId, 'stale_aborted_run_recovered'))
        ) {
          return this.host.startSessionTurn(input, false);
        }
        // A drain that loses admission must release its own claim. Sending it
        // through native steering here would re-target an unrelated turn.
        if (input.fromQueue)
          return {
            accepted: 'queued',
            sessionId: input.sessionId,
            steeringCommandId: input.fromQueue,
            userMessageId: identity.userMessageId,
          };
        const steer = await this.host.steerUserTurnPastBusy(input, identity, commandAttachments);
        if (steer === 'steered') {
          return this.host.startSessionTurn(input, false);
        }
        if (steer !== false) {
          return {
            accepted: 'queued',
            sessionId: input.sessionId,
            ...('replayed' in steer && steer.replayed ? { replayed: true } : {}),
            steeringCommandId: steer.steeringCommandId,
            userMessageId: steer.userMessageId,
          };
        }
      }
      return {
        accepted: false,
        result: {
          sessionId: input.sessionId,
          runId: '',
          status: 'rejected',
          phase: this.deps.runCoordinator()?.get(input.sessionId)?.phase ?? 'idle',
          reason: 'session_busy',
        },
      };
    }
    if (!this.deps.runCoordinator()!) {
      this.host.endSessionRun(input.sessionId);
      throw new Error('Session turn command ledger is unavailable');
    }
    const controller = new AbortController();
    this.deps.runtimes.get(input.sessionId).abort = controller;
    let handle: ManagerRunHandle | null = null;
    let admission: SessionTurnAdmission | null = null;
    let command: SessionTurnCommandRecord | null = null;
    let orphanedRunDetected = false;
    try {
      const activeSession = await this.host.getActiveSession(input.sessionId);
      if (this.deps.sessionStore()! && !activeSession) {
        throw new Error('Recover this archived chat before starting new work.');
      }
      if (agentOrigin) {
        const selection = recipientComposerSelection(activeSession);
        if (!selection)
          throw new Error(
            'Choose a model in the receiving chat before starting an agent message turn.',
          );
        input = {
          ...input,
          preferredModel: undefined,
          recipientSelection: selection,
          accountId: selection.accountId,
          reasoningLevel: selection.reasoningLevel,
          contextWindow: selection.contextWindow,
          interactionMode: activeSession?.interactionMode,
          fastMode: selection.fastMode,
          speedTier: selection.speedTier ?? undefined,
          modelParameters: selection.modelParameters,
          fusion: selection.fusion,
          userAuthored: undefined,
        };
      }
      // Stop can close the queue while the session lookup is pending.
      if (
        queueable &&
        input.fromQueue &&
        (controller.signal.aborted || !agentSteeringStore.canDispatch(input.fromQueue))
      ) {
        return {
          accepted: 'queued',
          sessionId: input.sessionId,
          steeringCommandId: input.fromQueue,
          userMessageId: identity.userMessageId,
        };
      }
      const begun = await this.deps.runLifecycle.beginCommand({
        sessionId: input.sessionId,
        source: input.source,
        sourceCommandId: sourceId,
        inputHash,
        preferredModel: input.preferredModel,
        resumeOptions: {
          accountId: input.accountId || undefined,
          reasoningLevel: input.reasoningLevel,
          contextWindow: input.contextWindow,
          interactionMode: input.interactionMode,
          fastMode: input.fastMode,
          speedTier: input.speedTier,
          modelParameters: input.modelParameters,
          fusion: input.fusion,
          imageInputMode: input.imageInputMode,
          collaborationToolPolicy: input.collaborationToolPolicy,
          linkedGrantId: captureLinkedTurnGrant(input.sessionId),
        },
        reason,
        activeAgentIds: ['kory-manager'],
        reclaimInputNotPersisted,
      });
      command = begun.command;
      if (begun.disposition === 'existing') {
        return await replaySubmission(begun.command);
      }
      handle = begun.handle;
      this.deps.runControllerByHandle.set(handle, controller);
      if (controller.signal.aborted) {
        await this.deps.runLifecycle.finish(handle, 'cancel', 'cancelled_during_admission');
        return await replaySubmission(
          this.deps.runCoordinator()!.getSessionTurnCommand(command.commandKey) ?? command,
        );
      }
      admission = Object.freeze({
        sessionId: input.sessionId,
        runId: handle.runId,
        signal: controller.signal,
      });
      this.deps.turnAdmissions.set(admission, { controller, handle });
    } catch (error) {
      if (handle && !admission) {
        await this.deps.runLifecycle
          .finish(
            handle,
            controller.signal.aborted ? 'cancel' : 'fail',
            controller.signal.aborted ? 'cancelled_during_admission' : 'command_admission_failed',
          )
          .catch(() => undefined);
      }
      if (error instanceof SessionTurnCommandConflictError) {
        throw new ConflictError(error.message);
      }
      if (error instanceof SessionRunTransitionError && error.code === 'RUN_ALREADY_ACTIVE') {
        // A durable run can outlive its process-local owner after a restart or
        // an interrupted provider failure — the same orphan contract
        // reserveSessionTurn already honors. This manager holds the only local
        // claim, so the durable run is dead weight rather than active work:
        // terminalize it below and retry the admission once instead of locking
        // the chat out behind a stale "already has active work" conflict.
        orphanedRunDetected =
          allowRecoveryRetry &&
          !(this.deps.runtimes.peek(input.sessionId)?.mutationBarrier === true) &&
          this.deps.runtimes.peek(input.sessionId)?.abort === controller &&
          !(this.deps.runtimes.peek(input.sessionId)?.compacting !== undefined) &&
          !this.deps.workers.hasSessionWorkers(input.sessionId) &&
          this.host.hasDurableSessionRun(input.sessionId);
        if (!orphanedRunDetected) {
          return {
            accepted: false,
            result: {
              sessionId: input.sessionId,
              runId: '',
              status: 'rejected',
              phase: this.deps.runCoordinator()!.get(input.sessionId)?.phase ?? 'idle',
              reason: 'session_busy',
            },
          };
        }
      } else {
        throw error;
      }
    } finally {
      if (!admission) {
        if (this.deps.runtimes.peek(input.sessionId)?.abort === controller) {
          {
            const r = this.deps.runtimes.peek(input.sessionId);
            if (r) r.abort = undefined;
          }
          this.host.endSessionRun(input.sessionId);
        }
      }
    }

    if (orphanedRunDetected) {
      await this.deps.runLifecycle.failCurrent(input.sessionId, 'orphaned_active_run_recovered');
      return this.host.startSessionTurn(input, false);
    }

    if (!command || !admission) throw new Error('Session turn command admission was not created');
    try {
      const inserted = await this.deps.messageStore()!.addIdempotent(input.sessionId, {
        id: command.userMessageId,
        sessionId: input.sessionId,
        role: commandRole,
        content: commandContent,
        attachments: commandAttachments,
        createdAt: Date.now(),
      });
      // A queued steer persisted its message before admission existed;
      // 'existing' is then the command's own parked input, verified byte-for-
      // byte by addIdempotent, not a conflicting projection.
      if (inserted !== 'inserted' && input.inputAlreadyPersisted !== true) {
        await this.host.rejectSessionTurn(admission, 'command_input_was_already_persisted');
        return {
          accepted: false,
          result: {
            sessionId: input.sessionId,
            runId: admission.runId,
            status: 'failed',
            phase: 'error',
            reason: 'command_execution_was_interrupted; explicit retry required',
          },
        };
      }
    } catch (error) {
      await this.host.rejectSessionTurn(admission, SESSION_TURN_INPUT_NOT_PERSISTED_REASON);
      throw error;
    }
    // Only a newly admitted user request resets the one-followup budget.
    // Replays, pending sends and host reminders do not start a new budget.
    if (input.source === 'user')
      this.deps.runtimes.get(input.sessionId).autoContinuationIssued = false;
    if (input.source === 'user' && input.fromQueue && input.userAuthored) {
      await captureDeliveredMemory(
        input.sessionId,
        input.sourceCommandId,
        input.userMessage,
        (id) => this.host.resolveSessionWorkingDirectory(id),
        (notices) => this.host.emitWSMessage(input.sessionId, 'memory.notice', { notices }),
      );
    }
    // A continuation's instruction is not in the transcript (its marker row is),
    // so the provider turn appends it as an input-only message, the same way an
    // internal turn that persisted nothing does.
    const completion = this.host.dispatchAdmittedTask(admission, {
      ...input,
      inputAlreadyPersisted: input.hostContinuation ? false : true,
      responseMessageId: command.responseMessageId,
    });
    return {
      accepted: true,
      sessionId: input.sessionId,
      runId: admission.runId,
      userMessageId: command.userMessageId,
      completion,
    };
  }
  async executeClaimedTask(
    sessionId: string,
    intentAbort: AbortController,
    input: AdmittedTaskInput,
    admittedHandle?: ManagerRunHandle,
  ): Promise<SessionTurnResult> {
    let handle = admittedHandle;
    let settleTerminal: ReturnType<ManagerRunLifecycle['deferTerminal']> | undefined;
    let settledSnapshot: SessionRunSnapshot | undefined;
    try {
      if (!handle) {
        if (this.deps.sessionStore()! && !(await this.host.getActiveSession(sessionId))) {
          throw new Error('Recover this archived chat before starting new work.');
        }
        handle = await this.deps.runLifecycle.begin(
          sessionId,
          input.goalContext ? 'goal_turn' : 'user_turn',
        );
        this.deps.runControllerByHandle.set(handle, intentAbort);
      }
      settleTerminal = this.deps.runLifecycle.deferTerminal(handle);
      this.deps.runtimes.get(sessionId).selectedAccountId = input.accountId;
      this.deps.runtimes.get(sessionId).recipientSelection = input.recipientSelection;
      await this.deps.runContext.run(handle, () =>
        this.host.processTaskWithClaim(
          sessionId,
          input.userMessage,
          input.preferredModel,
          input.reasoningLevel,
          input.attachments,
          input.collaborationToolPolicy,
          input.responseVariant,
          input.goalContext,
          input.interactionMode,
          input.fastMode,
          input.speedTier,
          input.modelParameters,
          input.fusion,
          input.inputAlreadyPersisted,
          input.imageInputMode ?? 'reject',
          intentAbort,
          input.regenerationBranch,
          input.responseMessageId,
          input.contextWindow,
        ),
      );
    } catch (error) {
      const aborted = intentAbort.signal.aborted;
      const steered = isSteeredByUserAbort(intentAbort.signal);
      // Ownership loss means a newer run already owns this session; a
      // superseded stack may neither publish a terminal decision nor surface
      // its rejection as a user-facing failure.
      const superseded =
        error instanceof TurnOwnershipLostError ||
        this.deps.runtimes.peek(sessionId)?.abort !== intentAbort;
      if (!superseded) {
        this.host.stopHeartbeat(sessionId);
        this.host.setProcessing(false);
      }
      let terminalError: unknown;
      try {
        if (handle && !superseded) {
          await this.host.finishRunAndProject(
            handle,
            aborted ? 'cancel' : 'fail',
            aborted
              ? steered
                ? 'steered_by_user'
                : 'cancelled_by_user'
              : error instanceof Error
                ? error.message
                : String(error),
            aborted ? 'idle' : 'error',
          );
        }
      } catch (finishError) {
        terminalError = finishError;
      }
      if (superseded) {
        koryLog.info({ sessionId }, 'Manager turn superseded by a newer session run');
      } else if (aborted) {
        if (!steered) {
          this.host.emitWSMessage(sessionId, 'system.info', { message: 'Stopped by user.' });
        }
      } else {
        koryLog.error({ sessionId, error }, 'Manager run failed before provider execution');
        this.host.emitError(sessionId, error instanceof Error ? error.message : String(error));
      }
      if (terminalError) throw terminalError;
    } finally {
      if (this.deps.runtimes.peek(sessionId)?.abort === intentAbort) {
        {
          const r = this.deps.runtimes.peek(sessionId);
          if (r) r.abort = undefined;
        }
        this.host.endSessionRun(sessionId);
      }
      // Nothing owned by this turn may mutate session state after publication:
      // a client can reserve the next turn as soon as its terminal is visible.
      settledSnapshot = await settleTerminal?.();
    }
    return this.host.readSessionTurnResult(sessionId, handle?.runId, settledSnapshot);
  }

  readSessionTurnResult(
    sessionId: string,
    runId?: string,
    snapshot = this.deps.runCoordinator()?.get(sessionId),
  ): SessionTurnResult {
    if (!runId || !snapshot || snapshot.runId !== runId) {
      return {
        sessionId,
        runId: runId ?? '',
        status: 'unknown',
        phase: snapshot?.phase ?? 'idle',
        reason: snapshot?.terminalReason ?? null,
      };
    }
    const status: SessionTurnResult['status'] =
      snapshot.status === 'waiting'
        ? 'waiting'
        : snapshot.phase === 'done'
          ? 'completed'
          : snapshot.phase === 'cancelled'
            ? 'cancelled'
            : snapshot.phase === 'error'
              ? 'failed'
              : 'unknown';
    return {
      sessionId,
      runId,
      status,
      phase: snapshot.phase,
      reason: snapshot.terminalReason,
    };
  }

  async processTaskWithClaim(
    sessionId: string,
    userMessage: string,
    preferredModel?: string,
    reasoningLevel?: string,
    attachments?: Array<{ type: string; data: string; name: string; mimeType?: string }>,
    collaborationToolPolicy?: CollaborationToolPolicy,
    responseVariant?: { groupId: string; index: number },
    goalContext?: import('../prompts').TaskContract['goalContext'],
    interactionMode?: 'act' | 'plan',
    fastMode?: boolean,
    speedTier?: string,
    modelParameters?: ModelParameterValues,
    fusion?: FusionSelection,
    inputAlreadyPersisted = false,
    imageInputMode: ImageInputMode = 'reject',
    intentAbort?: AbortController,
    regenerationBranch?: RegenerationBranchReservation,
    responseMessageId?: string,
    contextWindow?: number,
  ): Promise<void> {
    if (!intentAbort) throw new Error('Session execution is missing its abort controller');
    const handle = this.host.requireRunHandle(sessionId);
    this.deps.processCompletionCoordinator.resumeSession(sessionId);
    const session = await this.host.getActiveSession(sessionId);
    if (this.deps.sessionStore()! && !session) {
      throw new Error('Recover this archived chat before starting new work.');
    }
    this.host.assertRunHandleActive(handle);
    interactionMode = interactionMode ?? session?.interactionMode ?? 'act';
    // Re-read this chat's approval preset, agent mode, and critic toggle from
    // the durable row so a restart (or a second window) enforces the same
    // per-chat posture the composer is showing.
    this.host.hydrateSessionAgentOverrides(sessionId, session?.agentOverrides);
    this.host.setProcessing(true);
    this.host.startHeartbeat(sessionId);
    this.host.setHeartbeatPhase(sessionId, 'analyzing');
    this.host.emitWSMessage(sessionId, 'agent.status', {
      agentId: this.deps.managerIdentity().id,
      status: 'analyzing',
      detail: 'Preparing the request',
    });
    this.deps.state.clearChanges(sessionId);
    userMessage = sanitizeForPrompt(userMessage);

    const sessionRoot = await this.host.resolveSessionWorkingDirectory(sessionId);
    this.host.assertRunHandleActive(handle);
    const workflowSettings = loadAgentSettings(sessionRoot);
    if (interactionMode === 'plan') {
      const planNote = await ensurePlanNote(sessionId, userMessage, sessionRoot);
      await this.deps.sessionStore()?.update(sessionId, { planNoteId: planNote.id });
    }
    const configuredCollisionChoices = workflowSettings.skillCollisionChoices ?? {};
    if (goalContext) this.deps.runtimes.get(sessionId).goalContext = goalContext;

    await this.host.resolveSkillCollisionsForTask(
      sessionId,
      await this.host.resolveSessionWorkingDirectory(sessionId),
      userMessage,
      configuredCollisionChoices,
    );
    this.host.assertRunHandleActive(handle);

    // Resolve provider once before the workflow can ask for user input. The
    // result is consumed by handleDirectly below, avoiding a second provider
    // lookup and any CLI capability probe on the same turn.
    const preflight = await this.resolveManagerProvider(
      sessionId,
      preferredModel,
      userMessage,
      sessionRoot,
    );
    const { routing, provider } = preflight;
    this.host.assertRunHandleActive(handle);
    if (!provider) {
      await this.host.updateWorkflowState(sessionId, 'idle');
      this.host.emitError(
        sessionId,
        this.host.getModelConfigurationError(
          routing.provider ? `${routing.provider}:${routing.model}` : preferredModel,
        ),
      );
      {
        const r = this.deps.runtimes.peek(sessionId);
        if (r) r.skillCollisionChoices = undefined;
      }
      {
        const r = this.deps.runtimes.peek(sessionId);
        if (r) r.goalContext = undefined;
      }
      this.host.stopHeartbeat(sessionId);
      this.host.setProcessing(false);
      this.deps.processCompletionCoordinator.notifySessionIdle(sessionId);
      await this.deps.runLifecycle.finish(handle, 'fail', 'provider_unavailable');
      return;
    }

    // This is the final local preflight before any paid provider stream. It
    // evaluates only recorded spend, never an invented projected cost.
    const spendGate = await checkAndEnforceCaps(sessionId);
    if (spendGate.reason && spendGate.canProceed) {
      this.host.emitWSMessage(sessionId, 'system.info', {
        message: `Spend limit warning: ${spendGate.reason}`,
      });
    }
    if (!spendGate.canProceed) {
      await this.host.updateWorkflowState(sessionId, spendGate.paused ? 'paused' : 'idle');
      this.host.emitError(
        sessionId,
        spendGate.reason ?? 'A configured spend limit blocked this request.',
      );
      {
        const r = this.deps.runtimes.peek(sessionId);
        if (r) r.skillCollisionChoices = undefined;
      }
      {
        const r = this.deps.runtimes.peek(sessionId);
        if (r) r.goalContext = undefined;
      }
      this.host.stopHeartbeat(sessionId);
      this.host.setProcessing(false);
      this.deps.processCompletionCoordinator.notifySessionIdle(sessionId);
      await this.deps.runLifecycle.finish(handle, 'fail', 'spend_policy_blocked');
      return;
    }
    this.deps.runtimes.get(sessionId).providerPreflight = { ...preflight, provider };

    // Broadcast the user message to relay guests
    if (!this.deps.runtimes.peek(sessionId)?.recipientSelection)
      collaborationManager.broadcastEvent({ type: 'chat', from: 'human', content: userMessage });

    await this.host.updateWorkflowState(sessionId, 'analyzing');
    if (collaborationToolPolicy) setCollaborationToolPolicy(sessionId, collaborationToolPolicy);
    try {
      koryLog.debug({ sessionId }, 'Calling handleDirectly');
      this.host.emitThought(sessionId, 'analyzing', `Preparing provider request...`);

      // Off unless a limit is configured (see AGENT.PROCESS_TASK_TIMEOUT_MS).
      const timeoutMs = AGENT.PROCESS_TASK_TIMEOUT_MS;
      const TIMEOUT_MIN = timeoutMs / 60_000;
      let expired = false;
      const expireTurn = () => {
        if (expired) return;
        expired = true;
        // Abort any active LLM stream
        if (!intentAbort.signal.aborted) {
          intentAbort.abort(
            new DOMException(`Process task timed out after ${TIMEOUT_MIN} minutes`, 'TimeoutError'),
          );
        }
        // Resolve only this owner's pending input; a superseding turn may
        // already be waiting on its own question.
        if (this.deps.runtimes.peek(sessionId)?.abort === intentAbort) {
          this.deps.state.resolveUserInput(sessionId, '__timeout__');
        }
      };
      if (timeoutMs > 0) {
        this.processDeadlines.set(intentAbort.signal, {
          at: performance.now() + timeoutMs,
          expire: expireTurn,
        });
      }
      const processTimeout = timeoutMs > 0 ? setTimeout(expireTurn, timeoutMs) : undefined;

      try {
        await this.host.handleDirectly(
          sessionId,
          userMessage,
          reasoningLevel,
          preferredModel,
          attachments,
          responseVariant,
          interactionMode,
          fastMode,
          speedTier,
          modelParameters,
          fusion,
          inputAlreadyPersisted,
          imageInputMode,
          regenerationBranch,
          responseMessageId,
          contextWindow,
        );
      } finally {
        clearTimeout(processTimeout);
        this.processDeadlines.delete(intentAbort.signal);
      }

      koryLog.debug({ sessionId }, 'handleDirectly completed');

      if (this.deps.runtimes.peek(sessionId)?.abort === intentAbort) {
        await this.host.updateWorkflowState(sessionId, 'idle');
      }
      // File edits are applied directly; no pending change review is published.
    } catch (err) {
      const ownsSession = this.deps.runtimes.peek(sessionId)?.abort === intentAbort;
      // A superseded turn no longer owns the session: rethrow TurnOwnershipLostError
      // so executeClaimedTask drops it silently without clobbering the newer run or
      // surfacing a false user-facing error.
      if (err instanceof TurnOwnershipLostError || !ownsSession) {
        throw err instanceof TurnOwnershipLostError ? err : new TurnOwnershipLostError();
      }
      const errDetail =
        err instanceof Error
          ? { message: err.message, name: err.name, stack: err.stack, cause: err.cause }
          : { raw: String(err), typeof: typeof err };
      const aborted =
        (this.deps.runtimes.peek(sessionId)?.abort?.signal.aborted ?? false) ||
        (err instanceof DOMException && err.name === 'AbortError');
      if (aborted) {
        // A user/agent stop is not a failure. Record a cancel, not a Kory error.
        koryLog.debug({ sessionId, errDetail }, 'Manager run stopped by user');
        this.host.stopHeartbeat(sessionId);
        await this.host.updateWorkflowState(sessionId, 'idle');
        const limit = this.deps.runtimes.peek(sessionId)?.abort?.signal;
        const timedOut = !!limit && isTurnTimeLimit(limit);
        const steered = !!limit && isSteeredByUserAbort(limit);
        await this.deps.runLifecycle.finish(
          handle,
          'cancel',
          steered ? 'steered_by_user' : timedOut ? 'turn_time_limit' : 'cancelled_by_user',
        );
        if (!steered) {
          this.host.emitWSMessage(sessionId, 'system.info', {
            message: timedOut ? 'Stopped: this turn reached its time limit.' : 'Stopped by user.',
          });
        }
      } else {
        koryLog.error({ sessionId, err, errDetail }, 'Error in processTask');
        // Stop the heartbeat before emitting the error — the run is over.
        this.host.stopHeartbeat(sessionId);
        await this.host.updateWorkflowState(sessionId, 'error');
        await this.deps.runLifecycle.finish(
          handle,
          'fail',
          err instanceof Error ? err.message : String(err),
        );
        if (err instanceof UnsupportedFreshRegenerationError) {
          this.host.emitNotification(
            sessionId,
            'warning',
            `${this.host.formatProviderName(err.providerName)} does not support fresh regeneration yet. Choose another provider or start a new chat.`,
          );
        } else {
          this.host.emitError(sessionId, err instanceof Error ? err.message : String(err));
        }
      }
    } finally {
      if (this.deps.runtimes.peek(sessionId)?.abort === intentAbort) {
        {
          const r = this.deps.runtimes.peek(sessionId);
          if (r) r.providerPreflight = undefined;
        }
        if (collaborationToolPolicy) clearCollaborationToolPolicy(sessionId);
        {
          const r = this.deps.runtimes.peek(sessionId);
          if (r) r.skillCollisionChoices = undefined;
        }
        {
          const r = this.deps.runtimes.peek(sessionId);
          if (r) r.goalContext = undefined;
        }
        this.host.stopHeartbeat(sessionId);
        this.host.setProcessing(false);
      }
    }
  }

  /** Admission and direct recovery must make the same choice. Resolve a saved
   * control before Auto, so an unavailable control cannot inherit an Auto route. */
  private async resolveManagerProvider(
    sessionId: string,
    preferredModel: string | undefined,
    userMessage: string,
    workingDirectory: string,
  ) {
    await this.host.ensureSessionAgentOverrides(sessionId);
    const runtime = this.deps.runtimes.get(sessionId);
    const recipient = runtime.recipientSelection;
    if (recipient) {
      const sticky = this.host.beginManagerFallbackTurn(sessionId);
      let routing = sticky
        ? { model: sticky.model, provider: sticky.provider.name as ProviderName }
        : { model: recipient.model, provider: recipient.provider };
      let provider =
        sticky?.provider ??
        this.deps.providers.resolveExactProvider(routing.model, routing.provider);
      if (!provider) {
        const candidate = this.deps.providers.get(routing.provider);
        if (candidate?.refreshAvailability && !candidate.isAvailable())
          await candidate.refreshAvailability();
        provider = this.deps.providers.resolveExactProvider(routing.model, routing.provider);
      }
      let reasoningLevel = sticky?.reasoningLevel ?? recipient.reasoningLevel;
      if (!provider) {
        const fallback = this.host.tryManagerFallbackHop(
          sessionId,
          routing,
          new Error('Receiving provider unavailable'),
        );
        if (fallback?.kind === 'hop') {
          routing = { model: fallback.model, provider: fallback.provider.name };
          provider = fallback.provider;
          reasoningLevel = fallback.reasoningLevel ?? reasoningLevel;
        }
      }
      return { routing, provider, reasoningLevel, controlledSteps: undefined };
    }
    const pinned = !!preferredModel && preferredModel !== 'auto';
    const control = pinned
      ? undefined
      : runtime.managerControls.get(this.deps.managerIdentity().id);
    const routing = control
      ? { model: control.model, provider: control.provider }
      : this.host.resolveActiveRouting(
          preferredModel,
          'general',
          true,
          userMessage,
          undefined,
          workingDirectory,
          sessionId,
        );
    // A cached availability probe may be stale. Re-probe this route once.
    const provider =
      (await this.deps.providers.resolveProvider(routing.model, routing.provider)) ??
      (await this.host.reprobeAdmissionCandidates(routing));
    const controlledSteps = control ? normalizeFallbackStepsInput(control.fallbacks) : undefined;
    if (!provider && control && controlledSteps && !runtime.selectedAccountId) {
      for (const [index, step] of controlledSteps.entries()) {
        const backup = await this.deps.providers.resolveProvider(
          step.model,
          (step.provider || undefined) as ProviderName | undefined,
        );
        if (!backup) continue;
        this.host.emitWSMessage(sessionId, 'system.info', {
          message: `Manager ${control.provider ?? ''}:${control.model} is unavailable. Using configured fallback ${backup.name}:${step.model}.`,
        });
        return {
          routing: { model: step.model, provider: backup.name },
          provider: backup,
          reasoningLevel: step.reasoningLevel,
          controlledSteps: controlledSteps.slice(index + 1),
        };
      }
    }
    return { routing, provider, reasoningLevel: control?.reasoningLevel, controlledSteps };
  }

  /** Manager handles simple tasks directly with full tool access (unsandboxed). Asks user before first tool run unless YOLO. Manager never uses legacy models. */
  async handleDirectly(
    sessionId: string,
    userMessage: string,
    reasoningLevel?: string,
    preferredModel?: string,
    attachments?: Array<{ type: string; data: string; name: string; mimeType?: string }>,
    responseVariant?: { groupId: string; index: number },
    interactionMode: 'act' | 'plan' = 'act',
    fastMode?: boolean,
    speedTier?: string,
    modelParameters?: ModelParameterValues,
    fusion?: FusionSelection,
    inputAlreadyPersisted = false,
    imageInputMode: ImageInputMode = 'reject',
    regenerationBranch?: RegenerationBranchReservation,
    responseMessageId?: string,
    contextWindow?: number,
  ): Promise<void> {
    const handle = this.host.requireRunHandle(sessionId);
    // Bind the composer's context-window budget to this turn's session. A
    // valid positive integer is stored; anything else (including a turn
    // submitted without one) clears any previous session override so a
    // stale budget cannot outlive the selection that produced it.
    if (
      typeof contextWindow === 'number' &&
      Number.isSafeInteger(contextWindow) &&
      contextWindow > 0
    ) {
      this.deps.runtimes.get(sessionId).contextWindowOverride = contextWindow;
    } else {
      {
        const r = this.deps.runtimes.peek(sessionId);
        if (r) r.contextWindowOverride = undefined;
      }
    }
    koryLog.debug(
      { sessionId, reasoningLevel, preferredModel, fastMode, speedTier, modelParameters, fusion },
      'Entering handleDirectly',
    );
    const directWorkingDirectory = await this.host.resolveSessionWorkingDirectory(sessionId);
    const preflight = this.deps.runtimes.peek(sessionId)?.providerPreflight;
    if (preflight) {
      const runtime = this.deps.runtimes.peek(sessionId);
      if (runtime) runtime.providerPreflight = undefined;
    }
    const resolved =
      preflight ??
      (await this.resolveManagerProvider(
        sessionId,
        preferredModel,
        userMessage,
        directWorkingDirectory,
      ));
    let { routing, provider } = resolved;
    if (!provider) {
      throw new Error(
        this.host.getModelConfigurationError(
          routing.provider ? `${routing.provider}:${routing.model}` : preferredModel,
        ),
      );
    }
    if (resolved.reasoningLevel !== undefined) reasoningLevel = resolved.reasoningLevel;
    // One explicit choice applies to the entire turn, including mid-stream
    // retries. Never carry the previous turn's fallback state into a pinned turn.
    const runtime = this.deps.runtimes.get(sessionId);
    const pinned =
      !runtime.recipientSelection &&
      (!!runtime.selectedAccountId || (!!preferredModel && preferredModel !== 'auto'));
    if (!runtime.recipientSelection) runtime.fallbackTurn = undefined;
    if (!pinned && resolved.controlledSteps?.length) {
      runtime.fallbackTurn = {
        role: 'manager',
        chain: {
          steps: resolved.controlledSteps,
          triggers: { ...DEFAULT_FALLBACK_TRIGGERS },
          returnToPrimary: 'next_turn',
        },
        activeIndex: -1,
        hops: [],
        skipped: [],
      };
    }
    const stickyRoute =
      pinned || resolved.controlledSteps || runtime.recipientSelection
        ? undefined
        : this.host.beginManagerFallbackTurn(sessionId);
    if (stickyRoute) {
      routing = { model: stickyRoute.model, provider: stickyRoute.provider.name as ProviderName };
      provider = stickyRoute.provider;
      if (stickyRoute.reasoningLevel !== undefined) reasoningLevel = stickyRoute.reasoningLevel;
      this.host.emitWSMessage(sessionId, 'system.info', {
        message: `Continuing on configured fallback ${provider.name}:${routing.model}.`,
      });
    }
    let providerName = provider.name as ProviderName;
    if (regenerationBranch && provider.supportsFreshConversation === false) {
      throw new UnsupportedFreshRegenerationError(provider.name);
    }
    koryLog.debug({ routing, providerName }, 'Resolved routing and provider');

    // Normal human/Goal turns preflight immediately after their authoritative
    // routing pass. Recovery wakes enter here directly, so enforce the same
    // boundary before they can start another paid provider stream.
    if (!(this.deps.runtimes.peek(sessionId)?.managerRouting !== undefined)) {
      const spendGate = await checkAndEnforceCaps(sessionId);
      if (spendGate.reason && spendGate.canProceed) {
        this.host.emitWSMessage(sessionId, 'system.info', {
          message: `Spend limit warning: ${spendGate.reason}`,
        });
      }
      if (!spendGate.canProceed) {
        await this.host.updateWorkflowState(sessionId, spendGate.paused ? 'paused' : 'idle');
        this.host.emitError(
          sessionId,
          spendGate.reason ?? 'A configured spend limit blocked this request.',
        );
        this.host.stopHeartbeat(sessionId);
        await this.deps.runLifecycle.finish(handle, 'fail', 'spend_policy_blocked');
        return;
      }
      this.deps.runtimes.get(sessionId).managerRouting = {
        model: routing.model,
        provider: providerName,
      };
    }
    // Apply the controlled identity only after the spend gate above has run.
    // Setting it earlier would make the gate think this turn already passed.
    if (resolved.controlledSteps || stickyRoute) {
      this.deps.runtimes.get(sessionId).managerRouting = {
        model: routing.model,
        provider: providerName,
      };
    }

    const continuationRoute = () => ({
      preferredModel: `${providerName}:${routing.model}`,
      accountId: runtime.recipientSelection
        ? runtime.recipientSelection.provider === providerName
          ? runtime.recipientSelection.accountId
          : provider?.config?.activeAccountId
        : (runtime.selectedAccountId ?? provider?.config?.activeAccountId),
      reasoningLevel,
      fastMode,
      speedTier,
      modelParameters,
      fusion,
      contextWindow,
      interactionMode,
      collaborationToolPolicy: getCollaborationToolPolicy(sessionId),
    });
    runtime.managerLinkedGrantId = captureLinkedTurnGrant(sessionId);
    runtime.managerContinuationRoute = continuationRoute();
    this.deps
      .runCoordinator()
      ?.store.bindResumeRoute(
        sessionId,
        handle.runId,
        runtime.managerContinuationRoute.preferredModel,
        runtime.managerContinuationRoute.accountId,
      );

    const existingAbort = this.deps.runtimes.peek(sessionId)?.abort;
    const abort = existingAbort ?? new AbortController();
    const createdAbort = existingAbort === undefined;
    this.deps.runtimes.get(sessionId).abort = abort;
    const ownsSession = (): boolean => this.deps.runtimes.peek(sessionId)?.abort === abort;
    this.host.assertRunHandleActive(handle);
    // The assistant message id is the turn's identity from its first event. Every
    // manager stream event is stamped with it by the emitter (Invariant 2).
    const turnMessageId = responseMessageId ?? nanoid(12);
    this.deps.events.transcript.beginTurn(sessionId, turnMessageId);
    {
      const r = this.deps.runtimes.peek(sessionId);
      if (r) {
        r.providerCompleted = false;
      }
    }
    // turn.provider_completed is emitted exactly once: at the end of the final
    // provider call, or from the finally block if the turn ends earlier.
    let providerCompletedSignalled = false;
    const signalProviderCompleted = (): void => {
      if (providerCompletedSignalled) return;
      providerCompletedSignalled = true;
      const runtime = this.deps.runtimes.peek(sessionId);
      if (runtime) runtime.providerCompleted = true;
      this.deps.events.emitTurnProviderCompleted(sessionId, turnMessageId, handle.runId);
    };

    try {
      this.host.emitWSMessage(sessionId, 'agent.status', {
        agentId: this.deps.managerIdentity().id,
        status: 'analyzing',
        detail: 'Preparing the provider request',
      });
      this.host.setHeartbeatPhase(sessionId, 'analyzing');
      let tokensIn = 0;
      let tokensOut = 0;
      let usageKnown = false;
      // True when the latest provider usage sample is approximate (cumulative
      // agentic-harness total or clamped to the window). Withheld from the
      // auto-compact trigger; reset whenever a turn reports no usage.
      let usageEstimated = false;
      let cachedInputTokens: number | undefined;
      let cacheWriteInputTokens: number | undefined;
      let usageBreakdown: ContextBreakdown | undefined;
      // Injected skill prompt chars for the latest turn (see LLMTurnResult).
      // Provider-reported tokensIn includes these; the auto-compact trigger
      // subtracts them so skill-heavy turns don't self-trigger compaction.
      let lastSkillContextCostChars = 0;
      let lastStandingContextTokens = 0;
      let lastReservedOutputTokens = MANAGER_OUTPUT_TOKEN_LIMIT;
      const reconcileUsage = (result: LLMTurnResult) => {
        if (result.fallbackRoute) {
          const next = result.fallbackRoute;
          provider = next.provider;
          providerName = provider.name;
          routing = { model: next.model, provider: providerName };
          reasoningLevel = next.reasoningLevel;
          runtime.managerRouting = routing;
          runtime.managerContinuationRoute = continuationRoute();
        }
        // Only the most recent provider turn can describe the completed
        // context exactly. If it omits usage, fail closed instead of carrying
        // an earlier tool-loop turn's occupancy onto the final boundary.
        usageKnown = result.usage?.usageKnown === true;
        if (usageKnown && result.usage) {
          tokensIn = result.usage.tokensIn;
          tokensOut = result.usage.tokensOut;
          usageEstimated = result.usage.estimated === true;
          cachedInputTokens = result.usage.cachedInputTokens;
          cacheWriteInputTokens = result.usage.cacheWriteInputTokens;
          usageBreakdown = result.usage.breakdown;
          lastSkillContextCostChars = result.usage.skillContextCostChars ?? 0;
          lastStandingContextTokens = result.usage.standingContextTokens ?? 0;
          lastReservedOutputTokens =
            result.usage.reservedOutputTokens ?? MANAGER_OUTPUT_TOKEN_LIMIT;
        } else {
          tokensIn = 0;
          tokensOut = 0;
          usageEstimated = false;
          cachedInputTokens = undefined;
          cacheWriteInputTokens = undefined;
          usageBreakdown = undefined;
          lastSkillContextCostChars = 0;
          lastStandingContextTokens = 0;
          lastReservedOutputTokens = MANAGER_OUTPUT_TOKEN_LIMIT;
        }
      };
      let turnFailure: Error | undefined;
      this.host.emitUsageUpdate(
        sessionId,
        this.deps.managerIdentity().id,
        routing.model,
        providerName,
        tokensIn,
        tokensOut,
        usageKnown,
        undefined,
        undefined,
        undefined,
        this.deps.runtimes.peek(sessionId)?.contextWindowOverride,
      );

      const directGit = new GitManager(directWorkingDirectory);
      const directNaturalSandboxed = regenerationBranch !== undefined;
      const hostReadOnly = regenerationBranch !== undefined;
      // `messages` is declared below; these closures only run during tool calls.
      const managerSkills = skillContextControls({
        owner: {},
        messages: () => messages,
        fullInPrompt: (skill) =>
          this.deps.runtimes.peek(sessionId)?.skillsFullInPrompt.has(skill) === true,
      });
      const managerCtx: ToolContext = {
        sessionId,
        agentId: this.deps.managerIdentity().id,
        callerRole: 'manager',
        activeProvider: providerName,
        activeModel: routing.model,
        activeAccountId: runtime.managerContinuationRoute?.accountId,
        reasoningLevel,
        goalId: this.deps.runtimes.peek(sessionId)?.goalContext?.goalId,
        goalItemId: this.deps.runtimes.peek(sessionId)?.goalContext?.itemId,
        workingDirectory: directWorkingDirectory,
        requiredWorkspaceRoot: sessionWorkspaceOwnership(directWorkingDirectory)?.checkout,
        allowedPaths: [],
        approvedToolCallIds: new Set(),
        signal: abort.signal,
        deferResponse: this.host.settingsForSession(sessionId).criticGateEnabled,
        waitForUserInput: (question: string, options: string[], opts?: QuestionOptions) =>
          this.host.waitForUserInputInternal(sessionId, question, options, opts),
        emitFileEdit: (e) =>
          this.host.emitWSMessage(sessionId, 'stream.file_delta', {
            agentId: this.deps.managerIdentity().id,
            ...e,
          }),
        emitFileComplete: (e) =>
          this.host.emitWSMessage(sessionId, 'stream.file_complete', {
            agentId: this.deps.managerIdentity().id,
            ...e,
          }),
        recordChange: (c) => {
          this.deps.state.recordChange(sessionId, c);
        },
        delegateToWorker: (
          task: string,
          domainHint?: string,
          skills?: SkillAssignment,
          workerModel?: string,
          workerReasoningLevel?: string,
          workerWorktree?: boolean,
          workerFallbacks?: AgentFallbackStep[],
          options?: DelegateToWorkerOptions,
        ) => {
          // Capture the live route at delegation time. A fallback hop may have
          // moved the manager away from the user's original pin, and the
          // inheritance contract means the worker follows the manager the user
          // is actually running on now.
          const delegatorModel = `${provider!.name}:${routing.model}`;
          return this.host.delegateWorkerForCaller(sessionId, {
            task,
            domainHint,
            skills,
            workerModel,
            reasoningLevel: workerReasoningLevel ?? this.host.getWorkerReasoningLevel(),
            worktree: workerWorktree,
            fallbacks: workerFallbacks,
            preferredModel: delegatorModel,
            ...options,
            wait: options?.wait === true,
            signal: abort.signal,
          });
        },
        waitForAgents: (input) =>
          this.host.waitForAsyncChildren(sessionId, { ...input, signal: abort.signal }),
        manageAgents: (input) => this.host.manageAgentsForSession(sessionId, input),
        manageContext: (input) =>
          this.host.manageSessionContext({
            sessionId,
            messages,
            request: input,
            workingDirectory: directWorkingDirectory,
            // A fallback hop can reassign this binding, so closures read the live value.
            provider: provider!,
            model: routing.model,
            reasoningLevel,
            signal: abort.signal,
          }),
        isSkillInContext: managerSkills.isSkillInContext,
        onSkillDetailLoaded: (skill, detail) => {
          managerSkills.onSkillDetailLoaded(skill, detail);
          // The full text now lives in this chat's context as a tool result;
          // the feeder downgrades later turns to a minimal pointer until
          // compaction, pruning, or a shrink removes it again.
          this.deps.runtimes.get(sessionId).skillDetailInContext.set(skill, detail);
        },
        manageSkillFeeding: (request) => this.host.manageSessionSkillFeeding(sessionId, request),
        renameSession: (title: string) => this.host.renameSession(sessionId, title),
        setChatMode: (request) => this.host.setChatMode(sessionId, request),
        forkChat: async (input) => {
          const outcome = await forkChatCoordinated({
            sourceSessionId: input.sessionId ?? sessionId,
            messageId: input.messageId,
            title: input.title,
          });
          return {
            sessionId: outcome.session.id,
            title: outcome.session.title,
            copiedMessageCount: outcome.copiedMessageCount,
          };
        },
        noteWorkspaceMutation: () => this.host.markWorkspaceMutatedThisTurn(sessionId),
        requestCriticReview: (reason: string, compareGroupId?: string, model?: string) =>
          this.host.requestCriticReview(sessionId, managerCtx.workingDirectory, {
            reason,
            compareGroupId,
            model,
          }),
      } as ToolContext;
      // A request left by an interrupted turn must not start a review in this one.
      this.deps.runtimes.get(sessionId).criticRequest = undefined;
      this.host.installManagerSessionGetters(
        managerCtx,
        sessionId,
        interactionMode,
        directNaturalSandboxed,
        hostReadOnly,
      );

      const history = await this.host.loadHistory(sessionId, regenerationBranch?.promptMessageId);
      koryLog.debug({ historyCount: history.length }, 'Loaded history');

      let finalContent: string | import('../../providers/types').ProviderContentBlock[] =
        userMessage;
      const mediaBlocks = attachmentInputBlocks(attachments);
      if (mediaBlocks.length > 0)
        finalContent = [{ type: 'text', text: userMessage }, ...mediaBlocks];

      // `/api/messages` persists the user's row before handing it to the
      // manager, so `history` already contains its text and attachments. Do
      // not append it a second time: that doubled every current prompt and
      // would hand a repaired native image transport the same screenshot twice.
      // Internal/goal/collaboration callers that have not persisted a user row
      // retain the historical append behavior.
      let messages: InternalMessage[] = inputAlreadyPersisted
        ? history
        : [...history, { role: 'user', content: finalContent }];
      if (imageInputMode === 'omit') messages = omitImageInputs(messages);
      await loadImageInputCapability(provider, routing.model, messages);
      const attachmentError = imageAttachmentAdmissionError(
        provider,
        routing.model,
        messages,
        imageInputMode,
      );
      if (attachmentError) throw new Error(attachmentError);
      const mediaError = mediaInputAdmissionError(provider, messages);
      if (mediaError) throw new Error(mediaError);
      // Publish the initial title before starting the reply. The host owns
      // naming, including its bounded model probe and local fallback. A store
      // failure remains retryable without losing the user's response.
      await this.host
        .generateSessionTitle(
          sessionId,
          userMessage,
          `${providerName}:${routing.model}`,
          abort.signal,
        )
        .catch((error) => {
          koryLog.debug(
            { sessionId, error: error instanceof Error ? error.message : String(error) },
            'Initial session title could not be saved; will retry on the next turn',
          );
        });
      this.host.assertRunHandleActive(handle);
      abort.signal.throwIfAborted();
      messages = await this.host.projectMessagesForTargetWindow({
        sessionId,
        modelId: routing.model,
        provider,
        reasoningLevel,
        messages,
        abort,
        ...(regenerationBranch?.promptMessageId
          ? { sourceBoundaryMessageId: regenerationBranch.promptMessageId }
          : {}),
      });
      const managerAutonomySettings = this.host.settingsForSession(sessionId);
      // Snapshot once per run: per-tool context policy is user configuration,
      // and an agent's own session override is read from the runtime at each
      // tool result, so a midway `manage_context set_policy` still applies.
      const contextPolicySettings = managerAutonomySettings;
      const buildContextualToolMessage = (
        tc: CompletedToolCall,
        toolResult: ToolCallOutput,
        archiveId: string | undefined,
        turn: number,
      ) =>
        this.host.buildContextualToolMessage({
          sessionId,
          tc,
          toolResult,
          archiveId,
          turnCount: turn,
          settings: contextPolicySettings,
          provider: provider!,
          model: routing.model,
          reasoningLevel,
          workingDirectory: directWorkingDirectory,
          signal: abort.signal,
        });
      // A fixed turn cap is an autonomy limit, so it is opt-in. With limits
      // off (the default) the run continues until it finishes, the user stops
      // it, or loop detection catches a no-progress cycle.
      const managerMaxTurns =
        managerAutonomySettings.autonomyLimitsEnabled === true ? 25 : Number.MAX_SAFE_INTEGER;
      let turnCount = 0;
      let stoppedByUser = false;
      let stoppedDueToLoop = false;
      let steeredByUser = false;
      let steeredByAgent = false;
      const observeCancellation = (): boolean => {
        if (abort.signal.aborted && !stoppedDueToLoop) {
          stoppedByUser = true;
          if (isSteeredByUserAbort(abort.signal)) steeredByUser = true;
        }
        return stoppedByUser;
      };
      const observeBoundarySteer = (): boolean => {
        if (observeCancellation()) return true;
        const source = agentSteeringStore.pendingBoundarySteer(
          sessionId,
          this.deps.managerIdentity().id,
          handle.runId,
        );
        if (!source) return false;
        // A durable correction owns the next turn, not this provider request.
        // Do not abort or discard a partially completed tool protocol.
        stoppedByUser = true;
        steeredByUser = true;
        steeredByAgent = source === 'agent';
        return true;
      };
      // Track whether the provider (or a native harness) ran any of its own
      // tools. A run that ends without a user-facing answer is unfinished, so
      // this decides whether the host keeps the model going.
      let observedNativeTool = false;
      // Kory tool calls actually executed in this run (control-plane tools such
      // as bash/read_file/request_tools, not just a native harness's own tools).
      // A run that did tool work and then stopped without a user-facing answer
      // is unfinished — it must never be reported as a completion.
      let executedToolCallCount = 0;
      let delegatedWorkerCount = 0;
      // Images produced by tools this turn (generated media, screenshots the
      // agent analyzed) must survive into the persisted assistant message —
      // otherwise the chat shows a blank box where the picture belongs.
      const turnToolImages: Array<{ type: 'image'; data: string; name: string; mimeType: string }> =
        [];
      // Whole-turn budget: toolResultDisplayImages bounds each result, but a
      // tool-heavy turn must not persist unbounded base64 into history.
      const TURN_TOOL_IMAGE_MAX_BYTES = 8_000_000;
      let turnToolImageBytes = 0;
      const captureToolImages = (
        toolName: string,
        displayImages: Array<{ mimeType: string; data: string }>,
      ) => {
        for (const image of displayImages) {
          const bytes = Math.ceil((image.data.length * 3) / 4);
          if (turnToolImageBytes + bytes > TURN_TOOL_IMAGE_MAX_BYTES) continue;
          turnToolImageBytes += bytes;
          const ext =
            image.mimeType === 'image/jpeg'
              ? 'jpg'
              : image.mimeType === 'image/webp'
                ? 'webp'
                : image.mimeType === 'image/gif'
                  ? 'gif'
                  : 'png';
          turnToolImages.push({
            type: 'image',
            data: image.data,
            name: `${toolName}-image.${ext}`,
            mimeType: image.mimeType,
          });
        }
      };
      const appendToolImageContext = async (result: ToolCallOutput, archiveId?: string) => {
        const message = this.host.buildViewImageMessage(result);
        if (!message) return;
        const blocks = typeof message.content === 'string' ? [] : message.content;
        const images = blocks.flatMap((block) =>
          block.type === 'image' && block.imageMimeType && block.imageData
            ? [{ mimeType: block.imageMimeType, data: block.imageData }]
            : [],
        );
        await getContextArchive()
          ?.recordToolImages(sessionId, turnMessageId, result.name, images, archiveId)
          .catch(() => koryLog.warn({ sessionId }, 'Could not preserve tool image context'));
        messages.push(message);
      };
      const workerStartBaseline = this.deps.runtimes.peek(sessionId)?.workerStartCount ?? 0;
      // Clamped: an erasure mid-turn disposes the runtime and resets the count.
      const bridgeDelegationsThisRun = () =>
        Math.max(
          0,
          (this.deps.runtimes.peek(sessionId)?.workerStartCount ?? 0) - workerStartBaseline,
        );
      let failedCriticEvidenceTool = false;
      let consequentialCriticTool = false;
      let multiModeRetryIssued = false;
      // Guard: a turn that used tools but returned no final answer gets a
      // bounded number of "finish the task" continuations before the host
      // reports the run as unfinished.
      let finalAnswerAttempts = 0;
      let attemptedToolRepair = false;
      // 25-turn cap: remember the last turn's tool volume so a cap exit with
      // pending tool work can request continuation instead of silently stopping.
      let lastTurnToolCallCount = 0;
      let outputLimitContinuations = 0;
      const outputLimitSegments: string[] = [];
      let lastFinishReason: LLMTurnResult['finishReason'];
      const providerConversationRevision = regenerationBranch
        ? regenerationBranch.expectedProviderConversationRevision
        : await getCliConversationRevision(sessionId);

      while (turnCount < managerMaxTurns) {
        if (abort.signal.aborted) {
          stoppedByUser = true;
          break;
        }
        turnCount++;
        koryLog.debug({ turnCount }, 'Starting manager turn');
        // Reclaim context: stub out tool outputs the user hid from the agent
        // or that are old enough to be dead weight. fetch_context retains only
        // the bounded, redacted durable preview.
        await this.host.applyContextPruning(sessionId, messages, turnCount);
        let result: LLMTurnResult;
        try {
          result = await this.host.processManagerTurn(
            sessionId,
            routing.model,
            provider,
            messages,
            managerCtx,
            abort.signal,
            reasoningLevel,
            interactionMode,
            fastMode,
            speedTier,
            modelParameters,
            fusion,
            providerConversationRevision,
            regenerationBranch !== undefined,
            undefined,
            imageInputMode,
          );
          koryLog.debug(
            {
              resultSuccess: result.success,
              hasContent: !!result.content,
              toolCallCount: result.completedToolCalls?.length,
            },
            'Turn completed',
          );
        } catch (err: unknown) {
          if (err instanceof TurnOwnershipLostError) {
            throw err;
          }
          const errDetail =
            err instanceof Error
              ? { message: err.message, name: err.name, stack: err.stack, cause: err.cause }
              : { raw: String(err), typeof: typeof err };
          koryLog.error({ err, errDetail }, 'Error in processManagerTurn');
          if (abort.signal.aborted) {
            stoppedByUser = true;
            break;
          }
          throw err;
        }
        reconcileUsage(result);
        turnFailure = result.failure;
        if (
          turnFailure &&
          !(turnFailure instanceof ProviderReplayBlocked) &&
          !stoppedByUser &&
          !abort.signal.aborted
        ) {
          // Output already reached the transcript: end this segment cleanly and
          // continue on the next step as a continuation. Never a retry of the
          // whole turn, which would repeat the text the user already read.
          if (!turnProducedNoOutput(result) && atSafeHopBoundary(result)) {
            const outcome = this.host.tryManagerFallbackHop(
              sessionId,
              { model: routing.model, provider: provider.name },
              turnFailure,
            );
            if (outcome?.kind === 'hop') {
              routing = { model: outcome.model, provider: outcome.provider.name as ProviderName };
              provider = outcome.provider;
              providerName = provider.name as ProviderName;
              if (outcome.reasoningLevel !== undefined) reasoningLevel = outcome.reasoningLevel;
              runtime.managerRouting = routing;
              runtime.managerContinuationRoute = continuationRoute();
              turnFailure = undefined;
              messages.push({
                role: 'system',
                content:
                  'HOST CONTINUE: The previous provider stopped before this response was complete and the chat continues on a fallback model. Continue exactly where the previous text stopped. Do not repeat text already written; finish the original request and provide the complete answer.',
              });
              continue;
            }
            if (outcome?.kind === 'exhausted') {
              turnFailure = new Error(`${turnFailure.message}\n\n${outcome.summary}`);
            }
          }
        }
        lastFinishReason = result.finishReason;
        if (result.finishReason === 'max_tokens' && result.content) {
          outputLimitSegments.push(result.content);
        }
        observedNativeTool ||= result.observedNativeTool === true;
        stoppedDueToLoop ||= result.loopDetected === true;

        const resumableOutputLimit = shouldContinueAfterOutputLimit({
          finishReason: result.finishReason,
          attempts: outputLimitContinuations,
          maxAttempts: MAX_OUTPUT_LIMIT_CONTINUATIONS,
          stoppedByUser,
          turnFailure: turnFailure !== undefined,
        });
        if (result.needsToolRepair && !turnFailure && !stoppedByUser && !abort.signal.aborted) {
          if (attemptedToolRepair || turnCount >= managerMaxTurns) {
            turnFailure = new ToolRepairExhausted();
            break;
          }
          attemptedToolRepair = true;
          continue;
        }
        if (!result.success && !resumableOutputLimit) {
          lastTurnToolCallCount = result.completedToolCalls?.length ?? 0;
          break;
        }

        const { completedToolCalls } = result;
        lastTurnToolCallCount = completedToolCalls?.length ?? 0;
        if (!completedToolCalls || completedToolCalls.length === 0) {
          if (
            shouldContinueAfterOutputLimit({
              finishReason: result.finishReason,
              attempts: outputLimitContinuations,
              maxAttempts: MAX_OUTPUT_LIMIT_CONTINUATIONS,
              stoppedByUser,
              turnFailure: turnFailure !== undefined,
            })
          ) {
            outputLimitContinuations++;
            koryLog.debug(
              { sessionId, outputLimitContinuations },
              'Provider exhausted its output limit — continuing the response',
            );
            messages.push({
              role: 'system',
              content:
                'HOST CONTINUE: Your previous response reached the provider output limit before it was complete. Continue exactly where it stopped. Do not repeat text already written; finish the original request and provide the complete answer.',
            });
            continue;
          }
          const runSettings = this.host.settingsForSession(sessionId);
          const multiRequired =
            interactionMode !== 'plan' &&
            runSettings.agentExecutionMode === 'multi' &&
            requiresMultiAgentDelegation(userMessage);
          if (multiRequired && delegatedWorkerCount === 0 && bridgeDelegationsThisRun() > 0) {
            // A bridge-driven CLI manager already delegated during its turn.
            delegatedWorkerCount = bridgeDelegationsThisRun();
          }
          if (multiRequired && delegatedWorkerCount === 0) {
            if (!supportsKoryControlPlaneTools(provider.name)) {
              messages.push({
                role: 'assistant',
                producerProvider: provider.name,
                content: `MULTI-AGENT BLOCKED: ${provider.name} cannot invoke Kory's managed delegation tools in this build. The host refused to silently complete this non-trivial task as a single agent. Choose a control-plane-capable manager provider or switch Agent Mode.`,
              });
              break;
            }
            if (!multiModeRetryIssued) {
              multiModeRetryIssued = true;
              messages.push({
                role: 'system',
                content:
                  'HOST ENFORCEMENT: Multi-Agent mode requires delegation for this non-trivial task. Decompose it into independent workstreams and call delegate_to_worker now. When two or more workstreams are independent, issue those delegate_to_worker calls together so Kory can execute them concurrently. Do not provide a final answer until at least one worker result has been synthesized.',
              });
              continue;
            }
            messages.push({
              role: 'assistant',
              producerProvider: provider.name,
              content:
                'MULTI-AGENT BLOCKED: The manager did not delegate after a host enforcement retry. Kory refused to report single-agent work as a Multi-Agent completion.',
            });
          }
          break;
        }

        if (completedToolCalls && completedToolCalls.length > 0) {
          const runTool = async (tc: CompletedToolCall) => ({
            tc,
            toolResult: await this.host.executeManagerToolCall(sessionId, tc, managerCtx),
          });
          const parallelDelegations =
            completedToolCalls.length > 1 &&
            completedToolCalls.every((tc) => tc.name === 'delegate_to_worker');
          // Independent worker calls emitted together are safe to run concurrently:
          // WorkerPipelineService gives each task its own isolated worktree and
          // reconciles the results before returning them to the manager.
          // A worker completion is host mail. It must never skip tools or
          // impersonate an explicit user interruption of the current turn.
          const executedCalls = parallelDelegations
            ? await Promise.all(completedToolCalls.map(runTool))
            : await (async () => {
                const sequential: Array<Awaited<ReturnType<typeof runTool>>> = [];
                for (const tc of completedToolCalls) {
                  if (abort.signal.aborted) break;
                  sequential.push(await runTool(tc));
                }
                return sequential;
              })();
          for (const { tc, toolResult } of executedCalls) {
            failedCriticEvidenceTool ||= toolResult.isError;
            consequentialCriticTool ||= isConsequentialCriticTool(tc.name);
            executedToolCallCount++;
            if (tc.name === 'delegate_to_worker' && !toolResult.isError) delegatedWorkerCount++;
            // Persist a bounded, redacted activity preview before pruning.
            const archiveId = await this.host.archiveToolResult(
              sessionId,
              tc,
              toolResult,
              turnMessageId,
            );
            const displayImages = toolResultDisplayImages(toolResult);
            captureToolImages(tc.name, displayImages);
            this.host.emitWSMessage(sessionId, 'stream.tool_result', {
              agentId: this.deps.managerIdentity().id,
              toolResult: {
                ...(archiveId
                  ? { ...withoutToolImages(toolResult), archiveId }
                  : withoutToolImages(toolResult)),
                ...(displayImages.length ? { images: displayImages } : {}),
              },
            });
            // Record lightweight tool call preview for checkpoint metadata.
            this.deps.state.recordToolCall(sessionId, {
              name: tc.name,
              inputPreview: this.host.truncateToolPreview(JSON.stringify(tc.input)),
              resultPreview: this.host.truncateToolPreview(toolResult.output),
              durationMs: toolResult.durationMs,
              isError: toolResult.isError,
            });
            // Track shell commands separately for the command timeline.
            if (tc.name === 'bash' || tc.name === 'shell_manage') {
              const cmd = typeof tc.input?.command === 'string' ? tc.input.command : '';
              this.deps.state.recordCommand(sessionId, {
                command: cmd || tc.name,
                exitCode: toolResult.isError ? 1 : 0,
                durationMs: toolResult.durationMs,
              });
            }
            // Cap what enters the MODEL context — a megabyte build log would
            // blow the window (and made the context bar spike absurdly). The
            // fetch_context can later identify the event and return only its
            // bounded, redacted durable preview.
            messages.push(await buildContextualToolMessage(tc, toolResult, archiveId, turnCount));
            await appendToolImageContext(toolResult, archiveId);
          }
          // Complete the whole batch before handing off durable steering.
          if (observeBoundarySteer()) break;
        }
      }

      // A stop that lands between turns (or breaks out of the stream loop)
      // must still be reported as user-stopped, not a normal completion.
      observeCancellation();

      // 25-turn cap: if the loop exhausted its budget with tool work still
      // pending (or session tasks/goals still open), the turn is incomplete.
      // Record it so the terminal transition can request continuation instead
      // of silently marking done and forcing a manual "continue".
      // The 25-turn cap is an autonomy limit. When the user has limits off
      // (autonomyLimitsEnabled === false), do not stop agents at 25 turns.
      const autonomyLimitsOn =
        this.host.settingsForSession(sessionId).autonomyLimitsEnabled === true;
      // With limits off (the default) there is no turn ceiling. A repeated
      // no-progress cycle is caught by loop detection, not a fixed budget.
      const turnCapThreshold = autonomyLimitsOn ? 25 : Number.MAX_SAFE_INTEGER;
      const hitTurnCap = !stoppedByUser && turnCount >= turnCapThreshold;
      let hasOpenSessionTasks = false;
      if (hitTurnCap) {
        try {
          const active = await this.deps.taskStore()?.listActive();
          hasOpenSessionTasks =
            (active ?? []).some(
              (t) => t.sessionId === sessionId && (t.status === 'active' || t.status === 'pending'),
            ) || this.deps.runtimes.peek(sessionId)?.goalContext !== undefined;
        } catch {
          hasOpenSessionTasks = this.deps.runtimes.peek(sessionId)?.goalContext !== undefined;
        }
        if (!hasOpenSessionTasks && lastTurnToolCallCount > 0) hasOpenSessionTasks = true;
      }
      const capIncomplete = hitTurnCap && hasOpenSessionTasks;

      const directChanges = this.deps.state.getChanges(sessionId);

      // Criticism, hooks, persistence, and checkpointing are all asynchronous.
      // Cancellation must be sampled again after every such phase; the value
      // observed when the provider loop ended is not a commit decision.
      observeCancellation();

      const beforeComplete = turnFailure
        ? { decision: 'allow' as const }
        : await this.deps.events.runWorkflowHooks('before-complete', sessionId, {
            stoppedByUser,
            changedFiles: directChanges.map((change) => change.path),
            lastAssistant:
              messages.filter((message) => message.role === 'assistant').at(-1)?.content ?? '',
          });
      observeCancellation();
      if (!stoppedByUser && beforeComplete.decision === 'deny') {
        const hookMessage = `QUALITY GATE FAILED: Completion was rejected by a lifecycle hook.\n\n${beforeComplete.reason ?? 'No reason supplied.'}`;
        messages.push({
          role: 'assistant',
          content: hookMessage,
        });
        this.host.emitError(
          sessionId,
          `Completion rejected by a lifecycle hook. ${beforeComplete.reason ?? 'No reason supplied.'} Say "continue" to retry.`,
        );
      }

      const assistants = messages.filter((m) => m.role === 'assistant');
      koryLog.debug(
        { assistantCount: assistants.length },
        'Filtering assistant messages for persistence',
      );
      let lastAssistant = assistants.pop();
      let rawContent: string | import('../../providers/types').ProviderContentBlock[] =
        lastAssistant?.content ?? '';
      let content = (
        typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent)
      ).trim();

      const deriveFinalContent = (): void => {
        const assistantsNow = messages.filter((m) => m.role === 'assistant');
        lastAssistant = assistantsNow.pop();
        rawContent = lastAssistant?.content ?? '';
        content = (typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent)).trim();
      };

      if (outputLimitSegments.length > 0) {
        const resumedContent = content;
        content =
          outputLimitSegments.join('') + (lastFinishReason === 'max_tokens' ? '' : resumedContent);
      }

      // A run can execute tools — through Kory's own control plane or a native
      // harness — and then stop without ever returning a user-facing answer.
      // That is an unfinished turn, not a "tool-only" completion. Instead of
      // declaring the task done on the model's behalf, hand the turn back to
      // the model (bounded, so a persistently-silent provider cannot loop
      // forever) and let it finish the work and answer for itself.
      while (
        shouldRequestFinalAnswer({
          noFinalContent: !content,
          toolActivity: executedToolCallCount > 0 || observedNativeTool,
          attempts: finalAnswerAttempts,
          maxAttempts: MAX_FINAL_ANSWER_CONTINUATIONS,
          stoppedByUser,
          turnFailure: turnFailure !== undefined,
        })
      ) {
        finalAnswerAttempts++;
        koryLog.debug(
          { sessionId, finalAnswerAttempts },
          'Run ended without a final answer after tool activity — continuing the model',
        );
        try {
          messages.push({
            role: 'system',
            content:
              'HOST CONTINUE: Your previous turn performed tool activity but stopped without a user-facing answer, so the task is NOT complete. Continue working from the tool results already in context and finish the task. Do not stop, summarize your intent, or ask whether you should continue — either keep using tools until the work is done, or give the real final answer describing what you did and what remains. Never report a completion you have not made.',
          });
          const retryResult = await this.host.processManagerTurn(
            sessionId,
            routing.model,
            provider,
            messages,
            managerCtx,
            abort.signal,
            reasoningLevel,
            interactionMode,
            fastMode,
            speedTier,
            modelParameters,
            fusion,
            providerConversationRevision,
            regenerationBranch !== undefined,
          );
          reconcileUsage(retryResult);
          turnFailure = retryResult.failure;
          observedNativeTool ||= retryResult.observedNativeTool === true;
          stoppedDueToLoop ||= retryResult.loopDetected === true;
          lastTurnToolCallCount = retryResult.completedToolCalls?.length ?? 0;
          // Execute any Kory tool calls the continuation requested (one bounded
          // round) so continued work is not dropped before persistence.
          if (
            retryResult.success &&
            retryResult.completedToolCalls &&
            retryResult.completedToolCalls.length > 0
          ) {
            for (const tc of retryResult.completedToolCalls) {
              if (abort.signal.aborted) break;
              const toolResult = await this.host.executeManagerToolCall(sessionId, tc, managerCtx);
              failedCriticEvidenceTool ||= toolResult.isError;
              consequentialCriticTool ||= isConsequentialCriticTool(tc.name);
              const archiveId = await this.host.archiveToolResult(
                sessionId,
                tc,
                toolResult,
                turnMessageId,
              );
              const displayImages = toolResultDisplayImages(toolResult);
              captureToolImages(tc.name, displayImages);
              this.host.emitWSMessage(sessionId, 'stream.tool_result', {
                agentId: this.deps.managerIdentity().id,
                toolResult: {
                  ...(archiveId
                    ? { ...withoutToolImages(toolResult), archiveId }
                    : withoutToolImages(toolResult)),
                  ...(displayImages.length ? { images: displayImages } : {}),
                },
              });
              executedToolCallCount++;
              // Identical capping + prune metadata as the main tool loop. This
              // path used to push the RAW result with no 30k cap and no
              // archiveId/archiveTurn, so a continuation tool result could add
              // an unbounded blob to the next request and could never be
              // reclaimed by applyContextPruning (which requires archiveId) —
              // context the user could neither see pruned nor recover.
              messages.push(await buildContextualToolMessage(tc, toolResult, archiveId, turnCount));
              await appendToolImageContext(toolResult, archiveId);
            }
            observeCancellation();
          }
        } catch (retryErr) {
          if (retryErr instanceof TurnOwnershipLostError) throw retryErr;
          observeCancellation();
          if (!stoppedByUser)
            turnFailure = retryErr instanceof Error ? retryErr : new Error(String(retryErr));
          reconcileUsage({ success: false });
          koryLog.warn(
            { err: retryErr instanceof Error ? retryErr.message : String(retryErr), sessionId },
            'Final-answer continuation did not complete',
          );
          break;
        }
        deriveFinalContent();
        if (observeCancellation()) break;
      }

      // The provider is done with this turn. Everything below (critic, hooks,
      // persistence, checkpoint) is follow-up work and must not keep the
      // provider spinner alive.
      signalProviderCompleted();

      // Review the final candidate before committing it. The provider's draft
      // and progress messages are visible while the turn is running.
      const settingsForGate = this.host.settingsForSession(sessionId);
      // In Auto only the manager starts a review, by calling
      // request_critic_review during the turn. The host never asks or decides.
      const criticRequest = this.host.takeCriticRequest(sessionId);
      const criticDecision = decideCriticReview(resolveCriticMode(settingsForGate), {
        task: userMessage,
        response: content,
        changedFiles: this.deps.state.getChanges(sessionId).map((change) => change.path),
        delegated: delegatedWorkerCount > 0,
        failedTool: failedCriticEvidenceTool,
        nativeToolActivity: observedNativeTool,
        consequentialToolActivity: consequentialCriticTool,
        managerRequestedReview: !!criticRequest,
        managerReviewReason: criticRequest?.reason,
        purpose:
          this.deps.runtimes.peek(sessionId)?.goalContext !== undefined ? 'goal' : 'response',
      });
      // Critic Auto stays silent when it skips: no message when no review runs.
      // Only announce when a review is actually required and will run below.
      if (
        !observeCancellation() &&
        !turnFailure &&
        content &&
        criticDecision.review &&
        resolveCriticMode(settingsForGate) === 'auto'
      ) {
        this.host.emitWSMessage(sessionId, 'system.info', {
          message: `Critic Auto · review required: ${criticDecision.reason}`,
        });
      }
      if (!observeCancellation() && !turnFailure && content && criticDecision.review) {
        const maxReviews = Math.max(1, Math.min(10, settingsForGate.maxCriticIterations));
        for (let review = 0; review < maxReviews; review++) {
          if (observeCancellation()) break;
          const diffSections = await Promise.all(
            this.deps.state
              .getChanges(sessionId)
              .map(
                async (change) =>
                  `FILE: ${change.path}\n${(await directGit.getDiff(change.path)) || '[Inspect actual file.]'}`,
              ),
          );
          const gate = await this.host.runCriticGate(
            sessionId,
            [
              ...messages.slice(-20),
              { role: 'user', content: `Actual change evidence:\n${diffSections.join('\n\n')}` },
              { role: 'assistant', content },
            ],
            preferredModel,
            userMessage,
            managerCtx.workingDirectory,
            { provider: providerName, model: routing.model },
            undefined,
            {
              responseOnly: interactionMode === 'plan',
              decisionAnnounced: true,
              autoDecisionMade: true,
              criticModel: criticRequest?.model,
              compareGroupId: criticRequest?.compareGroupId,
            },
          );
          if (observeCancellation() || gate.passed) break;
          if (gate.criticUnavailable) {
            // Infrastructure failure is not a review verdict: the answer ships
            // as unverified and the crash text is never fed back as repair
            // findings.
            messages.push({
              role: 'assistant',
              content: `${content}\n\nUNVERIFIED: Critic could not run:\n${gate.feedback}`,
            });
            deriveFinalContent();
            break;
          }
          if (settingsForGate.gateStrictness === 'advisory') {
            messages.push({
              role: 'assistant',
              content: gate.skipped
                ? `${content}\n\nUNVERIFIED: Critic did not run:\n${gate.feedback}`
                : `${content}\n\nUNVERIFIED: Critic findings:\n${gate.feedback}`,
            });
            deriveFinalContent();
            break;
          }
          if (review + 1 >= maxReviews || gate.skipped) {
            messages.push({
              role: 'assistant',
              content: gate.skipped
                ? `QUALITY GATE NOT RUN: The Critic could not evaluate the response.\n\n${gate.feedback}`
                : `QUALITY GATE FAILED: The Critic did not approve the response.\n\n${gate.feedback}`,
            });
            deriveFinalContent();
            turnFailure = new Error('Critic review did not pass');
            break;
          }
          messages.push({
            role: 'system',
            content: `CRITIC REQUIRES REPAIR:\n${gate.feedback}\nAddress these findings without narrowing the original objective. Produce a corrected answer after any necessary tool work.`,
          });
          this.host.emitWSMessage(sessionId, 'stream.clear_content', {
            agentId: this.deps.managerIdentity().id,
            scope: 'final',
          });
          let repaired = false;
          for (
            let repairTurn = 0;
            repairTurn < managerMaxTurns && !observeCancellation();
            repairTurn++
          ) {
            const repair = await this.host.processManagerTurn(
              sessionId,
              routing.model,
              provider,
              messages,
              managerCtx,
              abort.signal,
              reasoningLevel,
              interactionMode,
              fastMode,
              speedTier,
              modelParameters,
              fusion,
              providerConversationRevision,
              regenerationBranch !== undefined,
              undefined,
              imageInputMode,
            );
            reconcileUsage(repair);
            if (repair.failure) {
              turnFailure = repair.failure;
              break;
            }
            const calls = repair.completedToolCalls ?? [];
            if (!calls.length) {
              repaired = !!repair.content?.trim();
              break;
            }
            for (const tc of calls) {
              if (observeCancellation()) break;
              const result = await this.host.executeManagerToolCall(sessionId, tc, managerCtx);
              const archiveId = await this.host.archiveToolResult(
                sessionId,
                tc,
                result,
                turnMessageId,
              );
              const displayImages = toolResultDisplayImages(result);
              captureToolImages(tc.name, displayImages);
              this.host.emitWSMessage(sessionId, 'stream.tool_result', {
                agentId: this.deps.managerIdentity().id,
                toolResult: {
                  ...withoutToolImages(result),
                  ...(archiveId ? { archiveId } : {}),
                  ...(displayImages.length ? { images: displayImages } : {}),
                },
              });
              messages.push(await buildContextualToolMessage(tc, result, archiveId, ++turnCount));
              await appendToolImageContext(result, archiveId);
            }
          }
          deriveFinalContent();
          if (!repaired || turnFailure) {
            messages.push({
              role: 'assistant',
              content: 'QUALITY GATE FAILED: Repair did not produce a reviewable final response.',
            });
            deriveFinalContent();
            turnFailure ??= new Error('Critic repair did not complete');
            break;
          }
        }
      }

      // Persist any answer and completed tool activity, including when the
      // turn stops or ends before the provider writes a final answer.
      // Kory's own time limit is not the user stopping: a finished answer that
      // was only waiting on review is delivered, marked unverified.
      const hitTimeLimit = isTurnTimeLimit(abort.signal);
      if (hitTimeLimit && content) {
        content = `${content}\n\nUNVERIFIED: this turn reached its time limit before review finished.`;
      }
      if (
        managerCtx.deferResponse &&
        !hitTimeLimit &&
        (stoppedByUser || turnFailure) &&
        content &&
        !content.startsWith('QUALITY GATE FAILED:')
      ) {
        await getContextArchive()?.record(
          sessionId,
          'tool_result',
          'Unreviewed response draft',
          content,
          true,
        );
        content = stoppedByUser
          ? ''
          : 'The draft could not be finalized because generation or review did not complete.';
      }
      const toPersist = content;
      // Text streams live even while the critic gate is enabled (deferResponse).
      // The draft the user already saw may differ from the authoritative answer
      // (critic repair, an unverified/withheld notice, a lifecycle-hook
      // rejection, or a stop). Reconcile only the final answer tail before
      // persisting: prior narration and tool activity stay, the live transcript
      // and the persisted parts match exactly, and a critic retry never
      // duplicates the previous draft.
      if (this.deps.events.transcript.currentMessageId(sessionId) === turnMessageId) {
        const update = finalTextStreamUpdate(
          this.deps.events.transcript.snapshotParts(sessionId),
          toPersist,
        );
        if (update?.replace) {
          this.host.emitWSMessage(sessionId, 'stream.clear_content', {
            agentId: this.deps.managerIdentity().id,
            scope: 'final',
          });
        }
        if (update?.content) {
          this.host.emitWSMessage(sessionId, 'stream.delta', {
            agentId: this.deps.managerIdentity().id,
            content: update.content,
            model: routing.model,
          });
        }
      }
      // Conversation text belongs in the message store, not in operational logs. Keep only
      // non-content metadata here so a long response, prompt excerpt, or credential echoed by
      // a provider cannot be copied into stdout or launcher/watchdog log files.
      koryLog.debug(
        { sessionId, contentLength: toPersist.length },
        'Attempting to persist assistant message',
      );
      let finalMessageId: string | undefined;
      // A stop that force-released this run's claim means a newer generation
      // owns the chat. Never persist a late provider answer into it. The
      // ordinary stop path keeps the same controller in place through settle,
      // so partial answers from a normal stop still persist.
      const stillOwner = this.deps.runtimes.peek(sessionId)?.abort === abort;
      const turnParts = this.deps.events.transcript.snapshotParts(sessionId);
      const hasToolResults = turnParts.some(
        (part) => part.kind === 'tool' && part.output !== undefined,
      );
      if (this.deps.messageStore()! && (toPersist || hasToolResults) && stillOwner) {
        finalMessageId = turnMessageId;
        // Persist the provider-reported token usage and computed cost with the
        // assistant message so the session counters (messageCount / totalCost)
        // reflect real spend — not just in the demo. Worker/subagent spend
        // accumulated via recordWorkerUsage is folded in here so the chat
        // total includes subagents.
        const workerPending = this.deps.runtimes.peek(sessionId)?.pendingWorkerUsage;
        {
          const r = this.deps.runtimes.peek(sessionId);
          if (r) r.pendingWorkerUsage = undefined;
        }
        const totalTokensIn = tokensIn + (workerPending?.tokensIn ?? 0);
        const totalTokensOut = tokensOut + (workerPending?.tokensOut ?? 0);
        const assistantCost = usageKnown
          ? (computeCostUsd(providerName, routing.model, tokensIn, tokensOut, {
              cacheReadTokens: cachedInputTokens,
              cacheWriteTokens: cacheWriteInputTokens,
            })?.costUsd ?? 0) + (workerPending?.cost ?? 0)
          : (workerPending?.cost ?? 0);
        const createdAt = Date.now();
        const persistedAssistant = {
          id: finalMessageId,
          sessionId,
          role: 'assistant',
          content: toPersist,
          // Display order. Provider replay keeps using reasoningContent (Invariant 3).
          parts: finalizeParts(turnParts, toPersist, createdAt),
          reasoningContent: lastAssistant?.reasoningContent,
          ...(turnToolImages.length ? { attachments: turnToolImages } : {}),
          model: routing.model,
          provider: providerName,
          variantGroupId: responseVariant?.groupId,
          variantIndex: responseVariant?.index,
          tokensIn: usageKnown ? totalTokensIn : (workerPending?.tokensIn ?? 0),
          tokensOut: usageKnown ? totalTokensOut : (workerPending?.tokensOut ?? 0),
          cost: assistantCost,
          createdAt,
        } as const;
        if (regenerationBranch) {
          await this.deps
            .messageStore()!
            .commitRegeneratedResponse(regenerationBranch, persistedAssistant);
        } else if (responseMessageId) {
          await this.deps.messageStore()!.addIdempotent(sessionId, persistedAssistant);
        } else {
          await this.deps.messageStore()!.add(sessionId, persistedAssistant);
        }
        koryLog.debug('Assistant message persisted');
        observeCancellation();
        if (usageKnown && !stoppedByUser && !turnFailure) {
          await this.host.persistCompletedManagerUsage(
            sessionId,
            finalMessageId,
            routing.model,
            providerName,
            tokensIn,
            tokensOut,
            usageBreakdown,
            cachedInputTokens,
            usageEstimated,
          );
        }
      }
      observeCancellation();
      if (turnFailure && !stoppedByUser) {
        // The turn is over with no fallback that succeeded. A usage limit is
        // temporary, so the chat pauses and retries on its own instead of
        // failing for good.
        // A usage limit that no fallback hop already ran out on still needs its
        // exhaustion signal, for example a chain with usage-limit hops disabled
        // or no chain at all. The subscriber schedules the resume from it.
        const chainState = this.deps.runtimes.peek(sessionId)?.fallbackTurn;
        if (
          !(turnFailure instanceof ProviderReplayBlocked) &&
          isUsageLimitMessage(turnFailure.message) &&
          !fallbackChainExhausted(chainState)
        ) {
          onFallbackChainExhausted(sessionId, {
            role: 'manager',
            hops: [...(chainState?.hops ?? [])],
            lastReason: 'usage_limit',
            lastError: turnFailure.message,
            stepCount: chainState?.chain.steps.length ?? 0,
            summary: '',
            failedRoute: { model: routing.model, provider: String(routing.provider) },
            sourceRunId: handle.runId,
            resetHints: usageLimitHintsFromError(turnFailure, Date.now()),
          });
        }
        throw turnFailure;
      }
      if (interactionMode === 'plan' && !stoppedByUser) {
        try {
          const noteId = await syncPlanNote(
            sessionId,
            userMessage,
            toPersist,
            managerCtx.workingDirectory,
          );
          await this.deps.sessionStore()?.update(sessionId, { planNoteId: noteId });
        } catch (err) {
          koryLog.warn({ err, sessionId }, 'Failed to synchronize durable Plan note');
        }
      }
      observeCancellation();
      const hasActiveAgentProcess =
        !stoppedByUser && processSupervisor.hasActiveAgentToolForSession(sessionId);
      const activeProcessIds = hasActiveAgentProcess
        ? (await processSupervisor.getAgentBackgroundProcessesBySession(sessionId))
            .filter((process) => process.status === 'starting' || process.status === 'running')
            .map((process) => process.id)
        : [];
      observeCancellation();
      if (!stoppedByUser && hasActiveAgentProcess && activeProcessIds.length === 0) {
        throw new Error('Active background process has no durable continuation identity');
      }
      // Create the rewind point before deciding the authoritative terminal
      // transition. A terminal SessionRun is a commit fence: clients may reload
      // immediately after seeing it, so no turn-owned durable projection may be
      // intentionally written afterward. The outer execution owner defers the
      // terminal commit until its awaited cleanup and admission release finish.
      // Skip only when there's no message AND no changes (nothing to checkpoint).
      const turnChanges = this.deps.state.getChanges(sessionId);
      if (
        (finalMessageId || turnChanges.length > 0) &&
        !(stoppedByUser && turnChanges.length === 0) &&
        ownsSession()
      ) {
        const checkpointSignal = AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]);
        await this.host.createRewindCheckpoint(
          sessionId,
          providerName,
          routing.model,
          userMessage,
          finalMessageId,
          tokensIn,
          tokensOut,
          turnChanges,
          checkpointSignal,
        );
      }

      observeCancellation();
      if (
        this.deps.messageStore()! &&
        stoppedByUser &&
        !steeredByUser &&
        stillOwner &&
        (!regenerationBranch || finalMessageId)
      ) {
        try {
          await this.deps.messageStore()!.add(sessionId, {
            id: nanoid(12),
            sessionId,
            role: 'system',
            content: stoppedDueToLoop
              ? 'Stopped due to looping.'
              : hitTimeLimit
                ? 'Stopped: this turn reached its time limit.'
                : 'Stopped by user.',
            model: routing.model,
            provider: providerName,
            createdAt: Date.now(),
          });
        } catch (error) {
          // The authoritative cancellation must not be downgraded to a failed
          // run because its explanatory projection could not be appended.
          koryLog.warn({ error, sessionId }, 'Failed to persist user-stop marker');
        }
      }

      // File edits are applied directly; no pending change review is published.

      // 25-turn cap followup: when the budget is exhausted with work still
      // pending, persist a system note now (before the commit fence) so a
      // manual "continue" — or the scheduled auto-followup — resumes with
      // context instead of a silent done. An isolate_chat rebind reuses this
      // path: the task continues automatically in the new copy.
      let needsCapContinuation = false;
      const resumeInCopyNote =
        this.deps.runtimes.peek(sessionId)?.workspaceRebindPending?.resume === true
          ? this.deps.runtimes.peek(sessionId)!.workspaceRebindPending!.note
          : undefined;
      if (
        (capIncomplete || resumeInCopyNote !== undefined) &&
        stillOwner &&
        !agentSteeringStore.state(sessionId, this.deps.managerIdentity().id).paused &&
        !runtime.autoContinuationIssued
      ) {
        this.deps.runtimes.get(sessionId).autoContinuationIssued = true;
        needsCapContinuation = true;
        try {
          if (this.deps.messageStore()!) {
            await this.deps.messageStore()!.add(sessionId, {
              id: nanoid(12),
              sessionId,
              role: 'system',
              content:
                resumeInCopyNote ??
                `Turn limit reached (${turnCount} tool turns) with work still pending. Continuation required — resuming automatically.`,
              model: routing.model,
              provider: providerName,
              createdAt: Date.now(),
            });
          }
        } catch (error) {
          koryLog.warn({ error, sessionId }, 'Failed to persist turn-cap continuation note');
        }
      }

      // A force-released or superseded turn no longer owns the session: exit
      // without publishing a terminal decision, stopping the new run's
      // heartbeat, or scheduling follow-up work.
      if (!ownsSession()) return;

      // This check and the following lifecycle call fix the terminal decision. No
      // await may be inserted between them: cancellation observed before the
      // decision wins; cancellation after finish starts loses to completion.
      const cancelledAtCommit = observeCancellation();
      if (needsCapContinuation && cancelledAtCommit) {
        // A stop wins over auto-continuation; allow a future cap to retry.
        {
          const r = this.deps.runtimes.peek(sessionId);
          if (r) r.autoContinuationIssued = false;
        }
        needsCapContinuation = false;
      }
      const terminalStatus =
        cancelledAtCommit || activeProcessIds.length === 0 ? 'done' : 'waiting';
      if (cancelledAtCommit) {
        await this.deps.runLifecycle.finish(
          handle,
          'cancel',
          steeredByAgent
            ? 'steered_by_agent'
            : steeredByUser
              ? 'steered_by_user'
              : stoppedDueToLoop
                ? 'output_loop_detected'
                : hitTimeLimit
                  ? 'turn_time_limit'
                  : 'cancelled_by_user',
        );
      } else if (terminalStatus === 'waiting') {
        await this.deps.runLifecycle.waitForProcesses(handle, activeProcessIds);
      } else {
        await this.deps.runLifecycle.finish(handle, 'complete', 'provider_turn_completed');
      }
      // Stop the heartbeat BEFORE emitting the terminal event. For 'waiting'
      // keep it alive: the run is parked, not over, and process completion will
      // wake the same durable continuation.
      if (terminalStatus === 'done' && !needsCapContinuation) {
        this.host.stopHeartbeat(sessionId);
      }
      if (needsCapContinuation && terminalStatus === 'done') {
        // Cap continuation is a new run, not a parked process wait: the
        // current run is complete, but the UI must show waiting (not done) so
        // it does not look idle while the followup dispatches.
        this.host.emitWSMessage(sessionId, 'agent.status', {
          agentId: this.deps.managerIdentity().id,
          status: 'waiting',
          continuationNeeded: true,
          detail:
            resumeInCopyNote ?? 'Turn limit reached with work pending — continuing automatically',
        });
        this.host.setHeartbeatPhase(sessionId, 'waiting');
        const followupMessage =
          resumeInCopyNote ??
          `Continue the previous task where it left off. The turn budget (${turnCount} turns) was reached with pending tool work or open session tasks. Do not restart; resume from existing tool results and complete the remaining work. Original request: ${userMessage.slice(0, 2000)}`;
        const followupRoute = runtime.managerContinuationRoute;
        const grantId = runtime.managerLinkedGrantId;
        laneRun('manager.cap-continuation', async () => {
          // Let the current owner release the admission slot. Stop, a newer
          // turn or a deleted session wins this race unconditionally.
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          const current = this.deps.runCoordinator()?.get(sessionId);
          if (
            runtime !== this.deps.runtimes.peek(sessionId) ||
            (current && current.runId !== handle.runId)
          )
            return;
          if (
            abort.signal.aborted ||
            runtime.asyncDeliveryHeld ||
            agentSteeringStore.state(sessionId, this.deps.managerIdentity().id).paused
          ) {
            runtime.autoContinuationIssued = false;
            this.host.stopHeartbeat(sessionId);
            this.host.emitWSMessage(sessionId, 'agent.status', {
              agentId: this.deps.managerIdentity().id,
              status: 'done',
            });
            return;
          }
          try {
            await withLinkedTurnGrant(sessionId, grantId, () =>
              this.host.submitSessionTurn({
                sessionId,
                source: 'internal',
                sourceCommandId: crypto.randomUUID(),
                userMessage: followupMessage,
                ...followupRoute,
                interactionMode,
              }),
            );
          } catch (error) {
            runtime.autoContinuationIssued = false;
            const msg = error instanceof Error ? error.message : String(error);
            koryLog.warn({ error, sessionId }, 'Automatic turn-cap continuation failed');
            this.host.emitError(
              sessionId,
              `Automatic continuation failed (${msg}). Say "continue" to resume manually.`,
            );
          }
        });
      } else {
        this.host.emitWSMessage(sessionId, 'agent.status', {
          agentId: this.deps.managerIdentity().id,
          status: terminalStatus,
        });
        this.host.setHeartbeatPhase(sessionId, terminalStatus);
      }

      // Auto-compaction is intentionally post-turn: never replace context while
      // the manager or its tools are still using it. Only an exact (never
      // estimated) provider-reported input count and a trusted model window
      // can trigger it — cumulative agentic-harness totals must not start a
      // compaction, and a session with a recent failure cools down instead
      // of re-triggering every turn. A bounded allowance for cached standing
      // context avoids needless summaries of a warm prompt; cached conversation
      // still counts, and physical headroom overrides every soft exemption.
      // Session-scoped overrides must apply to the trigger too, otherwise a
      // chat that raised its own auto-compact threshold (or disabled it) was
      // silently ignored and compacted on the global threshold.
      const autoSettings = this.host.settingsForSession(sessionId);
      const trustedWindow = this.host.resolveEffectiveSessionContextWindow(
        sessionId,
        routing.model,
        providerName,
      );
      const thresholdPercent = Math.max(10, Math.min(99, autoSettings.autoCompactThreshold ?? 80));
      const pressure = evaluateAutoCompactPressure({
        tokensIn,
        tokensOut,
        contextWindow: trustedWindow.contextWindow,
        contextKnown: trustedWindow.contextKnown,
        usageKnown,
        estimated: usageEstimated,
        thresholdPercent,
        skillTokens: tokensIn - nonSkillTokensForCompaction(tokensIn, lastSkillContextCostChars),
        standingContextTokens: lastStandingContextTokens,
        cachedInputTokens,
        reservedOutputTokens: lastReservedOutputTokens,
      });
      // An agent that called `manage_context compact` asked for this before the
      // configured pressure threshold; honor it at the same safe post-turn
      // point. A user-disabled compactor and the failure cooldown still win —
      // the agent cannot compact history the user turned off.
      const runtimeAtTurnEnd = this.deps.runtimes.peek(sessionId);
      const agentRequestedCompaction = runtimeAtTurnEnd?.compactionRequested;
      if (runtimeAtTurnEnd) runtimeAtTurnEnd.compactionRequested = undefined;
      if (
        !stoppedByUser &&
        autoSettings.autoCompactEnabled !== false &&
        !isAutoCompactCoolingDown(runtimeAtTurnEnd?.lastAutoCompactFailureAt) &&
        (pressure.shouldCompact || Boolean(agentRequestedCompaction))
      ) {
        koryLog.debug(
          { sessionId, ...pressure, agentRequested: agentRequestedCompaction?.reason },
          'Automatic compaction context-pressure decision',
        );
        this.host.scheduleAutoCompaction(
          sessionId,
          `${providerName}:${routing.model}`,
          reasoningLevel,
        );
      }
    } finally {
      const stillOwnsSession = ownsSession();
      // Covers turns that ended before the final provider call completed (a thrown
      // provider error, an erasure, or a stop before the gate). A superseded turn
      // must not emit a late provider-completed event or wipe the newer run's state.
      if (stillOwnsSession) {
        signalProviderCompleted();
      }
      // End after final reconciliation so each text delta is stamped.
      this.deps.events.transcript.endTurn(sessionId, turnMessageId);
      if (stillOwnsSession) {
        if (createdAbort) {
          const r = this.deps.runtimes.peek(sessionId);
          if (r && r.abort === abort) r.abort = undefined;
        }
        {
          const r = this.deps.runtimes.peek(sessionId);
          if (r) r.managerRouting = undefined;
        }
        await this.host.updateWorkflowState(sessionId, 'idle');
        this.deps.processCompletionCoordinator.notifySessionIdle(sessionId);
      }
    }
  }

  async createRewindCheckpoint(
    sessionId: string,
    provider: string,
    model: string,
    prompt: string,
    messageId: string | undefined,
    tokensIn = 0,
    tokensOut = 0,
    changedFiles: Array<{ path: string; operation: 'create' | 'edit' | 'delete' }> = [],
    signal?: AbortSignal,
  ) {
    try {
      if (signal?.aborted) return;
      // Gather turn-scoped instrumentation for rich metadata.
      const toolCalls = this.deps.state.getToolCalls(sessionId);
      const commands = this.deps.state.getCommands(sessionId);

      // Map ChangeSummary (with line counts) to fileEdits for the checkpoint.
      const fileEdits = changedFiles.map((f) => {
        const cs = f as {
          path: string;
          operation: 'create' | 'edit' | 'delete';
          linesAdded?: number;
          linesDeleted?: number;
        };
        return {
          path: f.path,
          operation: f.operation,
          linesAdded: cs.linesAdded,
          linesDeleted: cs.linesDeleted,
        };
      });

      const hasRichMetadata = Boolean(toolCalls.length || commands.length || fileEdits.length);

      const metadata = {
        agentId: sessionId,
        model,
        prompt,
        tokensIn,
        tokensOut,
        cost: computeCostUsd(provider, model, tokensIn, tokensOut)?.costUsd,
        messageId,
        checkpointType: 'turn_end' as const,
        changedFiles,
        // Rich instrumentation — lightweight previews, expandable on demand.
        summary: prompt.slice(0, 120),
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        commands: commands.length > 0 ? commands : undefined,
        fileEdits: fileEdits.length > 0 ? fileEdits : undefined,
        provider,
        hasRichMetadata,
      };
      const checkpointDirectory = await this.host.resolveSessionWorkingDirectory(sessionId);
      if (signal?.aborted) return;
      if (this.deps.timeTravelService()!) {
        const result = await this.deps
          .timeTravelService()!
          .forWorkingDirectory(checkpointDirectory)
          .checkpoint(prompt.slice(0, 72), metadata, { signal });
        if (!result.success) throw new Error(result.message);
      } else {
        const { CheckpointStore } = await import('../checkpoint-store');
        const hash = await new CheckpointStore(checkpointDirectory).createGhostCommit(
          prompt.slice(0, 72),
          metadata,
          { signal },
        );
        if (!hash) throw new Error('Checkpoint publication failed');
      }
      // Clear turn instrumentation after the checkpoint has captured them.
      this.deps.state.clearTurnInstrumentation(sessionId);
    } catch (err) {
      koryLog.warn({ err, sessionId }, 'Failed to create rewind checkpoint');
    }
  }

  async processManagerTurn(
    sessionId: string,
    modelId: string,
    provider: Provider,
    messages: InternalMessage[],
    ctx: ToolContext,
    signal?: AbortSignal,
    reasoningLevel?: string,
    interactionMode: 'act' | 'plan' = 'act',
    fastMode?: boolean,
    speedTier?: string,
    modelParameters?: ModelParameterValues,
    fusion?: FusionSelection,
    providerConversationRevision?: number,
    forceFreshConversation = false,
    shrinkLevelParam?: number,
    imageInputMode: ImageInputMode = 'reject',
  ): Promise<LLMTurnResult> {
    const handle = this.host.requireRunHandle(sessionId);
    this.expireProcessDeadline(signal);
    if (signal?.aborted)
      throw signal.reason ?? new DOMException('Manager run aborted', 'AbortError');

    // Progressive context shrink for small-route gateways (custom conduit
    // routes 413 even on a one-word message because the full system prompt +
    // skills + memory + tools exceed the route window). Level 0 is the full
    // prompt; each context-limit failure retries one level smaller without
    // surfacing the raw 413 dump to the user. Deferred context (skills via
    // load_skill_detail, history via fetch_context, tools via request_tools)
    // stays reachable on demand at every level.
    const shrinkHintKey = contextShrinkHintKey(provider.name, modelId);
    const shrink = Math.max(
      0,
      Math.min(
        3,
        Math.floor(
          shrinkLevelParam ??
            this.deps.runtimes.peek(sessionId)?.contextShrinkHints.get(shrinkHintKey) ??
            0,
        ),
      ),
    );
    const reservedOutputByShrink = [MANAGER_OUTPUT_TOKEN_LIMIT, 8192, 4096, 2048];

    // Load agent settings to apply experimental overrides
    const { loadAgentSettingsForSession } = await import('../../agent-settings');
    const promptRoot = await this.host.resolveSessionWorkingDirectory(sessionId);
    const settings = this.host.settingsForSession(sessionId);

    const latestUserMessage = [...messages].reverse().find((message) => message.role === 'user');
    const taskGoal =
      typeof latestUserMessage?.content === 'string'
        ? latestUserMessage.content
        : 'Continue the current user-requested task.';
    let memorySupplementalContext = '';
    // Memory continuity never fully drops out. Small-window shrink levels used
    // to zero the whole block — the same chat on a small-route model simply
    // lost its memory. Levels 2/3 now inject a hard-capped floor (rules and
    // the session head are first in allocation order, exactly the continuity
    // that matters) plus an honest availability note, while full-context turns
    // get query-aware recall when memory exceeds the budget.
    const memoryFloorChars = shrink >= 3 ? 800 : shrink >= 2 ? 1600 : undefined;
    // Session memory may summarize the answer being replaced or later
    // turns. Only standing/project memory is valid on this anchored branch.
    const memorySessionId = forceFreshConversation ? null : sessionId;
    const memoryContext = assembleMemoryContext(promptRoot, memorySessionId);
    const formattedMemory =
      memoryFloorChars !== undefined
        ? formatMemoryForContext(memoryContext, { maxCharsOverride: memoryFloorChars })
        : await formatMemoryForContextWithRecall(
            memoryContext,
            promptRoot,
            memorySessionId,
            taskGoal,
            { signal },
          );
    const automaticMemory = automaticMemoryPrompt(formattedMemory, memoryContext.settings);
    if (automaticMemory) memorySupplementalContext += `\n\n${automaticMemory}`;
    if (memoryFloorChars !== undefined) {
      memorySupplementalContext +=
        '\n\n[Memory and Notes context reduced for this small context window. Full memory files and the note network remain available through memory and notes tools.]';
    }
    let promptSessionBranch: string | undefined;
    try {
      const { execSync } = await import('node:child_process');
      const branchOut = execSync('git rev-parse --abbrev-ref HEAD', {
        cwd: promptRoot,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000,
      });
      const parsed = branchOut.toString().trim();
      if (parsed && parsed !== 'HEAD') promptSessionBranch = parsed;
    } catch {
      // git unavailable or not a git repo — omit branch line
    }
    memorySupplementalContext += projectRoleGuidancePrompt(
      this.host.sessionSettingsRoot(sessionId),
      'manager',
      shrink >= 3 ? 800 : shrink >= 2 ? 1600 : undefined,
    );
    if (shrink < 2) {
      const agentContext = assembleAgentContext(promptRoot, settings);
      if (agentContext.preferences.trim()) {
        memorySupplementalContext += `\n\n## Durable user preferences\n${agentContext.preferences.trim()}`;
      }
      if (hasAnyVisibleNoteTools(promptRoot)) {
        const hint = buildNotesNetworkSystemHint(promptRoot);
        if (hint) memorySupplementalContext += `\n\n${hint}`;
        try {
          const { buildNotesNetworkPrompt } = await import('../../memory/unified-memory');
          memorySupplementalContext += await buildNotesNetworkPrompt(2500, promptRoot, sessionId);
        } catch (err: unknown) {
          serverLog.debug(
            { err: err instanceof Error ? err.message : String(err) },
            'Notes DB may be unavailable — continuing without network context',
          );
        }
      }
      // Worktree Auto awareness: an in-place folder chat sees its sibling
      // chats each turn so the manager can decide to isolate before edits
      // collide. Dropped with memory context at shrink level 2.
      try {
        const promptSession = await this.deps.sessionStore()?.get(sessionId);
        if (promptSession && this.deps.sessionStore()!) {
          const siblings = await findSiblingChats({
            session: promptSession,
            sessions: this.deps.sessionStore()!,
            isRunning: (id) => this.host.isSessionRunning(id),
            archive: getContextArchive(),
          });
          const siblingSection = buildSiblingChatsPromptSection({
            siblings,
            worktreeMode: settings.worktreeMode,
          });
          if (siblingSection) memorySupplementalContext += `\n\n${siblingSection}`;
        }
      } catch (err: unknown) {
        serverLog.debug(
          { err: err instanceof Error ? err.message : String(err) },
          'Sibling-chat prompt context unavailable — continuing without it',
        );
      }
    }
    const managerWebSearchAvailable = shouldExposeWebSearchTool(
      settings.localWebSearch,
      this.deps.providers,
      provider.name,
      modelId,
    );
    const researchSupplementalContext =
      shrink >= 1
        ? ''
        : multiSourceResearchGuidance(settings.multiSourceResearch, managerWebSearchAvailable);
    let managerCompilation: ReturnType<typeof compilePrompt>;
    try {
      managerCompilation = compilePrompt({
        enforceSkillPreviewAdmission: true,
        role: 'manager',
        provider: provider.name,
        model: modelId,
        ...(reasoningLevel ? { reasoningLevel } : {}),
        ...(speedTier ? { speedTier } : {}),
        occupiedContextTokenUpperBound:
          estimateOccupiedContextTokenUpperBound(messages) +
          textTokenUpperBound(memorySupplementalContext) +
          textTokenUpperBound(researchSupplementalContext),
        reservedOutputTokens: reservedOutputByShrink[shrink] ?? 2048,
        requireVerifiedContextWindow: true,
        // The composer's context-window budget scales skill budgeting and the
        // capacity warnings; compilePrompt clamps it against the verified window.
        contextWindowOverride: this.deps.runtimes.peek(sessionId)?.contextWindowOverride,
        workingDirectory: promptRoot,
        taskContract: createTaskContract(taskGoal, {
          goalContext: this.deps.runtimes.peek(sessionId)?.goalContext,
        }),
        contextPaths: this.host.contextPaths(),
        delegation: buildDelegationPromptContext({
          managerModelAccess: settings.managerModelAccess,
          agentExecutionMode: settings.agentExecutionMode,
          interactionMode,
          providerStatuses: this.deps.providers.getStatus(),
          worktreeMode: settings.worktreeMode,
        }),
        interactionMode,
        permissionMode: settings.permissionMode,
        worktreeMode: settings.worktreeMode,
        criticMode: settings.criticGateEnabled ? resolveCriticMode(settings) : 'off',
        gitBranch: promptSessionBranch,
        skillSelection: {
          collisionChoices: this.deps.runtimes.peek(sessionId)?.skillCollisionChoices,
          pins: [
            ...(shrink >= 3 ? [] : alwaysPinnedSkills(interactionMode)),
            ...(shrink < 3 && settings.criticGateEnabled && resolveCriticMode(settings) === 'auto'
              ? ['critic-auto-selection']
              : []),
          ],
          // The agent's own feeder controls (manage_skill_feeding). A block
          // holds until the agent unblocks it or this chat is deleted/erased;
          // it survives idle-runtime disposal via the durable override.
          agentBlocked: this.host.blockedSkillsFor(sessionId),
          // Skills whose full text the agent already holds in its live context
          // are reminded only, never re-pasted. A context shrink or a fresh
          // conversation defers earlier tool results out of the window, so the
          // tracking is dropped and the feeder may re-feed them.
          ...(shrink === 0 && !forceFreshConversation
            ? {
                detailAlreadyInContext: [
                  ...(this.deps.runtimes.peek(sessionId)?.skillDetailInContext ?? []),
                ]
                  // History drops tool results between turns; only count a
                  // loaded skill while its text is still in these messages.
                  .filter(([, detail]) => toolResultsContain(messages, detail))
                  .map(([name]) => name),
              }
            : {}),
          // No skill budget is forced by default. An absent value lets the compiler
          // derive the allowance from the verified model window, which tightens on
          // its own as the conversation grows; only an explicit user setting caps it.
          ...(requestedSkillContextBudget(settings) !== undefined
            ? { contextBudget: requestedSkillContextBudget(settings) }
            : {}),
        },
      });
    } catch (compileError) {
      this.expireProcessDeadline(signal);
      signal?.throwIfAborted();
      if (
        compileError instanceof PromptContextWindowExceededError &&
        shrink < 3 &&
        !signal?.aborted
      ) {
        koryLog.warn(
          {
            sessionId,
            provider: provider.name,
            model: modelId,
            shrink,
            estimatedTokens: compileError.estimatedTokens,
            contextWindow: compileError.contextWindow,
          },
          'Compiled prompt exceeded verified context window — auto-shrinking and retrying',
        );
        const retried = await this.host.processManagerTurn(
          sessionId,
          modelId,
          provider,
          messages,
          ctx,
          signal,
          reasoningLevel,
          interactionMode,
          fastMode,
          speedTier,
          modelParameters,
          fusion,
          providerConversationRevision,
          forceFreshConversation,
          shrink + 1,
          imageInputMode,
        );
        if (retried.success) {
          const hints = this.deps.runtimes.get(sessionId).contextShrinkHints;
          const current = hints.get(shrinkHintKey) ?? 0;
          if (shrink + 1 > current) hints.set(shrinkHintKey, shrink + 1);
        }
        return retried;
      }
      throw compileError;
    }
    this.expireProcessDeadline(signal);
    signal?.throwIfAborted();
    {
      // Context changes invalidate what the agent still holds: after a shrink
      // or a fresh conversation the earlier load_skill_detail results are no
      // longer guaranteed to be in the window, so the feeder may re-feed them.
      const runtime = this.deps.runtimes.peek(sessionId);
      if (runtime && (shrink > 0 || forceFreshConversation) && runtime.skillDetailInContext.size) {
        runtime.skillDetailInContext.clear();
      }
    }
    this.deps.runtimes.get(sessionId).skillsFullInPrompt = new Set(
      managerCompilation.manifest.skills
        .filter((skill) => skill.representation === 'full')
        .map((skill) => skill.name),
    );
    this.host.emitCompilationWarnings(
      sessionId,
      managerCompilation.warnings,
      provider.name,
      modelId,
    );
    try {
      recordSkillUsage(
        promptRoot,
        managerCompilation.manifest.skills.map((skill) => skill.name),
      );
    } catch (error: unknown) {
      serverLog.debug(
        { error: error instanceof Error ? error.message : String(error) },
        'Skill usage health signal could not be recorded',
      );
    }
    if (shrink === 0) {
      // Skills are guidance delivered inside the system prompt, so no tool row
      // or message records them. One feed row per selected skill tells the user
      // which guidance shaped this turn — but only when the fed set actually
      // changes. Re-emitting the same set every turn made steady chats read as
      // if the feeder were stuffing the agent with skills it already ate.
      // Context-limit retries recompile the same turn, so only the first
      // compilation emits.
      const skillContentByName = new Map(
        managerCompilation.skillDelivery.skills.map((skill) => [skill.name, skill.promptText]),
      );
      const fedSkills = managerCompilation.manifest.skills.map(
        ({ name, representation, reason, source }) => ({
          name,
          representation,
          reason,
          source,
          ...(skillContentByName.has(name) ? { content: skillContentByName.get(name) } : {}),
        }),
      );
      // Key on the fed skill set only, never on representation: a
      // full<->reminder/minimal flip for a skill already in context is the
      // same guidance arriving again, and re-emitting it doubles the feed row.
      const fedKey = fedSkills
        .map((skill) => `${skill.name}@${skill.source ?? ''}`)
        .sort()
        .join('|');
      const runtime = this.deps.runtimes.get(sessionId);
      if (runtime.emittedSkillSetKey !== fedKey) {
        runtime.emittedSkillSetKey = fedKey;
        runtime.lastFedSkills = fedSkills.map((skill) => skill.name);
        this.deps.events.emitSkills(sessionId, fedSkills);
      }
    }
    let systemPrompt =
      managerCompilation.systemPrompt + memorySupplementalContext + researchSupplementalContext;
    // A chat that isolated itself keeps the merge-back instruction every turn:
    // the prompt is its durable reminder that the work must return to the folder.
    try {
      const autoIsolated = (await this.deps.sessionStore()?.get(sessionId))?.gitWorkspace
        ?.autoIsolated;
      if (autoIsolated) {
        systemPrompt += `\n\n${buildAutoIsolatedPromptSection(autoIsolated)}`;
      }
    } catch {
      /* The reminder is guidance, never a turn blocker. */
    }
    // The Critic model list is the manager's critic control surface, so it is
    // present in every mode that can run a review — not only Auto. Always mode
    // still lets the manager choose which enabled Critic reviews, and without
    // the list it could only guess a name.
    const criticMode = resolveCriticMode(settings);
    if (settings.criticGateEnabled && criticMode !== 'off') {
      const criticModels = this.host.criticModelChoices(promptRoot);
      const criticPolicy =
        criticMode === 'auto'
          ? 'A Critic runs only if you invoke it with request_critic_review; Koryphaios never starts one or asks you afterwards. If you decide a review is warranted, call request_critic_review before ending your turn — never mention the need in your response text, suggest the user request one, or defer it, because none of that triggers a review. Recommended: invoke it when there is material factual uncertainty, high-impact advice, risky or unverified changes, or a claim whose correctness is not clear from your evidence. Skip it for readiness checks, acknowledgements, and routine low-risk replies.'
          : 'A Critic review runs when your turn ends even without an invocation. Call request_critic_review with a model only when you want a specific enabled Critic to review.';
      systemPrompt +=
        `\n\n## Critic ${criticMode === 'auto' ? 'Auto' : 'models'}\n${criticPolicy} The review runs when your turn ends. When the user names a Critic, pass that provider:model. Otherwise prefer a model different from your own and your builders. ` +
        (criticModels.length
          ? `Enabled Critic models (${criticModels.length}): ${criticModels.slice(0, 40).join(', ')}${criticModels.length > 40 ? ', and more; any enabled provider:model is accepted' : ''}.`
          : 'No Critic model is listed; omit model.');
      const criticRoutingNotes = buildCriticRoutingNotes(
        this.deps.runtimes.peek(sessionId)?.failedCriticRoutes,
      );
      if (criticRoutingNotes) systemPrompt += `\n\n${criticRoutingNotes}`;
    }
    if (
      this.deps.runtimes.peek(sessionId)?.promptManifestHash !== managerCompilation.manifest.hash
    ) {
      this.deps.runtimes.get(sessionId).promptManifestHash = managerCompilation.manifest.hash;
      const manifest = managerCompilation.manifest;
      // Manifest provenance is operational diagnostics, not conversation. Keep
      // it in structured logs; surfacing its path/hash payload in the feed made
      // normal chats unreadable and caused needless rendering work.
      koryLog.debug(
        {
          sessionId,
          promptVersion: manifest.version,
          providerAdapter: manifest.providerAdapter,
          promptManifestHash: manifest.hash,
          instructionCount: manifest.instructions.length,
          skillCount: manifest.skills.length,
          conflictCount: manifest.conflicts.length,
        },
        'Prompt manifest applied',
      );
    }
    // Chars contributed by injected memory/notes — tracked separately so the
    // context-usage bar can show memory as its own segment.
    const memoryChars = memorySupplementalContext.length;

    // Keep the provider declaration universe byte-stable across turn-level
    // eligibility changes. Runtime policy below decides which declared tools
    // may actually execute without rewriting the prompt-cache tool prefix.
    const { ensureProjectMcpServers } = await import('../../mcp/server-service');
    await ensureProjectMcpServers(promptRoot);
    const declaredManagerTools = this.deps.tools.getToolDefsForRole('manager', promptRoot);
    let allowedManagerTools = filterToolDefsForNotesPermissions(declaredManagerTools, promptRoot);
    if (!managerWebSearchAvailable) {
      allowedManagerTools = allowedManagerTools.filter((t) => t.name !== 'web_search');
    }
    // The strict read-only catalog is reserved for internal anchored turns
    // (regeneration branches and fresh-conversation research). User-facing Plan
    // mode is an interaction posture, not a permission setting: it keeps the
    // full catalog and lets the active permission preset govern execution while
    // the pinned plan-mode skill carries the behavioral contract.
    if (forceFreshConversation) {
      const allowed = new Set([
        'list_mcp_tools',
        'describe_capabilities',
        'git_inspect',
        'rename_session',
        'set_chat_mode',
        'read_file',
        'grep',
        'glob',
        'ls',
        'diff',
        'web_search',
        'web_fetch',
        'view_image',
        'ask_user',
        'suggest_next_step',
        'search_notes',
        'recall_notes',
        'retrieve_note_context',
        'list_notes',
        'get_note_backlinks',
        'get_note_graph_summary',
        'get_note_properties',
        'query_note_base',
        'render_note',
        'load_skill_detail',
        // Conversation control-plane: reshapes what the feeder injects, never
        // the workspace.
        'manage_skill_feeding',
        // Read-only so an anchored turn can account for work already in flight.
        'list_checklists',
        'read_checklist',
        'request_critic_review',
      ]);
      allowedManagerTools = allowedManagerTools.filter((tool) => allowed.has(tool.name));
      systemPrompt +=
        '\n\nREAD-ONLY TOOL POLICY IS ENFORCED BY THE HOST. Answer the user request using the supplied conversation and available read-only tools. You cannot edit project files, run shell commands, commit, create pull requests, delegate, or write Notes.';
    }

    const supportsControlPlaneTools = supportsKoryControlPlaneTools(provider.name);
    if (!supportsControlPlaneTools) {
      // Native CLI harnesses may execute and report their own tools, but cannot
      // call back into Kory's control plane. This provider-level capability is
      // stable, so it remains the one boundary where Kory schemas are omitted.
      systemPrompt +=
        '\n\n• This native CLI harness cannot invoke Kory control-plane tools in this build. Do not claim to delegate, ask Kory for input, or run a Kory-managed tool; complete only work the native harness can actually perform.';
    }

    // Agent execution mode (the composer pill, persisted in agent settings): gate delegation.
    //  • single → never delegate (remove the tool entirely — guaranteed solo)
    //  • multi  → actively prefer delegating substantial coding to specialist workers
    //  • auto   → Kory decides per-task (default)
    const execMode = settings.agentExecutionMode ?? 'auto';
    if (execMode === 'single') {
      allowedManagerTools = allowedManagerTools.filter((t) => t.name !== 'delegate_to_worker');
      systemPrompt +=
        '\n\n• AGENT MODE: SOLO — Do NOT delegate. Complete the entire task yourself; delegate_to_worker is unavailable this turn.';
    } else if (execMode === 'multi') {
      systemPrompt +=
        '\n\n• AGENT MODE: MULTI-AGENT — Host-enforced for non-trivial work. Decompose the task into independent workstreams and delegate them to specialist workers. Issue multiple delegate_to_worker calls in the same turn whenever at least two workstreams can proceed independently, then synthesize the results. Questions and genuinely tiny mechanical edits may stay direct; all other work must use at least one worker.';
    }
    if (supportsControlPlaneTools) {
      const intentInterviewGuidance: Record<'off' | 'adaptive' | 'deep', string> = {
        off: '\n\n• CLARIFYING QUESTIONS: OFF — The user prefers that you start right away. Make reasonable, stated assumptions and call ask_user only when you genuinely cannot proceed without their decision.',
        adaptive:
          '\n\n• CLARIFYING QUESTIONS: ADAPTIVE — Ask freely. Whenever you are confused, the request is ambiguous or underspecified, or two reasonable approaches would produce materially different results, call ask_user rather than guessing. A short look at the relevant code first makes the question specific.',
        deep: '\n\n• CLARIFYING QUESTIONS: DEEP — Before starting any non-trivial task, inspect the relevant code, then interview the user: call ask_user for each of the 1-3 decisions that would most change the approach, one decision per call, before you begin. Keep asking whenever new ambiguity appears.',
      };
      systemPrompt += intentInterviewGuidance[settings.intentInterview ?? 'adaptive'];
      // The Codebuff SDK adapter exposes its own custom-tool list, which does
      // not carry this tool; never tell its model to call it.
      if (
        provider.name !== 'codebuff' &&
        allowedManagerTools.some((tool) => tool.name === NEXT_STEP_TOOL)
      ) {
        systemPrompt += NEXT_STEP_GUIDANCE;
      }
    }
    ctx.allowedToolNames = supportsControlPlaneTools
      ? new Set(allowedManagerTools.map((tool) => tool.name))
      : new Set<string>();

    let tools = [] as typeof declaredManagerTools;
    if (supportsControlPlaneTools && declaredManagerTools.length > 0) {
      // Keep real input shapes available until emergency context recovery.
      // Only OpenAI supports restricting a stable catalog by name. On other
      // transports offer only currently executable tools.
      tools = buildExposedToolset(
        provider.name === 'openai' ? declaredManagerTools : allowedManagerTools,
        shrink >= 3 ? 'emergency' : 'typed',
      );
      ctx.validateToolInput = true;
      if (shrink >= 3) {
        // Emergency level: keep only the tools a dropped-context turn needs to
        // read state, record goal evidence, and pull context back.
        const essential = new Set([
          'ask_user',
          'describe_capabilities',
          'suggest_next_step',
          'rename_session',
          'set_chat_mode',
          'read_file',
          'grep',
          'glob',
          'ls',
          'fetch_context',
          'read_session',
          'request_critic_review',
          'prune_context',
          'load_skill_detail',
          // Goal Mode's evidence gate is driven entirely by update_goal. A
          // context-emergency turn that cannot advertise it stalls the driver
          // with evidence_missing, so these stay reachable at every shrink level.
          'create_goal',
          'update_goal',
          'create_workflow_draft',
          'update_workflow',
          'start_workflow',
          'list_workflows',
        ]);
        tools = tools.filter((tool) => essential.has(tool.name)) as typeof tools;
      }
    } else {
      ctx.validateToolInput = false;
    }
    // The legacy Codebuff SDK receives its separate custom-tool list, not
    // this registry catalog. Do not advertise an unsupported inventory there.
    ctx.capabilityToolNames = new Set(
      tools
        .filter((tool) => provider.name !== 'codebuff' || tool.name !== 'describe_capabilities')
        .map((tool) => tool.name),
    );
    ctx.capabilityProvider = provider.name;
    if (
      ctx.capabilityToolNames.has('describe_capabilities') &&
      decideToolPermission(ctx.permissionPolicy, 'describe_capabilities').action !== 'deny'
    )
      systemPrompt +=
        '\n\nUse describe_capabilities to discover current Kory tools, exact schemas, and action approval previews. Availability is not authorization.';
    if (provider.name === 'codebuff')
      systemPrompt +=
        '\n\nThe legacy Codebuff SDK exposes a restricted custom-tool catalog. Kory capability inventory is not available on that adapter; use only the delivered SDK tool names.';
    // If "fallback", we keep it in the list. The model can choose to use it if its native search fails or is unavailable.

    const projectContext = await projectCoordinationContext(
      sessionId,
      this.deps.managerIdentity().id,
      'manager',
      provider.name,
      modelId,
    );
    if (projectContext) systemPrompt += '\n\n' + projectContext;
    // Mention only host-issued IDs here. Never promote untrusted worker text
    // to a system instruction. An explicit join claims the pending reminder.
    const active = this.deps.runtimes.peek(sessionId);
    const batchIds = active?.asyncChildren.queuedBatchIds() ?? [];
    if (
      active &&
      batchIds.length &&
      !active.asyncDeliveryHeld &&
      !agentSteeringStore.state(sessionId, this.deps.managerIdentity().id).paused
    ) {
      const ids = batchIds
        .flatMap((id) => active.asyncChildren.queuedBatch(id).map((child) => child.agentId))
        .slice(0, 50);
      systemPrompt +=
        '\n\nBackground results are ready from ' +
        ids.join(', ') +
        '. Call wait_for_agents with these agentIds to read them now if relevant. Unread results will be delivered after this turn. Continue the current task.';
    }
    const providerContext = providerMemoryContext(this.deps.providers);
    if (providerContext) systemPrompt += '\n\n' + providerContext;
    const dispatchMessages =
      shrink >= 2
        ? messages.map((message) =>
            message.toolContextFallback === undefined
              ? message
              : { ...message, content: message.toolContextFallback },
          )
        : messages;
    let providerMessages = this.host.toProviderMessages(dispatchMessages, provider.name);
    if (shrink >= 2 || providerMessages.some(isContextCheckpointMessage)) {
      systemPrompt += `\n\nEarlier conversation details are available through read_session for chat ${sessionId}. Set includeTools and page back with the returned before cursor. Use fetch_context with messageId and callId to read exact results.`;
    }
    if (shrink >= 2) {
      // Small routes cannot carry full tool history. Keep text-only
      // user/assistant turns (no tool_calls or tool results, so no orphan
      // tool-message errors) and let the model pull detail on demand via
      // fetch_context. Level 3 keeps only the latest exchange.
      const keep = shrink >= 3 ? 2 : 6;
      const checkpoint = providerMessages.findLast(isContextCheckpointMessage);
      const textOnly = providerMessages
        .filter(
          (m) =>
            (m.role === 'user' || m.role === 'assistant') &&
            typeof m.content === 'string' &&
            m !== checkpoint,
        )
        .map((m): ProviderMessage => ({
          role: m.role,
          content: m.content,
          producerProvider: m.producerProvider,
          reasoningContent: m.reasoningContent,
        }))
        .slice(-keep);
      providerMessages = textOnly.length > 0 ? textOnly : [{ role: 'user', content: taskGoal }];
      if (checkpoint && typeof checkpoint.content === 'string') {
        providerMessages.unshift({
          ...checkpoint,
          content: checkpoint.content.slice(0, shrink >= 3 ? 1_200 : 2_400),
        });
      }
    }
    // Estimated context composition at dispatch (chars/4) — segment ratios for
    // the context-usage bar; the provider's usage_update stays the real total.
    // Agentic CLI harnesses (claude/grok/antigravity) run their OWN tools —
    // Koryphaios tool schemas are never sent to them, so counting our defs as
    // "Tools" misattributes the CLI's harness overhead. Their real overhead
    // stays in cli-harness when their individual schema sizes are unavailable.
    // Chat = user + assistant text only. Tools = tool definitions + all tool
    // calls/results in the history. Keep them strictly separate in the bar.
    const msgSplit = estimateProviderMessagesChars(providerMessages);
    const toolDefsChars = hasOpaqueContextHarness(provider.name)
      ? 0
      : JSON.stringify(tools ?? []).length;
    // Skill guidance promptText ships inside managerCompilation.systemPrompt:
    // carve it out (resolver totalContextCost) so the bar shows Skills instead
    // of inflating System. Research guidance is memory-like supplemental
    // context, not base system — charge it to Memory.
    const researchChars = researchSupplementalContext.length;
    const skillsChars = Math.max(
      0,
      Math.min(
        managerCompilation.manifest.skillContextCost ?? 0,
        Math.max(0, systemPrompt.length - memoryChars - researchChars),
      ),
    );
    const contextBreakdown: ContextBreakdown = {
      system: Math.ceil(
        Math.max(0, systemPrompt.length - memoryChars - researchChars - skillsChars) / TOKEN_CHARS,
      ),
      memory: Math.ceil((memoryChars + researchChars) / TOKEN_CHARS),
      skills: Math.ceil(skillsChars / TOKEN_CHARS),
      tools: Math.ceil((toolDefsChars + msgSplit.tools) / TOKEN_CHARS),
      chat: Math.ceil(msgSplit.chat / TOKEN_CHARS),
      // Generated output is unknown until the provider usage report lands;
      // emitUsageUpdate/persistCompletedManagerUsage patch this post-dispatch.
      output: 0,
    };

    const estTokens =
      contextBreakdown.system +
      contextBreakdown.memory +
      contextBreakdown.skills +
      contextBreakdown.tools +
      contextBreakdown.chat +
      contextBreakdown.output;
    // This is deliberately a chars/4 planning estimate, not a token count.
    // Do not mark it provider-known or let the UI present it as truth. A
    // provider/CLI usage event replaces it as soon as one is available.
    this.host.emitUsageUpdate(
      sessionId,
      this.deps.managerIdentity().id,
      modelId,
      provider.name,
      estTokens,
      0,
      false,
      contextBreakdown,
      undefined,
      true, // estimated until the provider reports authoritative usage
      this.deps.runtimes.peek(sessionId)?.contextWindowOverride,
    );

    // Context self-awareness: tell the model what its window looks like and
    // what's prunable, so it can decide on its own to free space or compact.
    // Skipped on shrunk retries — it is pure overhead on a route that already
    // reported it cannot fit the full prompt.
    if (shrink < 1 && settings.contextSelfAwareness !== false) {
      const k = (n: number) => `${(n / 1000).toFixed(1)}k`;
      const win = this.host.resolveEffectiveSessionContextWindow(sessionId, modelId, provider.name);
      const pct = win.contextWindow ? Math.round((estTokens / win.contextWindow) * 100) : null;
      const activePolicies = {
        ...Object.fromEntries(
          Object.entries(settings.toolContextPolicies ?? {}).filter(([, mode]) => mode !== 'full'),
        ),
        ...Object.fromEntries(this.deps.runtimes.peek(sessionId)?.toolContextOverrides ?? []),
      };
      const policySummary = Object.entries(activePolicies)
        .map(([tool, mode]) => `${tool}=${mode}`)
        .join(', ');
      const bulky = messages
        .filter(
          (m): m is InternalMessage & { archiveId: string; content: string } =>
            m.role === 'tool' &&
            typeof (m as { archiveId?: string }).archiveId === 'string' &&
            !(m as { pruneApplied?: boolean }).pruneApplied &&
            typeof m.content === 'string' &&
            m.content.length > 400,
        )
        .map((m) => ({ id: m.archiveId, tok: Math.ceil(m.content.length / TOKEN_CHARS) }))
        .sort((a, b) => b.tok - a.tok)
        .slice(0, 5);
      systemPrompt +=
        `

[CONTEXT STATUS] ~${k(estTokens)} tokens in your context` +
        (pct !== null ? ` (~${pct}% of a ${k(win.contextWindow!)} window)` : '') +
        ` — system ${k(contextBreakdown.system)}, memory ${k(contextBreakdown.memory)}, skills ${k(contextBreakdown.skills)}, tools ${k(contextBreakdown.tools)}, chat/tool-results ${k(contextBreakdown.chat)}.` +
        (bulky.length
          ? ` Largest prunable tool outputs: ${bulky.map((b) => `${b.id} (~${k(b.tok)})`).join(', ')}.`
          : '') +
        (policySummary ? ` Tool-context policies in effect: ${policySummary}.` : '') +
        ` You own this window: fetch_context with no arguments lists everything you did (with timestamps); ` +
        `manage_context is the full control — report, hide a result (name/time/size only), summarize one ` +
        `with your own text or a model-written summary, restore it, set a per-tool mode for this chat, ` +
        `or compact now instead of waiting for the automatic threshold; ` +
        `prune_context drops outputs you no longer need (always recoverable). ` +
        `Use these controls proactively on bulky or no-longer-needed tool output instead of waiting ` +
        `for the window to fill. Whenever you hide, summarize, prune or compact anything, say what ` +
        `you cleaned up (tool names or archive ids) in your next user-facing update so the cleanup ` +
        `is visible in the chat. Old or oversized tool outputs can also be stubbed automatically ` +
        `between requests, so a falling token count is normally this harness reclaiming space, not ` +
        `a provider or metering fault` +
        (pct !== null && pct >= 70
          ? `. Note: your context is filling up. It's your call — prune or hide bulky outputs, summarize what you still need, compact early with manage_context, or keep going if you're nearly done.`
          : `.`);
    }

    // The composer's reasoning tier MUST reach the provider — this was silently
    // dropped for the main chat turn (only worker threads forwarded it).
    const resolvedReasoning =
      reasoningLevel === 'auto'
        ? determineAutoReasoningLevel(
            typeof messages[messages.length - 1]?.content === 'string'
              ? (messages[messages.length - 1].content as string)
              : '',
          )
        : reasoningLevel;
    const normalizedReasoning = normalizeReasoningLevel(provider.name, modelId, resolvedReasoning);
    // The composer's speed tier follows the same path — plus the retired
    // boolean's one-time normalization for callers that never learned
    // `speedTier` (OpenAI fast = the `priority` service tier).
    const normalizedSpeedTier = normalizeSpeedTier(provider.name, speedTier, fastMode);
    const permissionPolicy = resolveToolPermissionPolicy(
      settings,
      interactionMode,
      forceFreshConversation,
    );

    const runtime = new TurnRuntime({
      providers: this.deps.providers,
      lifecycle: this.deps.runLifecycle,
      assertActive: (owner) => {
        this.host.assertRunHandleActive(owner);
        const durable = this.deps.runCoordinator()?.get(owner.sessionId);
        if (this.deps.runCoordinator()! && !durableRunOwnsTurn(durable, owner.runId)) {
          throw new TurnOwnershipLostError();
        }
        // The runtime rechecks its merged signal outside this ownership callback.
        // Expire without throwing here so a timeout is not mislabeled as stale ownership.
        this.expireProcessDeadline(signal);
      },
      archive: getContextArchive(),
      processes: processSupervisor,
      consumeBridgeToolEcho: (sid, name, input, output) =>
        this.host.consumeBridgeToolEcho?.(sid, name, input, output) ?? { emitted: false },
    });
    let failure: Error | undefined;
    const agentId = this.deps.managerIdentity().id;
    const session = this.deps.runtimes.get(sessionId);
    const route = session.managerContinuationRoute;
    const accountId = session.recipientSelection
      ? session.recipientSelection.provider === provider.name
        ? session.recipientSelection.accountId
        : provider.config?.activeAccountId
      : (session.selectedAccountId ??
        (route?.preferredModel === `${provider.name}:${modelId}`
          ? route.accountId
          : provider.config?.activeAccountId));
    if (
      session.recipientSelection?.provider === provider.name &&
      !accountId &&
      provider.config?.activeAccountId
    ) {
      throw new Error(
        'Choose an account in the receiving chat before dispatching to this provider.',
      );
    }
    // A permitted fallback hop may have changed the effective route.
    // Secondary tools must use the same account and model that requested them.
    ctx.activeProvider = provider.name;
    ctx.activeModel = modelId;
    ctx.activeAccountId = accountId;
    const streamWorkingDirectory = await this.host.resolveSessionWorkingDirectory(sessionId);
    this.expireProcessDeadline(signal);
    signal?.throwIfAborted();
    const onSteeringReady = bindSteering(this.deps.runtimes.get(sessionId), agentId, sessionId, {
      runId: handle.runId,
      provider: provider.name,
      model: modelId,
      signal,
      options: {
        accountId,
        reasoningLevel,
        speedTier: normalizedSpeedTier,
        fastMode,
        modelParameters,
        fusion,
        interactionMode,
        imageInputMode,
        contextWindow: this.deps.runtimes.peek(sessionId)?.contextWindowOverride,
      },
      responseId: this.deps.events.transcript.currentMessageId(sessionId),
      record: (commandId, content) => {
        messages.push({ role: 'user', content });
        this.host.emitWSMessage(sessionId, 'stream.steering', { agentId, commandId, content });
      },
    });
    const result = await runtime
      .stream({
        handle,
        agentId: this.deps.managerIdentity().id,
        messageId: this.deps.events.transcript.currentMessageId(sessionId),
        provider: provider.name,
        effects: {
          emit: (type, payload) => this.host.emitWSMessage(sessionId, type, payload),
          heartbeat: (phase) => this.host.setHeartbeatPhase(sessionId, phase),
          fileEdit: (...args) => this.host.streamAgentFileEdit(ctx, ...args),
          usage: (usage) =>
            this.host.emitUsageUpdate(
              sessionId,
              this.deps.managerIdentity().id,
              modelId,
              provider.name,
              usage.tokensIn,
              usage.tokensOut,
              usage.usageKnown,
              {
                ...contextBreakdown,
                tools: contextBreakdown.tools + (usage.nativeToolContextTokens ?? 0),
              },
              usage.cachedInputTokens,
              usage.estimated,
              this.deps.runtimes.peek(sessionId)?.contextWindowOverride,
              usage.cacheWriteInputTokens,
            ),
          loopDetected: (detection: OutputLoopDetection) => {
            void this.host
              .getActiveSession(sessionId)
              .then((session) => {
                const sessionName = session?.title?.trim() || 'Untitled conversation';
                this.deps.events.emitNotification(
                  sessionId,
                  'warning',
                  `Session "${sessionName}" stopped due to looping output.`,
                );
                koryLog.warn(
                  {
                    sessionId,
                    sessionName,
                    repeatedUnitLength: detection.unitLength,
                    repetitions: detection.repetitions,
                  },
                  'Stopped provider output loop',
                );
              })
              .catch(() => {
                this.deps.events.emitNotification(
                  sessionId,
                  'warning',
                  'Session stopped due to looping output.',
                );
              });
          },
        },
        cancel: (reason) => {
          const controller = this.deps.runtimes.peek(sessionId)?.abort;
          if (controller && !controller.signal.aborted) controller.abort(reason);
        },
        request: {
          onSteeringReady,
          requiredProvider: provider.name,
          exactRecipientRoute: !!session.recipientSelection,
          model: modelId,
          accountId,
          systemPrompt,
          messages: providerMessages,
          tools,
          ...(supportsControlPlaneTools && {
            allowedToolNames: [...(ctx.allowedToolNames ?? [])].sort(),
          }),
          maxTokens: reservedOutputByShrink[shrink] ?? 2048,
          signal,
          ...(normalizedReasoning !== undefined && { reasoningLevel: normalizedReasoning }),
          ...(normalizedSpeedTier !== undefined && { speedTier: normalizedSpeedTier }),
          ...(modelParameters !== undefined && { modelParameters }),
          ...(fusion !== undefined && { fusion }),
          ...(imageInputMode === 'allow' && {
            imageInputOverride: { provider: provider.name, model: modelId },
          }),
          // Agentic CLI providers (claude-code) run + edit files in the session's project directory.
          workingDirectory: streamWorkingDirectory,
          sessionId,
          providerConversationRevision,
          ...(forceFreshConversation && { forceFreshConversation: true }),
          harnessRole: 'manager',
          harnessAgentId: agentId,
          permissionMode: permissionPolicy.mode as AgentSettings['permissionMode'],
          promptManifestHash: managerCompilation.manifest.hash,
          taskContractHash: managerCompilation.manifest.taskContractHash,
          promptCache: managerCompilation.promptCache,
          promptCacheKeepaliveMode: settings.promptCacheKeepaliveMode,
          cacheLaneKind: 'manager',
          sandbox: SANDBOX_PRESETS.readonly,
        },
      })
      .catch((error: unknown): TurnStreamResult => {
        if (!(error instanceof TurnStreamFailure)) throw error;
        // Strip the partial payload from the error propagated to outer logging.
        failure = error.replayBlocked
          ? new ProviderReplayBlocked(error.message)
          : new Error(error.message);
        return error.partial;
      })
      .finally(() => onSteeringReady(null));

    // The route rejected the full prompt (custom conduit gateways 413 even on
    // a one-word message). Shrink skills/memory/tools/history one level and
    // retry — the intermediate 413 is hidden from the user feed and only a
    // subtle system.info notes the retry. Deferred context (fetch_context,
    // load_skill_detail, request_tools) stays available on demand.
    if (
      failure &&
      // A rejected oversized prompt can be made smaller. Never replay a
      // request that already produced text or performed a native tool.
      turnProducedNoOutput(result) &&
      isContextLimitFailureMessage(failure.message) &&
      shrink < 3 &&
      !signal?.aborted
    ) {
      koryLog.warn(
        { sessionId, provider: provider.name, model: modelId, shrink },
        'Model route reported a context limit — auto-shrinking and retrying without surfacing the raw error',
      );
      this.host.emitWSMessage(sessionId, 'system.info', {
        message: `The model route reported a context limit, so Koryphaios retried with a smaller context (level ${shrink + 1}/3). Background skills, memory, and older history were deferred — they reappear on demand via fetch_context, load_skill_detail, and request_tools.`,
      });
      const retried = await this.host.processManagerTurn(
        sessionId,
        modelId,
        provider,
        messages,
        ctx,
        signal,
        reasoningLevel,
        interactionMode,
        fastMode,
        speedTier,
        modelParameters,
        fusion,
        providerConversationRevision,
        forceFreshConversation,
        shrink + 1,
        imageInputMode,
      );
      if (retried.success)
        this.deps.runtimes.get(sessionId).contextShrinkHints.set(shrinkHintKey, shrink + 1);
      return retried;
    }
    // Fallback chain: a failure before any output retries this same turn on the
    // next connected step. Nothing reached the transcript, so nothing duplicates.
    if (
      failure &&
      !(failure instanceof ProviderReplayBlocked) &&
      !signal?.aborted &&
      turnProducedNoOutput(result)
    ) {
      const outcome = this.host.tryManagerFallbackHop(
        sessionId,
        { model: modelId, provider: provider.name },
        failure,
      );
      if (outcome?.kind === 'hop') {
        const retried = await this.host.processManagerTurn(
          sessionId,
          outcome.model,
          outcome.provider,
          messages,
          ctx,
          signal,
          outcome.reasoningLevel ?? reasoningLevel,
          interactionMode,
          fastMode,
          speedTier,
          modelParameters,
          fusion,
          providerConversationRevision,
          forceFreshConversation,
          shrink,
          imageInputMode,
        );
        retried.fallbackRoute ??= {
          model: outcome.model,
          provider: outcome.provider,
          reasoningLevel: outcome.reasoningLevel ?? reasoningLevel,
        };
        return retried;
      }
      if (outcome?.kind === 'exhausted')
        failure = new Error(`${failure.message}\n\n${outcome.summary}`);
    }
    if (!failure && shrink > 0)
      this.deps.runtimes.get(sessionId).contextShrinkHints.set(shrinkHintKey, shrink);

    const {
      content: assistantContent,
      completedToolCalls,
      observedNativeTool,
      finishReason,
    } = result;
    const {
      tokensIn,
      tokensOut,
      usageKnown,
      estimated: usageEstimated,
      cachedInputTokens,
      cacheWriteInputTokens,
    } = result.usage;

    const completedBreakdown: ContextBreakdown = {
      ...contextBreakdown,
      tools: contextBreakdown.tools + (result.usage.nativeToolContextTokens ?? 0),
    };
    // Reconcile prefix estimates down when chars/4 overstates the input. Do
    // not scale them up: unknown provider/harness history is not a warm prefix.
    const dispatchInputTokens = estTokens;
    const standingContextTokens = Math.floor(
      (contextBreakdown.system +
        contextBreakdown.memory +
        contextBreakdown.skills +
        Math.ceil(toolDefsChars / TOKEN_CHARS)) *
        Math.min(1, tokensIn / Math.max(1, dispatchInputTokens)),
    );
    const reservedOutputTokens = reservedOutputByShrink[shrink] ?? 2048;

    appendToolExchange(
      messages,
      {
        role: 'assistant',
        content: assistantContent,
        producerProvider: provider.name,
        reasoningContent: result.reasoningContent,
      },
      completedToolCalls,
      result.rejectedToolCalls,
    );

    if (completedToolCalls.length > 0) {
      return {
        success: !failure,
        failure,
        content: assistantContent,
        usage: {
          tokensIn,
          tokensOut,
          usageKnown,
          estimated: usageEstimated,
          skillContextCostChars: managerCompilation.manifest.skillContextCost,
          standingContextTokens,
          reservedOutputTokens,
          ...(usageKnown
            ? { cachedInputTokens, cacheWriteInputTokens, breakdown: completedBreakdown }
            : {}),
        },
        completedToolCalls,
        observedNativeTool,
        loopDetected: result.loopDetected,
        finishReason,
      };
    }
    return {
      success: !failure && assistantContent.length > 0,
      needsToolRepair: Boolean(result.rejectedToolCalls?.length),
      failure,
      content: assistantContent,
      usage: {
        tokensIn,
        tokensOut,
        usageKnown,
        estimated: usageEstimated,
        skillContextCostChars: managerCompilation.manifest.skillContextCost,
        standingContextTokens,
        reservedOutputTokens,
        ...(usageKnown
          ? { cachedInputTokens, cacheWriteInputTokens, breakdown: completedBreakdown }
          : {}),
      },
      observedNativeTool,
      loopDetected: result.loopDetected,
      finishReason,
    };
  }

  /**
   * Surface a file edit an AGENTIC provider (claude-code) already performed, via the live
   * diff preview pipeline (stream.file_delta/file_complete) + change tracking. The agent
   * did the write; we only display it.
   */
  streamAgentFileEdit(
    ctx: ToolContext,
    path: string,
    content: string,
    operation: 'create' | 'edit',
    oldStr?: string,
  ): void {
    // CLI harnesses (grok/antigravity) hand us the COMPLETE file in one shot —
    // no per-token stream. To get the Cursor-style live reveal instead of the
    // file popping in whole, chunk it into progressive deltas over a short,
    // capped window (~1.2s max) — non-blocking so the agent never waits.
    const REVEAL_MS = 1200;
    const MIN_STEP_MS = 40;
    const firstDelta = operation === 'edit' && oldStr !== undefined ? { oldStr } : {};

    if (!content || content.length < 200) {
      // Tiny edits: not worth animating.
      ctx.emitFileEdit?.({
        path,
        delta: content,
        totalLength: content.length,
        operation,
        ...firstDelta,
      });
      ctx.emitFileComplete?.({ path, totalLines: content.split('\n').length, operation });
    } else {
      const steps = Math.max(4, Math.min(30, Math.round(REVEAL_MS / MIN_STEP_MS)));
      const chunkSize = Math.ceil(content.length / steps);
      const stepMs = Math.max(MIN_STEP_MS, Math.round(REVEAL_MS / steps));
      let sent = 0;
      let first = true;
      const emitNext = () => {
        if (sent >= content.length) {
          ctx.emitFileComplete?.({ path, totalLines: content.split('\n').length, operation });
          return;
        }
        const chunk = content.slice(sent, sent + chunkSize);
        sent += chunk.length;
        ctx.emitFileEdit?.({
          path,
          delta: chunk,
          totalLength: sent,
          operation,
          ...(first ? firstDelta : {}),
        });
        first = false;
        setTimeout(emitNext, stepMs).unref?.();
      };
      emitNext();
    }

    ctx.recordChange?.({
      path,
      linesAdded: content ? content.split('\n').length : 0,
      linesDeleted: oldStr ? oldStr.split('\n').length : 0,
      operation,
    });
  }

  async gateNoteToolCall(
    sessionId: string,
    tc: CompletedToolCall,
    ctx: ToolContext,
  ): Promise<ToolCallOutput | null> {
    if (!isNoteToolName(tc.name)) return null;
    const check = checkNoteToolPermission(tc.name, ctx.settingsRoot ?? ctx.workingDirectory, {
      mode: ctx.permissionPolicy?.mode,
    });
    if (!check.allowed)
      return {
        callId: tc.id,
        name: tc.name,
        output: `Unknown or blocked note tool: ${tc.name}`,
        isError: true,
        durationMs: 0,
      };
    // ToolRegistry owns the single approval prompt and invocation-bound receipt.
    return null;
  }

  /** Archive a bounded, redacted manager-tool preview for fetch_context. */
  async archiveToolResult(
    sessionId: string,
    tc: CompletedToolCall,
    toolResult: ToolCallOutput,
    messageId?: string,
  ): Promise<string | undefined> {
    // The context meta-tools manage the archive; archiving them is noise.
    if (tc.name === 'fetch_context' || tc.name === 'prune_context' || tc.name === 'manage_context')
      return undefined;
    const archive = getContextArchive();
    if (!archive) return undefined;
    try {
      let inputSummary = '';
      try {
        inputSummary = JSON.stringify(tc.input ?? {});
      } catch (err: unknown) {
        serverLog.debug(
          { err: err instanceof Error ? err.message : String(err) },
          'Unstringifiable tool call input',
        );
      }
      return await archive.record(
        sessionId,
        tc.name === 'bash' || tc.name === 'shell_manage' ? 'terminal' : 'tool_result',
        `${tc.name} ${inputSummary.slice(0, 140)}`,
        toolResult.output ?? '',
        toolResult.isError,
        inputSummary,
        undefined,
        messageId,
      );
    } catch (err: unknown) {
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed to record tool call in context archive',
      );
      return undefined;
    }
  }

  /**
   * Build the `role: 'tool'` message that enters the MODEL's context.
   *
   * Single source of truth for the two properties that keep the window bounded:
   *  - the 30k output cap (a megabyte build log would blow the window and made
   *    the context bar spike absurdly), and
   *  - the `archiveId`/`archiveTurn` metadata that `applyContextPruning`
   *    requires before it may reclaim the message.
   *
   * Both the main tool loop and the final-answer continuation must go through
   * here; when they diverged, continuation results were uncapped and
   * permanently unprunable.
   */
  buildManagerToolMessage(
    tc: CompletedToolCall,
    toolResult: ToolCallOutput,
    archiveId: string | undefined,
    turnCount: number,
    outputOverride?: string,
  ): InternalMessage {
    const TOOL_OUTPUT_CONTEXT_CAP = 30_000;
    const cappedResult =
      outputOverride === undefined && (toolResult.output?.length ?? 0) > TOOL_OUTPUT_CONTEXT_CAP
        ? {
            ...toolResult,
            // Capping must not turn a JSON tool result into unparseable text:
            // a Critic parses `delegate_to_worker` receipts, for example.
            output: capToolOutputForContext(toolResult.output, TOOL_OUTPUT_CONTEXT_CAP, archiveId),
          }
        : toolResult;
    const finalResult =
      outputOverride === undefined ? cappedResult : { ...toolResult, output: outputOverride };
    const toolMsg: InternalMessage = {
      role: 'tool',
      content: JSON.stringify(withoutToolImages(finalResult)),
      tool_call_id: tc.id,
    };
    if (archiveId) Object.assign(toolMsg, { archiveId, archiveTurn: turnCount });
    return toolMsg;
  }

  /**
   * Apply this chat's tool-context policy to one tool result before it enters
   * the agent's context. The full output has already been archived, so
   * `hidden` and `summary` only change what the model sees.
   */
  async buildContextualToolMessage(input: {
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
    /** A Worker's or Critic's private `manage_context` state. Absent means the
     *  chat's session runtime, which is what the Manager uses. */
    state?: ThreadToolContextState;
  }): Promise<InternalMessage> {
    const { tc, toolResult, archiveId, turnCount } = input;
    const runtime = this.deps.runtimes.peek(input.sessionId);
    const summaries = input.state ? input.state.summaries : runtime?.toolSummaries;
    const overrides = input.state ? input.state.overrides : runtime?.toolContextOverrides;
    const output = toolResult.output ?? '';
    const ts = Date.now();

    // An agent-authored (or previously generated) summary always wins; it is
    // the cheapest representation and reflects what the agent decided to keep.
    const existing = archiveId ? summaries?.get(archiveId) : undefined;
    if (existing) {
      return this.host.buildManagerToolMessage(
        tc,
        toolResult,
        archiveId,
        turnCount,
        `${renderSummaryHeader({
          toolName: tc.name,
          outputChars: output.length,
          ts: existing.ts,
          ...(archiveId ? { archiveId } : {}),
        })}\n${existing.summary}`,
      );
    }

    // The context-control tools ARE the channel the agent uses to act on its
    // window; hiding or summarizing their replies would blind it. They always
    // enter in full.
    const CONTEXT_META_TOOLS = new Set(['fetch_context', 'prune_context', 'manage_context']);
    const mode = CONTEXT_META_TOOLS.has(tc.name)
      ? 'full'
      : resolveToolContextMode(input.settings.toolContextPolicies, overrides, tc.name);
    // A thread hides individual results through `manage_context hide`; that is
    // per-message, so it is checked separately from the per-tool policy.
    const hiddenByThread = Boolean(archiveId && input.state?.hidden?.has(archiveId));
    if (mode === 'hidden' || hiddenByThread) {
      return this.host.buildManagerToolMessage(
        tc,
        toolResult,
        archiveId,
        turnCount,
        renderHiddenToolOutput({
          toolName: tc.name,
          outputChars: output.length,
          ts,
          ...(archiveId ? { archiveId } : {}),
        }),
      );
    }
    if (mode === 'summary' && isSummaryWorthwhile(output.length)) {
      const summary = await this.host.summarizeToolOutputForContext({
        accountId: this.deps.runtimes.peek(input.sessionId)?.selectedAccountId,
        provider: input.provider,
        model: input.model,
        reasoningLevel: input.reasoningLevel,
        projectRoot: input.workingDirectory,
        sessionId: input.sessionId,
        signal: input.signal,
        toolName: tc.name,
        label: `${tc.name} ${JSON.stringify(tc.input ?? {}).slice(0, 240)}`,
        output,
      });
      const text = summary ?? fallbackToolOutputPreview(output, TOOL_CONTEXT_SUMMARY_MAX_CHARS);
      if (summary && archiveId && summaries) {
        summaries.set(archiveId, {
          summary: text,
          toolName: tc.name,
          ts,
          source: 'model',
        });
      }
      return this.host.buildManagerToolMessage(
        tc,
        toolResult,
        archiveId,
        turnCount,
        `${renderSummaryHeader({
          toolName: tc.name,
          outputChars: output.length,
          ts,
          ...(archiveId ? { archiveId } : {}),
        })}\n${text}`,
      );
    }
    return this.host.buildManagerToolMessage(tc, toolResult, archiveId, turnCount);
  }

  /** One bounded auxiliary call that compresses a tool output for the context. */
  async summarizeToolOutputForContext(input: {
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
  }): Promise<string | null> {
    const systemPrompt =
      'You compress tool output for another agent. Return plain text only: the concrete facts ' +
      'that agent needs to act, with no preamble, commentary, or markdown fences.';
    try {
      const accountId = input.accountId ?? input.provider.config?.activeAccountId;
      const provider = accountId
        ? await this.deps.providers.bindProviderAccount(input.provider, accountId)
        : input.provider;
      if (!provider) return null;
      const collected = await collectProviderEvents(
        provider,
        {
          accountId,
          model: input.model,
          systemPrompt,
          messages: [
            {
              role: 'user',
              content: buildToolSummaryPrompt({
                toolName: input.toolName,
                label: input.label,
                output: input.output,
              }),
            },
          ],
          maxTokens: 700,
          reasoningLevel: input.reasoningLevel,
          signal: input.signal,
          workingDirectory: input.projectRoot,
          sessionId: `${input.sessionId}:tool-summary`,
          harnessRole: 'manager',
          promptCache: createPromptCachePlan({
            stableSystemPrompt: systemPrompt,
            providerAdapter: input.provider.name,
            role: 'compaction',
            workspaceScope: input.projectRoot,
          }),
          promptCacheKeepaliveMode: 'off',
          cacheLaneKind: 'compaction',
          sandbox: SANDBOX_PRESETS.readonly,
        },
        { signal: input.signal },
      );
      if (collected.failed) return null;
      let raw = '';
      for (const event of collected.events) {
        if (event.type === 'content_delta') raw += event.content ?? '';
      }
      const summary = boundToolSummary(raw);
      return summary.length > 0 ? summary : null;
    } catch (error) {
      koryLog.debug(
        {
          sessionId: input.sessionId,
          tool: input.toolName,
          error: error instanceof Error ? error.message : String(error),
        },
        'Tool-output summarizer unavailable; keeping a bounded preview',
      );
      return null;
    }
  }

  /**
   * Replace stale/hidden tool outputs in the in-flight message array with tiny
   * stubs pointing at the archive. The agent can later retrieve the bounded,
   * redacted durable preview via fetch_context.
   */
  async applyContextPruning(
    sessionId: string,
    messages: InternalMessage[],
    currentTurn: number,
  ): Promise<void> {
    const archive = getContextArchive();
    if (!archive) return;
    const workingDirectory = await this.host.resolveSessionWorkingDirectory(sessionId);
    // Session-scoped pruning overrides must be honored here exactly as they are
    // everywhere else in the manager; the bare loader silently ignored a
    // per-session "keep recent turns" and made the setting appear to do nothing.
    const settings = loadAgentSettingsForSession(
      sessionId ? this.host.sessionSettingsRoot(sessionId) : workingDirectory,
      sessionId,
    );
    const KEEP_FULL_TURNS = settings.contextKeepRecentTurns ?? 8; // recent turns keep full outputs
    const MIN_PRUNE_CHARS = settings.contextPruneMinChars ?? 2000; // tiny outputs aren't worth stubbing
    // A single tool result can be enormous (for example a tool accidentally
    // serializing image pixels). The 30k dispatch cap already truncated it
    // before it reached this array, so measuring the LIVE content against a
    // 60k bound could never fire — the "oversized" safety net was unreachable
    // dead code and a truncated 30k blob stayed resident for the whole turn.
    // The archive records the TRUE original size, so decide on that.
    const OVERSIZED_ORIGINAL_BYTES = 60_000;
    const autoPrune = settings.contextPruningEnabled !== false;
    for (const m of messages) {
      const meta = m as InternalMessage & {
        archiveId?: string;
        archiveTurn?: number;
        pruneApplied?: boolean;
      };
      if (m.role !== 'tool' || !meta.archiveId || meta.pruneApplied) continue;
      if (typeof m.content !== 'string') continue;
      const hiddenByUserOrAgent = await archive.isPrunedForAgent(sessionId, meta.archiveId);
      const stale =
        autoPrune &&
        typeof meta.archiveTurn === 'number' &&
        currentTurn - meta.archiveTurn > KEEP_FULL_TURNS &&
        m.content.length > MIN_PRUNE_CHARS;
      const entry = await archive.get(sessionId, meta.archiveId);
      const oversized =
        autoPrune &&
        ((entry?.originalByteCount ?? 0) > OVERSIZED_ORIGINAL_BYTES ||
          m.content.length > OVERSIZED_ORIGINAL_BYTES);
      // A summary the agent (or the summary policy) produced outranks every
      // other representation: it is smaller than the raw output and it is what
      // the agent chose to keep.
      const summary = this.deps.runtimes.peek(sessionId)?.toolSummaries.get(meta.archiveId);
      if (!summary && !hiddenByUserOrAgent && !stale && !oversized) continue;
      let original: Record<string, unknown> = {};
      try {
        original = JSON.parse(m.content) as Record<string, unknown>;
      } catch (err: unknown) {
        serverLog.debug(
          { err: err instanceof Error ? err.message : String(err) },
          'Failed to parse message content as JSON, keeping empty shell',
        );
      }
      m.content = JSON.stringify({
        callId: original.callId ?? meta.tool_call_id,
        name: original.name,
        output: summary
          ? `${renderSummaryHeader({
              toolName: summary.toolName || String(original.name ?? 'tool'),
              outputChars: entry?.originalByteCount ?? 0,
              ts: summary.ts,
              archiveId: meta.archiveId,
            })}\n${summary.summary}`
          : `[Output ${oversized ? 'was too large for the live context and was pruned' : 'pruned'} to save context: ${entry?.label ?? 'tool output'}${entry ? ` at ${new Date(entry.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}. Retrieve the bounded, redacted preview with fetch_context id=${meta.archiveId}]`,
        // Preserve the real failure bit. Hardcoding false told the model a
        // failed command had succeeded, which is worse than losing the output.
        isError: original.isError === true,
        durationMs: 0,
      });
      meta.pruneApplied = true;
    }
  }

  /** Rewrite matching live tool messages in place. Returns how many changed. */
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
  ): number {
    let changed = 0;
    for (const message of messages) {
      if (message.role !== 'tool' || typeof message.content !== 'string') continue;
      const meta = message as InternalMessage & {
        archiveId?: string;
        pruneApplied?: boolean;
      };
      let original: Record<string, unknown>;
      try {
        original = JSON.parse(message.content) as Record<string, unknown>;
      } catch {
        continue;
      }
      const view = {
        ...(meta.archiveId ? { archiveId: meta.archiveId } : {}),
        ...(typeof original.name === 'string' ? { name: original.name } : {}),
        original,
      };
      if (!predicate(view)) continue;
      const output = build(view);
      if (output === null) continue;
      message.content = JSON.stringify({ ...original, output, durationMs: 0 });
      meta.pruneApplied = true;
      changed++;
    }
    return changed;
  }

  /** Little human-readable size label used by the context report. */
  contextSizeLabel(chars: number): string {
    return chars >= 1000 ? `${(chars / 1000).toFixed(1)}k` : `${chars}`;
  }

  /**
   * The `manage_context` tool: the agent's own control over what its context
   * holds. Changes that are safe to make mid-turn (hiding, summarizing an
   * already-archived result, reclaiming live output) apply immediately; the
   * ones that would replace the conversation root (compaction) are queued for
   * the post-turn compactor, which is the only place that may rewrite history.
   */
  /** Agent control over the skill feeder (manage_skill_feeding). Blocks are
   *  per chat: live in SessionRuntime, mirrored durably in the session's
   *  agentOverrides.blockedSkillFeeds so they survive idle-runtime disposal
   *  and restarts. Session deletion/erase disposes both. */
  /** The chat's blocked skill names, hydrating the live runtime from the
   *  durable override exactly once per runtime lifetime. A runtime recreated
   *  after idle disposal (or app restart) re-seeds from the session row, so a
   *  block outlives the process that made it without a manager-level map. */
  blockedSkillsFor(sessionId: string, runtime?: SessionRuntime): string[] {
    const target = runtime ?? this.deps.runtimes.peek(sessionId);
    if (!target) return [...(getSessionAgentOverrides(sessionId).blockedSkillFeeds ?? [])];
    if (!target.skillFeedBlocksHydrated) {
      target.skillFeedBlocksHydrated = true;
      for (const name of getSessionAgentOverrides(sessionId).blockedSkillFeeds ?? []) {
        target.skillFeedBlocked.add(name);
      }
    }
    return [...target.skillFeedBlocked];
  }

  /** Write the live block set through to the session row (and its in-process
   *  mirror) using the same version-aware update manager controls use. */
  async persistSkillFeedBlocks(sessionId: string, runtime: SessionRuntime): Promise<void> {
    const blocked = [...runtime.skillFeedBlocked].sort();
    const overrides = { ...getSessionAgentOverrides(sessionId) };
    if (blocked.length > 0) overrides.blockedSkillFeeds = blocked;
    else delete overrides.blockedSkillFeeds;
    if (this.deps.sessionStore()!) {
      const current = await this.deps
        .sessionStore()!
        .get(sessionId)
        .catch(() => undefined);
      if (!current) return; // Chat vanished mid-call; nothing durable to update.
      const updated =
        typeof this.deps.sessionStore()!.updateWithCurrentVersion === 'function'
          ? await this.deps
              .sessionStore()!
              .updateWithCurrentVersion(sessionId, { agentOverrides: overrides })
          : await this.deps
              .sessionStore()!
              .update(sessionId, { agentOverrides: overrides }, current.version);
      if (!updated) throw new ConflictError('Skill feed blocks changed concurrently; retry');
    }
    syncSessionAgentOverrides(sessionId, overrides);
  }

  async manageSessionSkillFeeding(
    sessionId: string,
    request: Record<string, unknown>,
  ): Promise<string> {
    const action = typeof request.action === 'string' ? request.action.trim() : '';
    const runtime = this.deps.runtimes.get(sessionId);
    // Models routinely stringify array parameters (measured live: a flash model
    // sent skills as '["response-style"]' four times in a row and never
    // recovered from a strict array-only schema). Accept the array form and the
    // string forms: a JSON-encoded array, a JSON-encoded single name, or a
    // comma-separated list of bare names.
    const rawSkills = request.skills;
    let normalizedSkills: unknown[] = [];
    if (Array.isArray(rawSkills)) {
      normalizedSkills = rawSkills;
    } else if (typeof rawSkills === 'string' && rawSkills.trim()) {
      const text = rawSkills.trim();
      try {
        const parsed: unknown = JSON.parse(text);
        if (Array.isArray(parsed)) normalizedSkills = parsed;
        else if (typeof parsed === 'string') normalizedSkills = [parsed];
      } catch {
        normalizedSkills = text
          .split(',')
          .map((part) => part.trim())
          .filter(Boolean);
      }
    }
    const requested = [
      ...new Set(
        normalizedSkills
          .filter((value): value is string => typeof value === 'string')
          .map((value) => value.trim())
          .filter(Boolean),
      ),
    ];
    const reason = typeof request.reason === 'string' ? request.reason.trim().slice(0, 200) : '';

    if (action === 'report') {
      const blocked = [...this.host.blockedSkillsFor(sessionId, runtime)].sort();
      const inContext = [...runtime.skillDetailInContext.keys()].sort();
      const fed = runtime.lastFedSkills ?? [];
      return (
        `Skill feeder state for this chat.\n` +
        `Fed last turn: ${fed.length ? fed.sort().join(', ') : 'none recorded yet'}\n` +
        `Full text already in your context (reminded only): ${inContext.length ? inContext.join(', ') : 'none'}\n` +
        `Blocked by you: ${blocked.length ? blocked.join(', ') : 'none'}\n\n` +
        `Actions: block (skills), unblock (skills). A blocked skill is not injected again;` +
        ` if a selected skill strictly requires it, it stays as a minimal dependency stub.` +
        (reason ? `\nLast reason recorded: ${reason}` : '')
      );
    }

    if (action === 'block' || action === 'unblock') {
      if (requested.length === 0) throw new Error(`${action} needs at least one skill name.`);
      const promptRoot = await this.host.resolveSessionWorkingDirectory(sessionId);
      const known = new Set(
        listSkills(promptRoot)
          .filter((skill) => skill.state === 'active')
          .map((skill) => skill.name),
      );
      const unknown = requested.filter((name) => !known.has(name));
      if (unknown.length > 0) {
        throw new Error(
          `No active skill named ${unknown.join(', ')}. Use exact names from the prompt manifest.`,
        );
      }
      const changed: string[] = [];
      for (const name of requested) {
        if (action === 'block') {
          if (runtime.skillFeedBlocked.has(name)) continue;
          runtime.skillFeedBlocked.add(name);
          runtime.skillDetailInContext.delete(name);
          changed.push(name);
        } else {
          if (!runtime.skillFeedBlocked.has(name)) continue;
          runtime.skillFeedBlocked.delete(name);
          changed.push(name);
        }
      }
      if (changed.length > 0) {
        // Persist the block set so it survives idle-runtime disposal (the
        // abandoned-session reaper disposes SessionRuntime wholesale) and app
        // restarts. The chat row dies with deletion/erase, matching the tool's
        // stated lifetime.
        await this.host.persistSkillFeedBlocks(sessionId, runtime);
      }
      // The next turn compiles a different skill set; let the feed row emit again.
      runtime.emittedSkillSetKey = undefined;
      if (changed.length === 0) {
        return `No change: ${requested.join(', ')} ${action === 'block' ? 'already blocked' : 'not blocked'}.`;
      }
      return (
        `${action === 'block' ? 'Blocked' : 'Unblocked'}: ${changed.join(', ')}.` +
        (action === 'block'
          ? ' The feeder stops injecting them on future turns.'
          : ' The feeder may inject them again when they match the task.') +
        (reason ? ` Reason: ${reason}` : '')
      );
    }

    throw new Error('Unknown action. Use report, block, or unblock.');
  }

  async manageSessionContext(input: {
    sessionId: string;
    messages: InternalMessage[];
    request: Record<string, unknown>;
    workingDirectory: string;
    provider?: Provider;
    model: string;
    reasoningLevel?: string;
    signal: AbortSignal;
  }): Promise<string> {
    const archive = getContextArchive();
    if (!archive) throw new Error('Context archive unavailable.');
    const runtime = this.deps.runtimes.get(input.sessionId);
    const settings = this.host.settingsForSession(input.sessionId);
    const action = typeof input.request.action === 'string' ? input.request.action.trim() : '';
    const ids = Array.isArray(input.request.ids)
      ? (input.request.ids as unknown[])
          .filter((value): value is string => typeof value === 'string')
          .slice(0, 20)
      : [];

    if (action === 'report') {
      const userPolicies = Object.entries(settings.toolContextPolicies ?? {}).slice(0, 20);
      const overrides = [...runtime.toolContextOverrides.entries()];
      const recent = await archive.listRecent(input.sessionId, 12);
      const lines = recent.map((entry) => {
        const summary = runtime.toolSummaries.get(entry.id);
        const mode = summary ? 'summarized' : entry.prunedForAgent ? 'hidden' : 'full';
        return `[${entry.id}] ${formatToolContextTimestamp(entry.ts)} ${entry.label} — ${this.host.contextSizeLabel(entry.originalByteCount)} chars — ${mode}`;
      });
      return (
        `Context control for this chat.\n` +
        `User per-tool policies: ${userPolicies.length ? userPolicies.map(([tool, mode]) => `${tool}=${mode}`).join(', ') : 'none (everything is full)'}.\n` +
        `Your overrides in this chat: ${overrides.length ? overrides.map(([tool, mode]) => `${tool}=${mode}`).join(', ') : 'none'}.\n` +
        `Recent tool activity (newest last):\n${lines.length ? lines.join('\n') : '[nothing archived yet]'}\n\n` +
        `Actions: hide (ids), summarize (ids, optional summary text), restore (ids), ` +
        `set_policy (tool, mode: full|summary|hidden), compact (reason). ` +
        `Hidden, summarized and pruned outputs keep their full text in the transcript; ` +
        `fetch_context id=<id> returns the bounded preview.`
      );
    }

    if (action === 'hide') {
      if (ids.length === 0) throw new Error('hide needs at least one archive id.');
      const hidden: string[] = [];
      for (const id of ids) {
        const entry = await archive.get(input.sessionId, id);
        if (!entry) continue;
        await archive.setPrunedForAgent(input.sessionId, id, true);
        this.host.rewriteLiveToolMessages(
          input.messages,
          (meta) => meta.archiveId === id,
          () =>
            renderHiddenToolOutput({
              toolName: entry.label.split(' ')[0] || 'tool',
              outputChars: entry.originalByteCount,
              ts: entry.ts,
              archiveId: id,
            }),
        );
        hidden.push(id);
      }
      return hidden.length
        ? `Hidden from your context: ${hidden.join(', ')}. The tool name, time and size remain; fetch_context id restores the preview.`
        : 'No matching archive ids to hide.';
    }

    if (action === 'summarize') {
      if (ids.length === 0) throw new Error('summarize needs at least one archive id.');
      const agentSummaries = new Map<string, string>();
      const single = typeof input.request.summary === 'string' ? input.request.summary.trim() : '';
      if (single && ids.length === 1) agentSummaries.set(ids[0]!, single);
      if (Array.isArray(input.request.summaries)) {
        for (const item of input.request.summaries as unknown[]) {
          if (!item || typeof item !== 'object') continue;
          const record = item as Record<string, unknown>;
          const id = typeof record.id === 'string' ? record.id : '';
          const summary = typeof record.summary === 'string' ? record.summary.trim() : '';
          if (id && summary)
            agentSummaries.set(id, summary.slice(0, TOOL_CONTEXT_SUMMARY_MAX_CHARS));
        }
      }
      const summarized: string[] = [];
      let modelCalls = 0;
      for (const id of ids) {
        const entry = await archive.get(input.sessionId, id);
        if (!entry) continue;
        let summary = agentSummaries.get(id);
        if (
          !summary &&
          input.provider &&
          modelCalls < 3 &&
          isSummaryWorthwhile(entry.content.length)
        ) {
          modelCalls++;
          summary =
            (await this.host.summarizeToolOutputForContext({
              accountId: this.deps.runtimes.peek(input.sessionId)?.selectedAccountId,
              provider: input.provider,
              model: input.model,
              reasoningLevel: input.reasoningLevel,
              projectRoot: input.workingDirectory,
              sessionId: input.sessionId,
              signal: input.signal,
              toolName: entry.label.split(' ')[0] || 'tool',
              label: entry.label,
              output: entry.content,
            })) ?? undefined;
        }
        if (!summary) {
          summary = fallbackToolOutputPreview(entry.content, TOOL_CONTEXT_SUMMARY_MAX_CHARS);
        }
        runtime.toolSummaries.set(id, {
          summary,
          toolName: entry.label.split(' ')[0] || 'tool',
          ts: entry.ts,
          source: summary === agentSummaries.get(id) ? 'agent' : 'model',
        });
        this.host.rewriteLiveToolMessages(
          input.messages,
          (meta) => meta.archiveId === id,
          () =>
            `${renderSummaryHeader({
              toolName: entry.label.split(' ')[0] || 'tool',
              outputChars: entry.originalByteCount,
              ts: entry.ts,
              archiveId: id,
            })}\n${summary}`,
        );
        summarized.push(id);
      }
      return summarized.length
        ? `Replaced ${summarized.join(', ')} with summaries (${modelCalls > 0 ? 'model-written where you gave no text' : 'your own text'}). The full outputs stay in the transcript and via fetch_context.`
        : 'No matching archive ids to summarize.';
    }

    if (action === 'restore') {
      if (ids.length === 0) throw new Error('restore needs at least one archive id.');
      const restored: string[] = [];
      for (const id of ids) {
        const entry = await archive.get(input.sessionId, id);
        if (!entry) continue;
        await archive.setPrunedForAgent(input.sessionId, id, false);
        runtime.toolSummaries.delete(id);
        this.host.rewriteLiveToolMessages(
          input.messages,
          (meta) => meta.archiveId === id,
          () =>
            `${entry.label}\n${fallbackToolOutputPreview(entry.content, TOOL_CONTEXT_SUMMARY_MAX_CHARS * 2)}`,
        );
        restored.push(id);
      }
      return restored.length
        ? `Restored ${restored.join(', ')} to your context (bounded archived preview).`
        : 'No matching archive ids to restore.';
    }

    if (action === 'set_policy') {
      const tool = typeof input.request.tool === 'string' ? input.request.tool.trim() : '';
      const mode = normalizeToolContextMode(input.request.mode);
      if (!tool) throw new Error('set_policy needs a tool name.');
      if (!mode) throw new Error("set_policy needs mode: 'full', 'summary' or 'hidden'.");
      runtime.toolContextOverrides.set(tool, mode);
      let applied = 0;
      if (mode === 'hidden') {
        applied = this.host.rewriteLiveToolMessages(
          input.messages,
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
        `This chat now receives '${mode}' for ${tool}: ` +
        (mode === 'hidden'
          ? `future and ${applied} existing result(s) show only the tool name, time and size.`
          : mode === 'summary'
            ? 'future outputs are compressed by a model call before they enter your context.'
            : 'future outputs enter your context in full.') +
        ` The user's project default is unchanged; this override lasts for this chat.`
      );
    }

    if (action === 'compact') {
      const reason =
        typeof input.request.reason === 'string' && input.request.reason.trim()
          ? input.request.reason.trim().slice(0, 240)
          : 'agent requested compaction';
      runtime.compactionRequested = { at: Date.now(), reason };
      // Nothing about the conversation root changes mid-turn: reclaim what the
      // live context can spare now, and let the post-turn compactor build the
      // new root once the manager has released it.
      const cutoff = Math.max(0, input.messages.length - 4);
      const recentIds = new Set(
        input.messages
          .slice(cutoff)
          .map((message) => (message as { archiveId?: string }).archiveId)
          .filter((id): id is string => typeof id === 'string'),
      );
      const reclaimed = this.host.rewriteLiveToolMessages(
        input.messages,
        (meta) => Boolean(meta.archiveId) && !recentIds.has(meta.archiveId!),
        (meta) =>
          `[output reclaimed to make room for the rest of this task; full text is in the session archive] ${meta.archiveId ? `fetch_context id=${meta.archiveId}` : ''}`,
      );
      return (
        `Compaction is queued for the end of this turn (${reason}). ` +
        (reclaimed > 0
          ? `Meanwhile ${reclaimed} older tool output(s) were reclaimed from the live context. `
          : '') +
        `Keep working; the compacted checkpoint replaces the history after the turn.`
      );
    }

    throw new Error(
      `Unknown action '${action}'. Use report, hide, summarize, restore, set_policy or compact.`,
    );
  }

  async executeManagerToolCall(
    sessionId: string,
    tc: CompletedToolCall,
    ctx: ToolContext,
  ): Promise<ToolCallOutput> {
    if (ctx.allowedToolNames && !ctx.allowedToolNames.has(tc.name)) {
      return {
        callId: tc.id,
        name: tc.name,
        output: `Tool ${tc.name} is disabled for this turn by the host.`,
        isError: true,
        durationMs: 0,
      };
    }

    const before = await this.deps.events.runWorkflowHooks('before-tool', sessionId, {
      role: 'manager',
      tool: tc.name,
      input: tc.input,
    });
    if (before.decision === 'deny') {
      return {
        callId: tc.id,
        name: tc.name,
        output: `Tool denied by workflow hook: ${before.reason ?? 'no reason supplied'}`,
        isError: true,
        durationMs: 0,
      };
    }
    if (tc.name === 'ask_user') {
      // Explicit user questions always park for an answer by design — even in
      // yolo/guarded modes. Only approval parking auto-allows read-only calls.
      return runAskUser(tc.id, tc.name, tc.input, (q, o, opts) =>
        this.host.waitForUserInputInternal(sessionId, q, o, opts),
      );
    }
    const gated = await this.host.gateNoteToolCall(sessionId, tc, ctx);
    if (gated) return gated;
    const result = await this.deps.tools.execute(ctx, {
      id: tc.id,
      name: tc.name,
      input: tc.input,
    });
    await this.deps.events.runWorkflowHooks('after-tool', sessionId, {
      role: 'manager',
      tool: tc.name,
      isError: result.isError,
    });
    return result;
  }

  /**
   * Runs a worker (sub-agent). Invoked by WorkerPipelineService when the manager calls delegate_to_worker.
   * The code never auto-spawns workers.
   */

  // Session-scoped policy getters installed lazily via defineProperties so each
  // read reflects the chat's current durable overrides. The `get` bodies must
  // stay arrow functions: a method-style `get() { ... }` binds `this` to the
  // ctx object, where `settingsForSession` does not exist.
  installManagerSessionGetters(
    ctx: ToolContext,
    sessionId: string,
    permissionInteractionMode: 'act' | 'plan',
    directNaturalSandboxed: boolean,
    hostReadOnly: boolean,
  ): void {
    Object.defineProperties(ctx, {
      permissionPolicy: {
        get: () => {
          return resolveToolPermissionPolicy(
            this.host.settingsForSession(sessionId),
            permissionInteractionMode,
            hostReadOnly,
          );
        },
        enumerable: true,
        configurable: true,
      },
      sandboxOptions: {
        get: () => {
          return resolveSandboxOptions(
            this.host.settingsForSession(sessionId),
            directNaturalSandboxed,
            this.host.workspaceSandboxMode(),
          );
        },
        enumerable: true,
        configurable: true,
      },
      isSandboxed: {
        get: () => {
          return resolveSandboxOptions(
            this.host.settingsForSession(sessionId),
            directNaturalSandboxed,
            this.host.workspaceSandboxMode(),
          ).isSandboxed;
        },
        enumerable: true,
        configurable: true,
      },
      // Live read: isolate_chat/merge_chat_back set the flag mid-turn, after
      // this context was built. Workspace-mutating tools then stay denied
      // until the next turn's fresh context.
      workspaceRebindPending: {
        get: () => {
          return this.deps.runtimes.peek(sessionId)?.workspaceRebindPending !== undefined;
        },
        enumerable: true,
        configurable: true,
      },
    });
  }
}
