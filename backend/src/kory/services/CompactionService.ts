import { buildDeterministicProjectionSummary } from './context-projection-summary';
export { buildDeterministicProjectionSummary } from './context-projection-summary';
// CompactionService — context-revision compaction and model-switch context
// projection, extracted from KoryManager.
//
// One service owns the whole durable compaction lane: the manual/automatic
// compaction flow (session claim → lifecycle run → summarize → validate →
// commit → usage snapshot), the derived non-destructive context projections
// used when a freshly selected model cannot admit the canonical conversation,
// and the fire-and-forget automatic scheduler with its retry policy and
// per-session failure cooldown.
//
// Session claims, durable-run lifecycle, workspace resolution and event
// emission stay manager-owned; the service reaches them through the narrow
// CompactionHost seam so this lane stays testable in isolation. No compaction
// state lives on KoryManager beyond this instance.

import { nanoid } from 'nanoid';
import type { AsyncLocalStorage } from 'node:async_hooks';

import type { ProviderName, Session, StoredMessage, WSMessage } from '@koryphaios/shared';
import { SANDBOX_PRESETS } from '@koryphaios/shared';

import { ConflictError } from '../../errors/types';
import { koryLog } from '../../logger';
import {
  mergeCompactionMemoryForRetry,
  readSessionMemory,
  writeSessionMemory,
} from '../../memory/unified-memory';
import type { Provider, ProviderRegistry } from '../../providers';
import { isModelEnabledInCatalog } from '../../providers/model-availability';
import { createPromptCachePlan } from '../../providers/prompt-cache';
import { collectProviderEvents } from '../../providers/provider-retry';
import type { IMessageStore } from '../../stores/message-store';
import type { ISessionStore } from '../../stores/session-store';
import {
  buildProjectionCheckpointMessage,
  chunkProjectionTranscript,
  planContextWindowProjection,
  projectionMessageTokenUpperBound,
  type ContextWindowProjectionPlan,
  type ProjectableContextMessage,
} from '../../cache/context-window-projection';
import {
  pruneContextProjectionStore,
  readContextProjectionCheckpoint,
  touchContextProjectionCheckpoint,
  writeContextProjectionCheckpoint,
} from '../../cache/context-projection-store';
import { laneInterval } from '../../runtime/lanes';
import { isAutoCompactCoolingDown, withAutoCompactRetry } from '../auto-compact';
import { parseCheckpointJson } from '../compaction-json';
import type { TurnToolContext } from '../conversation-tool-context';
import {
  advanceCompactionProgress,
  bandProgress,
  COMPACTION_STAGE_BANDS,
  CompactionProgressTracker,
  expectedCompactionOutputTokens,
  summarizerCallProgress,
} from '../compaction-progress';
import { MANAGER_OUTPUT_TOKEN_LIMIT, TOKEN_CHARS } from '../prompts';
import type { ManagerRunHandle, ManagerRunLifecycle } from './ManagerRunLifecycle';
import type { ManagerContinuationRoute, SessionRuntimeRegistry } from './SessionRuntime';
import { normalizeSpeedTier } from '../../providers/speed-tiers';
import { splitProviderKey } from '../../providers/provider-key';
import { SessionBusyError, type InternalMessage } from './TurnRuntime.types';

interface CachedContextProjectionCheckpoint {
  summary: string;
  sourceTokens: number;
  checkpointTokens: number;
  lastUsedAt: number;
}

export interface CompactSessionInput {
  sessionId: string;
  selectedModel: string;
  route?: ManagerContinuationRoute;
  reasoningLevel?: string;
  automatic?: boolean;
}

export interface CompactSessionResult {
  compactionId: string;
  sourceMessages: number;
  checkpointTokens: number;
}

/** Seams into KoryManager: run claims, lifecycle, workspace resolution,
 *  context-window resolution and WS emission remain manager-owned. */
export interface CompactionHost {
  tryBeginSessionRun(sessionId: string): boolean;
  endSessionRun(sessionId: string): void;
  /** Late-bound store accessors: the manager's store fields can be swapped
   *  after construction (tests do exactly this), so the service must read
   *  them at call time, never a captured reference. */
  sessionStore(): ISessionStore | undefined;
  messageStore(): IMessageStore | undefined;
  conversationToolContext?(
    sessionId: string,
    history: StoredMessage[],
  ): Promise<Map<string, TurnToolContext>>;
  getActiveSession(sessionId: string): Promise<Session | undefined>;
  updateWorkflowState(sessionId: string, state: string): Promise<unknown>;
  resolveSessionWorkingDirectory(sessionId: string): Promise<string>;
  resolveEffectiveSessionContextWindow(
    sessionId: string,
    modelId: string,
    providerName: ProviderName,
  ): { contextWindow?: number; contextKnown: boolean; contextSource?: 'live' };
  recordPostCompactionUsage(
    sessionId: string,
    checkpointMessageId: string,
    model: string,
    provider: ProviderName,
    checkpointTokens: number,
  ): Promise<boolean>;
  emitWSMessage(sessionId: string, type: string, payload: WSMessage['payload']): void;
  emitError(sessionId: string, error: string): void;
  isSessionErased(sessionId: string): boolean;
}

export interface CompactionServiceDependencies {
  providers: ProviderRegistry;
  runtimes: SessionRuntimeRegistry;
  runLifecycle: ManagerRunLifecycle;
  /** Async execution provenance. The compaction run must publish inside the
   *  same ambient run context the manager installs for every other run. */
  runContext: AsyncLocalStorage<ManagerRunHandle>;
  host: CompactionHost;
}

export class CompactionService {
  /** Reusable model-independent downshift checkpoints. Canonical history stays
   * in the message store and is never replaced by these derived views. */
  private readonly contextProjectionCheckpointByKey = new Map<
    string,
    CachedContextProjectionCheckpoint
  >();

  constructor(private readonly deps: CompactionServiceDependencies) {}

  private get host(): CompactionHost {
    return this.deps.host;
  }

  async compactSession(input: CompactSessionInput): Promise<CompactSessionResult> {
    if (!this.host.tryBeginSessionRun(input.sessionId)) {
      throw new SessionBusyError(
        'This session is already running or applying a Time Travel recovery',
      );
    }
    // Install cancellation ownership before the first await. Without this,
    // cancelSessionWorkers can correctly detect the local run claim yet have
    // nothing to abort while archived-session/lifecycle/provider preflight is
    // still in progress.
    const abort = new AbortController();
    this.deps.runtimes.get(input.sessionId).compacting = abort;
    let handle: ManagerRunHandle | null = null;
    try {
      if (this.host.sessionStore() && !(await this.host.getActiveSession(input.sessionId))) {
        throw new Error('Recover this archived chat before compacting its conversation');
      }
      abort.signal.throwIfAborted();
      handle = await this.deps.runLifecycle.begin(
        input.sessionId,
        input.automatic ? 'automatic_compaction' : 'manual_compaction',
      );
      abort.signal.throwIfAborted();
      return await this.deps.runContext.run(handle, async () => {
        await this.deps.runLifecycle.phase(handle!, 'compacting', 'compacting_conversation');
        abort.signal.throwIfAborted();
        const result = await this.compactSessionWithClaim(input, abort);
        await this.deps.runLifecycle.finish(handle!, 'complete', 'compaction_completed');
        return result;
      });
    } catch (error) {
      if (handle) {
        const cancelled = abort.signal.aborted;
        await this.deps.runLifecycle.finish(
          handle,
          cancelled ? 'cancel' : 'fail',
          cancelled ? 'cancelled_by_user' : error instanceof Error ? error.message : String(error),
        );
      }
      throw error;
    } finally {
      if (this.deps.runtimes.peek(input.sessionId)?.compacting === abort) {
        {
          const r = this.deps.runtimes.peek(input.sessionId);
          if (r) r.compacting = undefined;
        }
      }
      this.host.endSessionRun(input.sessionId);
    }
  }

  async compactSessionWithClaim(
    input: CompactSessionInput,
    abort: AbortController,
  ): Promise<CompactSessionResult> {
    const messages = this.host.messageStore();
    if (!messages) throw new Error('Message store unavailable');
    abort.signal.throwIfAborted();
    const separator = input.selectedModel.indexOf(':');
    if (separator < 1) throw new Error('Select a model before compacting');
    const { provider: providerName, model } = splitProviderKey(input.selectedModel);
    const status = this.deps.providers.getStatus().find((item) => item.name === providerName);
    if (
      !status?.adapterAvailable ||
      !isModelEnabledInCatalog(
        status.allAvailableModels ?? status.models.map((id) => ({ id })),
        status.models,
        model,
      )
    ) {
      throw new Error('The selected model is no longer available. Select another model.');
    }
    const provider = await this.deps.providers.resolveProvider(model, providerName);
    if (!provider) throw new Error('The selected model provider is unavailable');
    abort.signal.throwIfAborted();

    const compactionId = nanoid(12);
    const automatic = input.automatic === true;
    // Reported progress is monotonic and step-capped: every emission runs
    // through advanceCompactionProgress, so the bar can never jump to 30%
    // on entry, leap between phases, or reach 100 before the terminal
    // complete event. Live summarizer output drives the summarizing band;
    // a lane ticker keeps it moving through silent gaps.
    const tracker = new CompactionProgressTracker();
    let lastEmittedProgress = -1;
    const emit = (
      phase: 'preparing' | 'summarizing' | 'validating' | 'committing' | 'complete' | 'failed',
      progress: number,
      message: string,
      extra: Record<string, unknown> = {},
    ) => {
      const terminal = phase === 'complete';
      // The failed phase is terminal for the UI even though it shares no
      // progress movement with the previous emission: deduplicating it away
      // (next === lastEmittedProgress when the failure lands right after a
      // phase emission) would leave the client spinning on a compaction
      // that already died. Always emit failed.
      const next = terminal
        ? 100
        : advanceCompactionProgress(lastEmittedProgress < 0 ? 0 : lastEmittedProgress, progress);
      if (!terminal && phase !== 'failed' && next === lastEmittedProgress) return;
      lastEmittedProgress = next;
      this.host.emitWSMessage(
        input.sessionId,
        phase === 'preparing'
          ? 'compaction.started'
          : phase === 'complete'
            ? 'compaction.completed'
            : phase === 'failed'
              ? 'compaction.failed'
              : 'compaction.progress',
        {
          compactionId,
          sessionId: input.sessionId,
          phase,
          progress: phase === 'failed' ? Math.max(0, lastEmittedProgress) : next,
          provider: providerName,
          model,
          automatic,
          message,
          ...extra,
        },
      );
    };

    await this.host.updateWorkflowState(input.sessionId, 'compacting');
    try {
      emit(
        'preparing',
        bandProgress(COMPACTION_STAGE_BANDS.preparing, 0),
        'Preparing the current conversation revision',
      );
      const source = await messages.getContextMessages(input.sessionId, 1000);
      const conversational = source.filter(
        (message) => message.role !== 'system' || message.content.startsWith('[KORY_COMPACTION]'),
      );
      if (conversational.length < 2) throw new Error('There is not enough conversation to compact');
      const toolContext = await this.host.conversationToolContext?.(
        input.sessionId,
        conversational,
      );
      let remainingToolChars = 20_000;
      const toolText = new Map<string, string>();
      for (const message of [...conversational].reverse()) {
        const tools = toolContext?.get(message.id);
        if (!tools) continue;
        const evidence =
          tools.full.length <= Math.min(remainingToolChars, 4_000) ? tools.full : tools.references;
        if (evidence.length > remainingToolChars) continue;
        remainingToolChars -= evidence.length;
        toolText.set(message.id, evidence);
      }
      const buildTranscript = (messages: typeof conversational) =>
        messages
          .map(
            (message) =>
              `${message.role.toUpperCase()}: ${message.content}${toolText.get(message.id) ?? ''}`,
          )
          .join('\n\n');
      const transcript = buildTranscript(conversational);
      const sourceTokens = Math.ceil(transcript.length / 4);
      tracker.reportAbsolute(bandProgress(COMPACTION_STAGE_BANDS.preparing, 1));
      emit(
        'summarizing',
        bandProgress(COMPACTION_STAGE_BANDS.summarizing, 0),
        'Summarizing with a fresh selected-model context',
        {
          sourceMessages: conversational.length,
          sourceTokens,
        },
      );

      const projectRoot = await this.host.resolveSessionWorkingDirectory(input.sessionId);
      const priorMemoryFile = readSessionMemory(projectRoot, input.sessionId);
      const priorMemory = priorMemoryFile.content;
      // A single 8192-token summarizer call cannot hold a transcript that
      // already exceeds the trusted window (or hit the 1000-message fetch
      // cap). Summarize halves independently, then merge the partial
      // checkpoints — instead of one giant call that fails.
      const compactionWindow = this.host.resolveEffectiveSessionContextWindow(
        input.sessionId,
        model,
        providerName,
      );
      const needsChunking =
        conversational.length >= 1000 ||
        (compactionWindow.contextKnown &&
          typeof compactionWindow.contextWindow === 'number' &&
          sourceTokens > compactionWindow.contextWindow);
      const summarizerBase = {
        route: input.route,
        provider,
        model,
        reasoningLevel: input.reasoningLevel,
        projectRoot,
        sessionId: input.sessionId,
        compactionId,
        priorMemory,
        sourceTokensFloor: sourceTokens,
        abort,
        onProgress: (progress: number) =>
          emit('summarizing', progress, 'Summarizing with a fresh selected-model context', {
            sourceMessages: conversational.length,
            sourceTokens,
          }),
      };
      let raw: string;
      let tokensIn = sourceTokens;
      let tokensOut = 0;
      if (!needsChunking) {
        const single = await this.runCompactionSummarizer({
          ...summarizerBase,
          transcript,
        });
        raw = single.raw;
        tokensIn = single.tokensIn;
        tokensOut = single.tokensOut;
      } else {
        emit(
          'summarizing',
          bandProgress(COMPACTION_STAGE_BANDS.summarizing, 0.04),
          'Transcript exceeds a single summarizer call; compacting in halves then merging',
          { sourceMessages: conversational.length, sourceTokens },
        );
        const midpoint = Math.ceil(conversational.length / 2);
        const firstHalf = await this.runCompactionSummarizer({
          ...summarizerBase,
          transcript: buildTranscript(conversational.slice(0, midpoint)),
        });
        abort.signal.throwIfAborted();
        const secondHalf = await this.runCompactionSummarizer({
          ...summarizerBase,
          transcript: buildTranscript(conversational.slice(midpoint)),
        });
        abort.signal.throwIfAborted();
        // Each half must be a valid checkpoint before merging; otherwise fail
        // closed with history preserved instead of merging garbage.
        const firstCheckpoint = parseCheckpointJson(firstHalf.raw);
        const secondCheckpoint = parseCheckpointJson(secondHalf.raw);
        this.validateCompactionCheckpoint(firstCheckpoint);
        this.validateCompactionCheckpoint(secondCheckpoint);
        emit(
          'summarizing',
          bandProgress(COMPACTION_STAGE_BANDS.summarizing, 0.8),
          'Merging half-checkpoints into a single continuation checkpoint',
          {
            sourceMessages: conversational.length,
            sourceTokens,
          },
        );
        const merged = await this.runCompactionSummarizer({
          ...summarizerBase,
          priorMemory: '',
          transcript: `Merge the following two partial session checkpoints into ONE checkpoint with exactly the required keys. Preserve concrete truth from both halves; never invent completion or verification.\n\nPARTIAL CHECKPOINT A:\n${JSON.stringify(firstCheckpoint)}\n\nPARTIAL CHECKPOINT B:\n${JSON.stringify(secondCheckpoint)}`,
        });
        raw = merged.raw;
        tokensIn = Math.max(sourceTokens, firstHalf.tokensIn, secondHalf.tokensIn, merged.tokensIn);
        tokensOut = merged.tokensOut;
      }
      abort.signal.throwIfAborted();

      tracker.reachBandEnd();
      emit(
        'validating',
        bandProgress(COMPACTION_STAGE_BANDS.validating, 0.25),
        'Validating the continuation checkpoint',
        {
          sourceMessages: conversational.length,
          sourceTokens,
        },
      );
      const parsed = parseCheckpointJson(raw);
      this.validateCompactionCheckpoint(parsed);
      const section = (title: string, values: unknown) =>
        `## ${title}\n${(values as unknown[]).map((value) => `- ${String(value)}`).join('\n') || '- None recorded'}`;
      let summary = [
        `# Compacted Session Checkpoint`,
        String(parsed.projectBrief),
        section('Decisions', parsed.decisions),
        section('Files and Code State', parsed.filesAndCodeState),
        section('Completed Work', parsed.completedWork),
        section('Active Work', parsed.activeWork),
        section('Open Issues', parsed.openIssues),
        section('Next Actions', parsed.nextActions),
        section('Critical Context', parsed.criticalContext),
        `## Confidence and Risk\n${String(parsed.confidenceAndRisk)}`,
        `## Durable Session Memory\n${String(parsed.durableMemory)}`,
      ].join('\n\n');
      // Keep compaction summaries free of em dash separators so the rendered
      // checkpoint reads as normal prose.
      summary = summary.replace(/\u2014/g, ', ').replace(/\u2013/g, '-');

      if (summary.length < 200)
        throw new Error('The compaction checkpoint was too small; original history was preserved');

      emit(
        'committing',
        bandProgress(COMPACTION_STAGE_BANDS.committing, 0.3),
        'Committing the new context revision',
        {
          sourceMessages: conversational.length,
          sourceTokens,
        },
      );
      abort.signal.throwIfAborted();
      await messages.commitCompaction({
        id: compactionId,
        sessionId: input.sessionId,
        provider: String(providerName),
        model,
        automatic,
        summary,
        sourceMessageCount: conversational.length,
        sourceTokens: tokensIn,
        checkpointTokens: tokensOut || Math.ceil(summary.length / TOKEN_CHARS),
      });
      // The authoritative durable memory is inside the atomically committed
      // checkpoint above. Keep memory.md as a convenient mirror; a filesystem
      // issue cannot retroactively turn a committed context revision into a
      // reported failure.
      try {
        writeSessionMemory(
          projectRoot,
          input.sessionId,
          String(parsed.durableMemory),
          priorMemoryFile.revision,
        );
      } catch (error) {
        // A conflict means the user edited memory while the summarizer ran.
        // Their edit wins the first write; the compaction memory is retried
        // once as a three-way merge so neither version is silently lost.
        if (error instanceof ConflictError) {
          try {
            const current = readSessionMemory(projectRoot, input.sessionId);
            const merged = mergeCompactionMemoryForRetry(
              priorMemoryFile.content,
              current.content,
              String(parsed.durableMemory),
            );
            if (merged !== null) {
              writeSessionMemory(projectRoot, input.sessionId, merged, current.revision);
            } else {
              koryLog.warn(
                { sessionId: input.sessionId },
                'Compaction memory mirror skipped: user rewrote session memory during compaction',
              );
            }
          } catch (retryError) {
            koryLog.warn(
              { error: retryError, sessionId: input.sessionId },
              'Compaction memory mirror could not be updated',
            );
          }
        } else {
          koryLog.warn(
            { error, sessionId: input.sessionId },
            'Compaction memory mirror could not be updated',
          );
        }
      }
      const checkpointTokens = tokensOut || Math.ceil(summary.length / TOKEN_CHARS);
      // Compaction moves the conversation boundary, which invalidates every
      // previously persisted usage snapshot (its provenance guard requires an
      // exact activeMessageId + contextRevision match). Without a snapshot at
      // the NEW boundary the reloaded/previewed meter blanks to "awaiting
      // provider token report" for the whole interval until the next turn
      // completes — the exact symptom of context data that disappears right
      // after a compaction. Record the checkpoint's real occupancy, marked
      // estimated because the provider has not re-reported since the rewrite.
      await this.host.recordPostCompactionUsage(
        input.sessionId,
        `compact-${compactionId}`,
        model,
        providerName,
        checkpointTokens,
      );
      emit(
        'complete',
        100,
        'Compaction complete. The next manager turn starts from this checkpoint.',
        {
          sourceMessages: conversational.length,
          sourceTokens: tokensIn,
          checkpointTokens,
          summary,
          raw,
        },
      );
      // A fresh checkpoint resets the automatic-failure backoff for both
      // manual and automatic compactions.
      {
        const r = this.deps.runtimes.peek(input.sessionId);
        if (r) {
          r.lastAutoCompactFailureAt = undefined;
          // Compaction replaced the transcript: any load_skill_detail result
          // the agent held is gone from the live context, so the feeder may
          // re-feed those skills from the next turn onward.
          r.skillDetailInContext.clear();
          r.skillsFullInPrompt.clear();
          r.emittedSkillSetKey = undefined;
        }
      }
      return { compactionId, sourceMessages: conversational.length, checkpointTokens };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emit(
        'failed',
        lastEmittedProgress,
        'Compaction failed; the original conversation remains active',
        {
          error: message,
        },
      );
      throw error;
    } finally {
      try {
        await this.host.updateWorkflowState(input.sessionId, 'idle');
      } catch (error) {
        koryLog.warn(
          { error, sessionId: input.sessionId },
          'Legacy workflow-state projection failed after compaction settled',
        );
      }
    }
  }

  /** Validate a decoded compactor checkpoint against the required contract.
   *  Throws (history preserved) when the model invented shape instead. */
  private validateCompactionCheckpoint(parsed: Record<string, unknown>): void {
    const requiredArrays = [
      'decisions',
      'filesAndCodeState',
      'completedWork',
      'activeWork',
      'openIssues',
      'nextActions',
      'criticalContext',
    ];
    if (
      typeof parsed.projectBrief !== 'string' ||
      typeof parsed.confidenceAndRisk !== 'string' ||
      typeof parsed.durableMemory !== 'string' ||
      requiredArrays.some((key) => !Array.isArray(parsed[key]))
    ) {
      throw new Error(
        'The compactor returned an invalid checkpoint; original history was preserved',
      );
    }
  }

  /** Single summarizer call in a fresh selected-model context. Chunked
   *  compactions call this once per half plus once to merge. */
  private async runCompactionSummarizer(input: {
    route?: ManagerContinuationRoute;
    provider: Provider;
    model: string;
    reasoningLevel?: string;
    projectRoot: string;
    sessionId: string;
    compactionId: string;
    transcript: string;
    priorMemory: string;
    sourceTokensFloor: number;
    abort: AbortController;
    /** Live progress callback (0..100) for the durable compaction bar.
     *  Absent for context-projection calls, which report no progress. */
    onProgress?: (progress: number) => void;
  }): Promise<{ raw: string; tokensIn: number; tokensOut: number }> {
    const compactionSystemPrompt =
      'You are a loss-averse conversation compactor. Produce valid JSON only. This is a fresh, read-only context boundary. Do not use em dashes or en dashes; use commas, periods, or hyphens instead.';
    const prompt = `Return one JSON object and nothing else. Preserve concrete truth; never invent completion or verification.\n\nRequired keys:\nprojectBrief (string)\ndecisions (string[])\nfilesAndCodeState (string[])\ncompletedWork (string[])\nactiveWork (string[])\nopenIssues (string[])\nnextActions (string[])\ncriticalContext (string[])\nconfidenceAndRisk (string)\ndurableMemory (string)\n\nEXISTING SESSION MEMORY:\n${input.priorMemory || '[none]'}\n\nTRANSCRIPT TO COMPACT:\n${input.transcript}`;
    let raw = '';
    let tokensIn = input.sourceTokensFloor;
    let tokensOut = 0;
    // Live progress for the durable compaction bar: measured from output
    // characters streamed so far, blended with an eased silent-gap estimate
    // from a lane ticker so the bar keeps moving during provider pauses.
    // A retry resets the per-attempt counters; the reporter's monotonic
    // clamp keeps the displayed value from ever going backwards.
    const expectedTokens = expectedCompactionOutputTokens(
      Math.max(input.sourceTokensFloor, Math.ceil(input.transcript.length / 4)),
    );
    const callTracker = input.onProgress ? new CompactionProgressTracker() : null;
    let outputChars = 0;
    let callStartedAt = Date.now();
    let lastReported = -1;
    let stopped = false;
    const reportLive = () => {
      if (!input.onProgress || !callTracker || stopped) return;
      const ratio = summarizerCallProgress(outputChars, expectedTokens, Date.now() - callStartedAt);
      const progress = callTracker.reportRatio(ratio);
      if (progress !== lastReported) {
        lastReported = progress;
        input.onProgress(progress);
      }
    };
    const ticker = input.onProgress
      ? laneInterval('compaction-progress', 500, () => {
          if (input.abort.signal.aborted) return;
          reportLive();
        })
      : null;
    // Retried on a transient provider failure: compaction is the one auxiliary
    // call whose failure is visible to the user, and losing a whole session's
    // summary to a single upstream blip is the worst possible outcome.
    let collected: Awaited<ReturnType<typeof collectProviderEvents>>;
    try {
      const route =
        input.route?.preferredModel === `${input.provider.name}:${input.model}`
          ? input.route
          : undefined;
      const accountId = route?.accountId ?? input.provider.config?.activeAccountId;
      const provider = accountId
        ? await this.deps.providers.bindProviderAccount(input.provider, accountId)
        : input.provider;
      if (!provider) throw new Error('The selected compaction account is unavailable.');
      collected = await collectProviderEvents(
        provider,
        {
          accountId,
          model: input.model,
          fusion: route?.fusion,
          speedTier: normalizeSpeedTier(input.provider.name, route?.speedTier, route?.fastMode),
          systemPrompt: compactionSystemPrompt,
          messages: [{ role: 'user', content: prompt }],
          maxTokens: 8192,
          reasoningLevel: input.reasoningLevel,
          signal: input.abort.signal,
          workingDirectory: input.projectRoot,
          sessionId: `${input.sessionId}:compaction:${input.compactionId}`,
          harnessRole: 'manager',
          promptCache: createPromptCachePlan({
            stableSystemPrompt: compactionSystemPrompt,
            providerAdapter: input.provider.name,
            role: 'compaction',
            workspaceScope: input.projectRoot,
          }),
          promptCacheKeepaliveMode: 'off',
          cacheLaneKind: 'compaction',
          sandbox: SANDBOX_PRESETS.readonly,
        },
        {
          signal: input.abort.signal,
          onRetry: (attempt, reason) => {
            outputChars = 0;
            callStartedAt = Date.now();
            koryLog.warn(
              { sessionId: input.sessionId, provider: input.provider.name, attempt, reason },
              'Compaction hit a transient provider error — retrying',
            );
          },
          onEvent: (event, attempt) => {
            if (attempt === 0 && outputChars === 0) callStartedAt = Date.now();
            if (event.type === 'content_delta') {
              outputChars += (event.content ?? '').length;
              reportLive();
            }
          },
        },
      );
    } finally {
      stopped = true;
      ticker?.stop();
    }
    if (collected.failed) throw new Error(collected.error ?? 'Compaction model failed');
    // The call finished: advance to the end of the summarizing band so the
    // validating stage starts from a steady value, not a leap.
    if (callTracker && input.onProgress) {
      const progress = callTracker.reachBandEnd();
      if (progress !== lastReported) input.onProgress(progress);
    }
    for (const event of collected.events) {
      if (event.type === 'content_delta') raw += event.content ?? '';
      if (event.type === 'usage_update') {
        tokensIn = Math.max(tokensIn, (event.tokensIn ?? 0) + (event.tokensCache ?? 0));
        tokensOut = Math.max(tokensOut, event.tokensOut ?? 0);
      }
    }
    input.abort.signal.throwIfAborted();
    return { raw, tokensIn, tokensOut };
  }

  /**
   * Build a non-destructive view when the selected model cannot admit the
   * canonical conversation. The old lineage remains authoritative in the
   * message store; the destination gets a reusable checkpoint plus exact
   * recent tail sized to its verified window.
   */
  async projectMessagesForTargetWindow(input: {
    sessionId: string;
    modelId: string;
    provider: Provider;
    reasoningLevel?: string;
    messages: InternalMessage[];
    abort: AbortController;
    sourceBoundaryMessageId?: string;
  }): Promise<InternalMessage[]> {
    const window = this.host.resolveEffectiveSessionContextWindow(
      input.sessionId,
      input.modelId,
      input.provider.name,
    );
    if (
      !window.contextKnown ||
      typeof window.contextWindow !== 'number' ||
      window.contextWindow <= 0 ||
      input.messages.length === 0
    ) {
      return input.messages;
    }
    // Tool-loop turns already use this derived in-memory history. Avoid
    // recursively summarizing the projection marker on every tool call.
    if (
      input.messages.some(
        (message) =>
          message.role === 'system' &&
          typeof message.content === 'string' &&
          message.content.startsWith('[KORY_CONTEXT_PROJECTION'),
      )
    ) {
      return input.messages;
    }

    const targetWindow = window.contextWindow;
    const reservedOutputTokens = Math.min(
      MANAGER_OUTPUT_TOKEN_LIMIT,
      Math.max(2_048, Math.floor(targetWindow * 0.2)),
    );
    const stableOverheadTokens = Math.min(48_000, Math.max(8_000, Math.floor(targetWindow * 0.15)));
    const boundary = input.sourceBoundaryMessageId
      ? undefined
      : await this.host.messageStore()?.getActiveBoundary(input.sessionId);
    const sourceContextKey = input.sourceBoundaryMessageId
      ? `${input.sessionId}:boundary:${input.sourceBoundaryMessageId}`
      : `${input.sessionId}:revision:${boundary?.contextRevision ?? 0}:message:${boundary?.messageId ?? 'root'}`;
    const projectRoot = await this.host.resolveSessionWorkingDirectory(input.sessionId);
    const planInput = {
      sourceContextKey,
      messages: input.messages,
      targetModel: `${input.provider.name}:${input.modelId}`,
      targetWindow,
      reservedOutputTokens,
      stableOverheadTokens,
      universalContextKey: `kory-context-v1:${projectRoot}`,
    };
    let plan = planContextWindowProjection(planInput);
    if (!plan.required) return input.messages;
    // An individual tool result can be larger than the whole recent tail.
    // Keep the original answer and result references in that case. The
    // durable result remains readable in pages via fetch_context.
    const tailLimit = plan.targetInputBudget - plan.checkpointBudgetTokens;
    const hasOversizedResults = input.messages.some(
      (message) =>
        message.toolContextFallback !== undefined &&
        projectionMessageTokenUpperBound(message) > tailLimit,
    );
    if (hasOversizedResults) {
      const compact = input.messages.map((message) =>
        message.toolContextFallback !== undefined &&
        projectionMessageTokenUpperBound(message) > tailLimit
          ? { ...message, content: message.toolContextFallback }
          : message,
      );
      plan = planContextWindowProjection({ ...planInput, messages: compact });
      if (!plan.required) return compact;
    }
    if (plan.checkpointSource.length === 0 || plan.recentTailTokens > plan.targetInputBudget) {
      throw new Error(
        `The latest context alone exceeds the ${targetWindow.toLocaleString()}-token window for ${input.modelId}. Choose a larger-context model or shorten the latest input.`,
      );
    }

    let cached = this.contextProjectionCheckpointByKey.get(plan.checkpointKey);
    let checkpointSource: 'memory' | 'disk' | 'new' = cached ? 'memory' : 'new';
    if (!cached) {
      try {
        const persisted = readContextProjectionCheckpoint(plan.checkpointKey);
        if (persisted) {
          cached = {
            summary: persisted.summary,
            sourceTokens: persisted.sourceTokens,
            checkpointTokens: persisted.checkpointTokens,
            lastUsedAt: Date.now(),
          };
          this.contextProjectionCheckpointByKey.set(plan.checkpointKey, cached);
          checkpointSource = 'disk';
          try {
            touchContextProjectionCheckpoint(persisted);
          } catch (error) {
            koryLog.debug(
              { error, checkpointKey: plan.checkpointKey.slice(0, 16) },
              'Could not update context projection checkpoint access time',
            );
          }
        }
      } catch (error) {
        koryLog.warn(
          { error, checkpointKey: plan.checkpointKey.slice(0, 16) },
          'Could not read durable context projection checkpoint',
        );
      }
    }
    const checkpointReused = cached !== undefined;
    if (!cached) {
      const priorMemory = readSessionMemory(projectRoot, input.sessionId).content;
      const deterministicBudgetChars = Math.max(
        2_400,
        Math.min(24_000, plan.checkpointBudgetTokens * TOKEN_CHARS),
      );
      let summary = '';
      let observedSourceTokens = 0;
      let observedCheckpointTokens = 0;

      // Freebuff has a single PTY slot. Condense locally instead of handing
      // conversation history to another connected account or provider.
      if (input.provider.name === 'freebuff') {
        koryLog.info(
          {
            sessionId: input.sessionId,
            provider: input.provider.name,
            model: input.modelId,
            checkpointSourceMessages: plan.checkpointSource.length,
          },
          'Using deterministic projection handoff to avoid Freebuff PTY summarization',
        );
        summary = buildDeterministicProjectionSummary(
          plan.checkpointSource,
          priorMemory,
          deterministicBudgetChars,
        );
      } else {
        const route = this.deps.runtimes.peek(input.sessionId)?.managerContinuationRoute;
        const summarizerChunkBudget = Math.max(
          4_096,
          Math.min(64_000, Math.floor(targetWindow * 0.45)),
        );
        const transcripts = chunkProjectionTranscript(plan.checkpointSource, summarizerChunkBudget);
        if (transcripts.length === 0) return input.messages;
        const projectionId = plan.checkpointKey.slice(0, 16);
        const partials: Record<string, unknown>[] = [];
        for (let index = 0; index < transcripts.length; index++) {
          input.abort.signal.throwIfAborted();
          const transcript = transcripts[index]!;
          const summarized = await this.runCompactionSummarizer({
            route,
            provider: input.provider,
            model: input.modelId,
            reasoningLevel: input.reasoningLevel,
            projectRoot,
            sessionId: input.sessionId,
            compactionId: `projection-${projectionId}-${index}`,
            transcript,
            priorMemory: index === 0 ? priorMemory : '',
            sourceTokensFloor: Math.ceil(transcript.length / TOKEN_CHARS),
            abort: input.abort,
          });
          observedSourceTokens += summarized.tokensIn;
          observedCheckpointTokens += summarized.tokensOut;
          const parsed = parseCheckpointJson(summarized.raw);
          this.validateCompactionCheckpoint(parsed);
          partials.push(parsed);
        }

        // Pairwise merges keep each summarizer request bounded even for very
        // large source histories.
        let mergeRound = 0;
        let current = partials;
        while (current.length > 1) {
          const next: Record<string, unknown>[] = [];
          for (let index = 0; index < current.length; index += 2) {
            const left = current[index]!;
            const right = current[index + 1];
            if (!right) {
              next.push(left);
              continue;
            }
            const mergeTranscript =
              `Merge the following two partial session checkpoints into ONE checkpoint with exactly the required keys. ` +
              `Preserve concrete truth from both; never invent completion or verification.\n\n` +
              `PARTIAL CHECKPOINT A:\n${JSON.stringify(left)}\n\n` +
              `PARTIAL CHECKPOINT B:\n${JSON.stringify(right)}`;
            const merged = await this.runCompactionSummarizer({
              route,
              provider: input.provider,
              model: input.modelId,
              reasoningLevel: input.reasoningLevel,
              projectRoot,
              sessionId: input.sessionId,
              compactionId: `projection-${projectionId}-merge-${mergeRound}-${index / 2}`,
              transcript: mergeTranscript,
              priorMemory: '',
              sourceTokensFloor: Math.ceil(mergeTranscript.length / TOKEN_CHARS),
              abort: input.abort,
            });
            observedCheckpointTokens += merged.tokensOut;
            const parsed = parseCheckpointJson(merged.raw);
            this.validateCompactionCheckpoint(parsed);
            next.push(parsed);
          }
          current = next;
          mergeRound++;
        }

        const parsed = current[0]!;
        const section = (title: string, values: unknown) =>
          `## ${title}\n${(values as unknown[]).map((value) => `- ${String(value)}`).join('\n') || '- None recorded'}`;
        summary = [
          '# Model-Switch Context Checkpoint',
          String(parsed.projectBrief),
          section('Decisions', parsed.decisions),
          section('Files and Code State', parsed.filesAndCodeState),
          section('Completed Work', parsed.completedWork),
          section('Active Work', parsed.activeWork),
          section('Open Issues', parsed.openIssues),
          section('Next Actions', parsed.nextActions),
          section('Critical Context', parsed.criticalContext),
          `## Confidence and Risk\n${String(parsed.confidenceAndRisk)}`,
          `## Durable Session Memory\n${String(parsed.durableMemory)}`,
        ].join('\n\n');
        if (summary.length < 200) {
          throw new Error(
            'The model-switch checkpoint was too small; canonical history was preserved',
          );
        }
      }
      cached = {
        summary,
        sourceTokens: Math.max(plan.checkpointSourceTokens, observedSourceTokens),
        checkpointTokens: observedCheckpointTokens || Math.ceil(summary.length / TOKEN_CHARS),
        lastUsedAt: Date.now(),
      };
      this.contextProjectionCheckpointByKey.set(plan.checkpointKey, cached);
      try {
        writeContextProjectionCheckpoint({
          checkpointKey: plan.checkpointKey,
          summary: cached.summary,
          sourceTokens: cached.sourceTokens,
          checkpointTokens: cached.checkpointTokens,
          lastUsedAt: cached.lastUsedAt,
        });
        pruneContextProjectionStore();
      } catch (error) {
        koryLog.warn(
          { error, checkpointKey: plan.checkpointKey.slice(0, 16) },
          'Could not persist context projection checkpoint',
        );
      }
      if (this.contextProjectionCheckpointByKey.size > 24) {
        const oldest = [...this.contextProjectionCheckpointByKey.entries()].sort(
          (a, b) => a[1].lastUsedAt - b[1].lastUsedAt,
        )[0]?.[0];
        if (oldest) this.contextProjectionCheckpointByKey.delete(oldest);
      }
    } else {
      cached.lastUsedAt = Date.now();
    }

    const checkpointMessage = buildProjectionCheckpointMessage(
      plan as ContextWindowProjectionPlan<ProjectableContextMessage>,
      cached.summary,
    ) as ProjectableContextMessage & { producerProvider?: string };
    // Stamp the *target* provider: after a model-switch projection the
    // canonical boundary is this checkpoint, and resumable native adapters
    // (workbuddy/antigravity) must treat it as context they never saw when
    // the last real assistant came from elsewhere. The summarizer that
    // actually wrote the summary is recorded in the projection log below.
    checkpointMessage.producerProvider = input.provider.name;
    koryLog.info(
      {
        sessionId: input.sessionId,
        model: input.modelId,
        provider: input.provider.name,
        sourceTokens: plan.sourceTokens,
        targetWindow,
        checkpointSourceTokens: plan.checkpointSourceTokens,
        recentTailTokens: plan.recentTailTokens,
        checkpointTokens: cached.checkpointTokens,
        checkpointReused,
        checkpointSource,
        checkpointKey: plan.checkpointKey.slice(0, 16),
      },
      'Projected oversized canonical context into the selected model window',
    );
    return [checkpointMessage as InternalMessage, ...(plan.recentTail as InternalMessage[])];
  }

  /** Fire-and-forget automatic compaction with bounded retries and a
   *  per-session failure cooldown. Retries use exponential backoff; a final
   *  failure cools the session down so the next turns do not re-trigger
   *  while the compactor keeps failing.
   *
   *  The first attempt is deferred to a macrotask. The trigger runs inside
   *  the completed turn, whose run claim is only released in the enclosing
   *  `finally`. Attempting synchronously meant `tryBeginSessionRun` rejected
   *  every single first attempt with "already running": one of the three
   *  attempts was always wasted, and a user who typed again inside the 2s
   *  backoff exhausted all three and got a spurious "Automatic compaction
   *  failed" banner for a compaction that never really got a chance. */
  scheduleAutoCompaction(
    sessionId: string,
    selectedModel: string,
    reasoningLevel: string | undefined,
    deps: { sleep?: (ms: number) => Promise<void>; defer?: boolean } = {},
  ): void {
    if (isAutoCompactCoolingDown(this.deps.runtimes.peek(sessionId)?.lastAutoCompactFailureAt)) {
      koryLog.debug(
        { sessionId },
        'Skipping automatic compaction while a recent failure cools down',
      );
      return;
    }
    // Capture before the deferred task. The next turn can change the session selection.
    const route = this.deps.runtimes.peek(sessionId)?.managerContinuationRoute;
    const start = () => {
      if (this.host.isSessionErased(sessionId)) return;
      void (async () => {
        let busyDeferral = false;
        const outcome = await withAutoCompactRetry(
          async () => {
            try {
              return await this.compactSession({
                sessionId,
                selectedModel,
                route,
                reasoningLevel,
                automatic: true,
              });
            } catch (error) {
              // A busy session is a deferral, not a fault. Retrying cannot help
              // while the user is mid-turn, and treating it as a failure both
              // wasted the attempt budget and started a five-minute cooldown
              // that suppressed compaction for the rest of the session.
              if (error instanceof SessionBusyError) {
                busyDeferral = true;
                throw error;
              }
              return Promise.reject(error);
            }
          },
          ...(deps.sleep ? [{ sleep: deps.sleep }] : []),
        );
        if (busyDeferral) {
          koryLog.debug({ sessionId }, 'Deferring automatic compaction while the session is busy');
          return;
        }
        if (outcome.ok) {
          {
            const r = this.deps.runtimes.peek(sessionId);
            if (r) r.lastAutoCompactFailureAt = undefined;
          }
        } else {
          this.deps.runtimes.get(sessionId).lastAutoCompactFailureAt = Date.now();
          const msg =
            outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
          koryLog.warn(
            { error: outcome.error, sessionId, attempts: outcome.attempts },
            'Automatic compaction did not complete',
          );
          // The automatic path is fire-and-forget: surface the final failure
          // as a UI banner (system.error) instead of silent idle, after
          // retries are exhausted — not once per attempt. The original
          // conversation remains active in every failure branch.
          this.host.emitError(
            sessionId,
            `Automatic compaction failed (${msg}). You can keep chatting; try compacting manually later.`,
          );
        }
      })().catch((error) =>
        koryLog.warn({ error, sessionId }, 'Automatic compaction scheduler failed'),
      );
    };
    if (deps.defer === false) {
      start();
      return;
    }
    const timer = setTimeout(start, 0);
    timer.unref?.();
  }
}
