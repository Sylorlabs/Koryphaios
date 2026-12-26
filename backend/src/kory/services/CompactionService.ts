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

import type { ProviderName, Session, WSMessage } from '@koryphaios/shared';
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
import { CLI_HARNESS_PROVIDERS } from '../../providers/provider-taxonomy';
import type { IMessageStore } from '../../stores/message-store';
import type { ISessionStore } from '../../stores/session-store';
import {
  buildProjectionCheckpointMessage,
  chunkProjectionTranscript,
  planContextWindowProjection,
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
import type { SessionRuntimeRegistry } from './SessionRuntime';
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

function stringifyProjectableContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (!block || typeof block !== 'object') return String(block ?? '');
        const item = block as Record<string, unknown>;
        if (item.type === 'text' && typeof item.text === 'string') return item.text;
        if (item.type === 'tool_use') {
          const name = typeof item.toolName === 'string' ? item.toolName : 'tool';
          return `[Tool call: ${name}]`;
        }
        if (item.type === 'tool_result') {
          const name = typeof item.toolName === 'string' ? ` (${item.toolName})` : '';
          const body =
            typeof item.toolOutput === 'string'
              ? item.toolOutput
              : typeof item.text === 'string'
                ? item.text
                : '';
          return `[Tool result${name}]${body ? ` ${body}` : ''}`;
        }
        if (item.type === 'image') return '[Earlier attached image omitted]';
        return '';
      })
      .filter(Boolean)
      .join(' ');
  }
  try {
    return JSON.stringify(content) ?? '';
  } catch {
    return String(content ?? '');
  }
}

/**
 * Deterministic, loss-averse structured handoff used when projecting oversized
 * history into a Freebuff PTY target without spinning up Freebuff PTY sessions
 * just to summarize history (or when an auxiliary API summarizer fails).
 */
export function buildDeterministicProjectionSummary(
  messages: readonly ProjectableContextMessage[],
  priorMemory: string,
  budgetChars: number,
): string {
  const safeBudget = Math.max(1_200, budgetChars);
  const header =
    '# Model-Switch Context Checkpoint\n\n' +
    'Earlier conversation was condensed deterministically without invoking a Freebuff PTY summarizer. ' +
    'The canonical transcript remains intact in session history.';
  const memorySection = priorMemory.trim()
    ? `\n\n## Durable Session Memory\n${priorMemory.trim().slice(0, Math.floor(safeBudget * 0.25))}`
    : '';
  const bodyHeader = '\n\n## Earlier Conversation (Condensed)\n';
  const footer =
    '\n\n## Confidence and Risk\nDeterministic local handoff from canonical history; verify exact file contents before making edits.';
  const availableForEntries = Math.max(
    400,
    safeBudget - header.length - memorySection.length - bodyHeader.length - footer.length,
  );

  const perMessageCap = 420;
  const entries: string[] = [];
  let used = 0;
  // Walk newest-to-oldest so the most relevant recent context prior to the
  // exact tail is preserved verbatim within the budget.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    const role = message.role.toUpperCase();
    const raw = stringifyProjectableContent(message.content).replace(/\s+/g, ' ').trim();
    if (!raw) continue;
    const clipped =
      raw.length > perMessageCap ? `${raw.slice(0, perMessageCap - 1)}…` : raw;
    const line = `- **${role}**: ${clipped}`;
    const cost = line.length + (entries.length > 0 ? 1 : 0);
    if (used + cost > availableForEntries) break;
    entries.unshift(line);
    used += cost;
  }

  const omitted = messages.length - entries.length;
  const omittedNote =
    omitted > 0
      ? `- (${omitted} older message${omitted === 1 ? '' : 's'} omitted from this condensed view)\n`
      : '';
  const body = entries.length > 0 ? `${omittedNote}${entries.join('\n')}` : '- No earlier text messages recorded.';
  return `${header}${memorySection}${bodyHeader}${body}${footer}`;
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
    const providerName = input.selectedModel.slice(0, separator) as ProviderName;
    const model = input.selectedModel.slice(separator + 1);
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
      emit('preparing', bandProgress(COMPACTION_STAGE_BANDS.preparing, 0), 'Preparing the current conversation revision');
      const source = await messages.getContextMessages(input.sessionId, 1000);
      const conversational = source.filter(
        (message) => message.role !== 'system' || message.content.startsWith('[KORY_COMPACTION]'),
      );
      if (conversational.length < 2) throw new Error('There is not enough conversation to compact');
      const buildTranscript = (messages: typeof conversational) =>
        messages.map((message) => `${message.role.toUpperCase()}: ${message.content}`).join('\n\n');
      const transcript = buildTranscript(conversational);
      const sourceTokens = Math.ceil(transcript.length / 4);
      tracker.reportAbsolute(bandProgress(COMPACTION_STAGE_BANDS.preparing, 1));
      emit('summarizing', bandProgress(COMPACTION_STAGE_BANDS.summarizing, 0), 'Summarizing with a fresh selected-model context', {
        sourceMessages: conversational.length,
        sourceTokens,
      });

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
        emit('summarizing', bandProgress(COMPACTION_STAGE_BANDS.summarizing, 0.8), 'Merging half-checkpoints into a single continuation checkpoint', {
          sourceMessages: conversational.length,
          sourceTokens,
        });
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
      emit('validating', bandProgress(COMPACTION_STAGE_BANDS.validating, 0.25), 'Validating the continuation checkpoint', {
        sourceMessages: conversational.length,
        sourceTokens,
      });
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

      emit('committing', bandProgress(COMPACTION_STAGE_BANDS.committing, 0.3), 'Committing the new context revision', {
        sourceMessages: conversational.length,
        sourceTokens,
      });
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
      emit('failed', lastEmittedProgress, 'Compaction failed; the original conversation remains active', {
        error: message,
      });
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
      collected = await collectProviderEvents(
      input.provider,
      {
        model: input.model,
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
   * Choose the summarizer used for non-destructive model-switch projections.
   * Freebuff runs through a single-slot Docker/tmux PTY loop where auxiliary
   * sessions have no MCP bridge tools, so spinning up N+M Freebuff PTY turns
   * just to condense history before the real turn is slow and fragile. For
   * Freebuff targets, prefer any available non-CLI provider; if none exists,
   * return null so the caller uses the deterministic structured handoff.
   */
  private resolveProjectionSummarizer(
    targetProvider: Provider,
    targetModelId: string,
  ): { provider: Provider; model: string; fallbackAllowed: boolean } | null {
    if (targetProvider.name !== 'freebuff') {
      return { provider: targetProvider, model: targetModelId, fallbackAllowed: false };
    }
    const candidates = this.deps.providers.getStatus();
    for (const status of candidates) {
      if (status.name === 'freebuff') continue;
      if (CLI_HARNESS_PROVIDERS.has(status.name)) continue;
      if (!status.adapterAvailable || status.models.length === 0) continue;
      const modelId = status.models[0];
      if (!modelId) continue;
      const resolved = this.deps.providers.resolveProvider(modelId, status.name);
      if (resolved) {
        return { provider: resolved, model: modelId, fallbackAllowed: true };
      }
    }
    return null;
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
    const plan = planContextWindowProjection({
      sourceContextKey,
      messages: input.messages,
      targetModel: `${input.provider.name}:${input.modelId}`,
      targetWindow,
      reservedOutputTokens,
      stableOverheadTokens,
      universalContextKey: `kory-context-v1:${projectRoot}`,
    });
    if (!plan.required) return input.messages;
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
      const summarizer = this.resolveProjectionSummarizer(input.provider, input.modelId);
      const deterministicBudgetChars = Math.max(
        2_400,
        Math.min(24_000, plan.checkpointBudgetTokens * TOKEN_CHARS),
      );
      let summary = '';
      let observedSourceTokens = 0;
      let observedCheckpointTokens = 0;

      if (!summarizer) {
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
        try {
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
              provider: summarizer.provider,
              model: summarizer.model,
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
                provider: summarizer.provider,
                model: summarizer.model,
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
        } catch (error) {
          if (!summarizer.fallbackAllowed || input.abort.signal.aborted) {
            throw error;
          }
          koryLog.warn(
            {
              error,
              sessionId: input.sessionId,
              targetProvider: input.provider.name,
              summarizerProvider: summarizer.provider.name,
            },
            'Auxiliary projection summarizer failed for Freebuff target; falling back to deterministic handoff',
          );
          summary = buildDeterministicProjectionSummary(
            plan.checkpointSource,
            priorMemory,
            deterministicBudgetChars,
          );
          observedCheckpointTokens = 0;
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
