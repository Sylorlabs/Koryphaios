/**
 * WorkerPipelineService
 * Handles the worker task execution pipeline with worktree isolation.
 * Extracted from manager.ts runWorkerPipeline() and routeToWorker() methods.
 */

import type {
  AgentFallbackStep,
  ChangeSummary,
  KoryphaiosConfig,
  ProviderName,
  WorkerDomain,
} from '@koryphaios/shared';
import { DOMAIN } from '../../constants';
import type { ProviderRegistry, Provider } from '../../providers';
import type { ProviderMessage } from '../../providers/types';
import { nanoid } from 'nanoid';
import { stat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { koryLog, serverLog } from '../../logger';
import type { SessionStateService } from './SessionStateService';
import { GitManager } from '../git-manager';
import { WorkspaceManager } from '../workspace-manager';
import { SnapshotManager } from '../snapshot-manager';
import type { ITaskStore } from '../../stores/task-store';
import { formatMessagesForCritic } from '../critic-util';
import { classifyTask, createTaskContract, type TaskContract, type TaskKind } from '../prompts';
import { getProviderHarnessCapabilities } from '../../providers/provider-harness';
import { waitForProviderRetry } from '../../providers/provider-retry';
import { computeCostUsd } from '../../pricing';
import type { CheckpointStore } from '../checkpoint-store';
import { canonicalizePath, isCanonicallyContainedBy, isContainedBy } from '../../runtime/platform';
import {
  normalizeSkillAssignment,
  type SkillAssignment,
  type SkillReviewContext,
} from '../skill-assignment';

// Keep the provider-native block form intact. Image/tool blocks are valid
// worker context and must not be narrowed to text merely to cross the service
// boundary back into KoryManager.
type InternalMessage = ProviderMessage;

/** Task kinds that use blocking review whenever the Critic is enabled. Read-only
 *  answer/research kinds (question, research-docs) are advisory-tolerant:
 *  one worker attempt, then advisory reporting instead of forced retries. */
const ALWAYS_STRICT: ReadonlySet<TaskKind> = new Set([
  'bug',
  'mechanical-edit',
  'refactor',
  'feature',
  'ui',
  'security-infra',
]);

/** Read-only answer/research kinds never justify forced multi-attempt
 *  critic retries — they get a single worker attempt. */
export function isReadOnlyTaskKind(kind: TaskKind): boolean {
  return !ALWAYS_STRICT.has(kind);
}

/**
 * Resolve the effective gate strictness for a task kind given the user's
 * configured policy and how many critic reviews have already failed.
 * Repository-mutating tasks are always strict; answer and research tasks
 * honor the user's setting, except that a configured strict policy degrades
 * to advisory after the first failed review instead of forcing retries.
 */
export function resolveGateStrictness(
  kind: TaskKind,
  configured: 'strict' | 'advisory' | 'off',
  failedReviews = 0,
): 'strict' | 'advisory' | 'off' {
  if (configured === 'off') return 'off';
  if (ALWAYS_STRICT.has(kind)) return 'strict';
  if (configured === 'strict' && failedReviews >= 1) return 'advisory';
  return configured;
}

/**
 * Extract plain text from a provider message content payload.
 */
function extractTextFromMessageContent(content: InternalMessage['content']): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text ?? '')
    .join('\n')
    .trim();
}

/**
 * Extract the worker's final assistant response text from its turn messages.
 * Prefers the last assistant message without tool calls, falling back to any
 * assistant message carrying text.
 */
export function extractWorkerOutput(messages?: readonly InternalMessage[]): string | undefined {
  if (!messages || messages.length === 0) return undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== 'assistant' || msg.tool_calls?.length) continue;
    const text = extractTextFromMessageContent(msg.content);
    if (text) return text;
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== 'assistant') continue;
    const text = extractTextFromMessageContent(msg.content);
    if (text) return text;
  }
  return undefined;
}

/**
 * Format the manager-facing outcome text for a completed worker pipeline run.
 * Combines the worker's own answer with any review feedback or unverified
 * notices so skipped Critic gates never hide the worker's output.
 */
function formatPipelineOutcomeText(result: WorkerPipelineResult): string {
  if (!result.success) {
    return result.workerTranscript
      ? `Worker did not pass review. ${result.criticFeedback ?? ''}`
      : (result.criticFeedback ?? 'Worker failed.');
  }
  const parts = [result.workerOutput?.trim(), result.criticFeedback?.trim()].filter(
    (part): part is string => Boolean(part),
  );
  if (parts.length > 0) return parts.join('\n\n');
  return result.workerTranscript ? 'Worker completed. See transcript.' : 'Done.';
}

interface WorkerPipelineResult {
  success: boolean;
  verification?: 'verified' | 'unverified';
  workerOutput?: string;
  workerTranscript?: string;
  criticFeedback?: string;
  provider?: string;
  model?: string;
  tokensIn?: number;
  tokensOut?: number;
}

/**
 * Structured pipeline outcome.
 *
 * `text` is the human-facing summary; `success` is authoritative. Callers must
 * branch on this field instead of scanning the summary for words like
 * "failed" or "rejected": a worker that reported fixing a failing test used to
 * be classified as a failed delegation, which made a healthy subagent look
 * broken to the manager.
 */
export interface WorkerPipelineOutcome {
  success: boolean;
  text: string;
  model?: string;
  verification?: 'verified' | 'unverified';
}

interface ProjectExecutionResources {
  root: string;
  git: GitManager;
  workspaceManager: WorkspaceManager | null;
  snapshotManager: SnapshotManager | null;
}

/**
 * The host contract the worker pipeline depends on.
 *
 * Previously this was a bag of 11 closures constructed inside KoryManager's
 * constructor, each wrapping a private manager method. That duplicated every
 * signature (once on the manager, once in the closure) and let the two files
 * drift silently. As a real interface, KoryManager implements it directly and
 * TypeScript verifies conformance at compile time. The service depends on the
 * interface, not on KoryManager, so it can be tested with a stub host and
 * reasoned about without reading the manager.
 */
export interface WorkerPipelineHost {
  /** Whether *this session* is running YOLO. Approval posture is per chat, so
   *  this must be resolved against the session rather than a process-wide flag
   *  that one chat's composer toggle would flip for every other chat. */
  getIsYoloMode(sessionId: string): boolean;
  getWorkingDirectory(): string;
  /** Resolve the project bound to this exact session, or reject if unavailable. */
  resolveSessionWorkingDirectoryPublic(sessionId: string): Promise<string>;
  getWorkerReasoningLevel(): string;
  getQualityPolicy(
    workingDirectory?: string,
    sessionId?: string,
  ): {
    gateStrictness: 'strict' | 'advisory' | 'off';
    maxCriticIterations: number;
  };
  /** This chat's worker-isolation preset: 'auto' defers the choice to the
   *  manager's per-task `worktree` argument, 'always' forces worktrees and
   *  'never' runs workers directly in the chat checkout. */
  getWorktreeMode(sessionId: string): 'auto' | 'always' | 'never';
  waitForUserInput(
    sessionId: string,
    question: string,
    options: string[],
    opts?: { allowOther?: boolean; allowKeepChatting?: boolean },
  ): Promise<string>;
  emitThought(sessionId: string, phase: string, thought: string): void;
  updateWorkflowState(sessionId: string, state: string): Promise<void>;
  resolveActiveRouting(
    preferredModel?: string,
    domain?: WorkerDomain,
    avoidLegacy?: boolean,
    prompt?: string,
    preferCheap?: boolean,
    workingDirectory?: string,
    sessionId?: string,
  ): { model: string; provider: ProviderName | undefined };
  executeWithProvider(
    sessionId: string,
    provider: Provider,
    modelId: string,
    userMessage: string,
    domain: WorkerDomain,
    reasoningLevel: string | undefined,
    isAutoMode: boolean,
    allowedPaths: string[],
    isSandboxed: boolean,
    taskContract?: TaskContract,
  ): Promise<{
    success: boolean;
    error?: string;
    replayBlocked?: boolean;
    workerMessages?: InternalMessage[];
    skillReviewContext?: SkillReviewContext;
    usage?: { tokensIn: number; tokensOut: number };
  }>;
  runCriticGate(
    sessionId: string,
    workerMessages: InternalMessage[] | undefined,
    preferredModel?: string,
    task?: string,
    reviewDirectory?: string,
    producerIdentity?: { provider: ProviderName; model: string },
    skillReviewContext?: SkillReviewContext,
  ): Promise<{
    passed: boolean;
    skipped?: boolean;
    independent?: boolean;
    feedback?: string;
    criticUnavailable?: boolean;
  }>;
  runDestinationChecks(
    sessionId: string,
    workingDirectory: string,
  ): Promise<{ passed: boolean; output: string }>;
  /** Accumulate worker spend into the manager turn so chat totals include subagents. */
  recordWorkerUsage?(
    sessionId: string,
    usage: { provider?: string; model?: string; tokensIn?: number; tokensOut?: number },
  ): void;
}

export interface WorkerPipelineServiceDependencies {
  providers: ProviderRegistry;
  state: SessionStateService;
  git: GitManager;
  workspaceManager: WorkspaceManager | null;
  snapshotManager: SnapshotManager;
  tasks?: ITaskStore;
  host: WorkerPipelineHost;
  /** Publisher injection keeps durable acknowledgement failures testable. */
  checkpointStoreFactory?: (workingDirectory: string) => Pick<CheckpointStore, 'createGhostCommit'>;
  /**
   * Workspace settings applied to every project this service builds a
   * WorkspaceManager for. Without this, a session whose project differs from
   * the backend's working directory silently fell back to hard-coded defaults
   * instead of the user's configured worktree limit and directory.
   */
  workspaceConfig?: KoryphaiosConfig['workspace'];
}

export class WorkerPipelineService {
  private providers: ProviderRegistry;
  private state: SessionStateService;
  private git: GitManager;
  workspaceManager: WorkspaceManager | null;
  private snapshotManager: SnapshotManager;
  private tasks?: ITaskStore;
  private host: WorkerPipelineHost;
  private alternateProjectResources = new Map<string, Promise<ProjectExecutionResources>>();
  private checkpointStoreFactory?: WorkerPipelineServiceDependencies['checkpointStoreFactory'];
  private workspaceConfig?: KoryphaiosConfig['workspace'];
  private disposed = false;

  constructor(deps: WorkerPipelineServiceDependencies) {
    this.providers = deps.providers;
    this.state = deps.state;
    this.git = deps.git;
    this.workspaceManager = deps.workspaceManager;
    this.snapshotManager = deps.snapshotManager;
    this.tasks = deps.tasks;
    this.host = deps.host;
    this.checkpointStoreFactory = deps.checkpointStoreFactory;
    this.workspaceConfig = deps.workspaceConfig;
  }

  private async canonicalDirectory(path: string, label: string): Promise<string> {
    if (!path?.trim()) throw new Error(`${label} is empty`);
    const canonical = canonicalizePath(resolve(path));
    const info = await stat(canonical);
    if (!info.isDirectory()) throw new Error(`${label} is not a directory: ${canonical}`);
    return canonical;
  }

  private async createAlternateProjectResources(root: string): Promise<ProjectExecutionResources> {
    const git = new GitManager(root);
    // Delegated writes require a Git baseline. Do not create snapshot storage in
    // a non-Git session project merely because a delegation was attempted.
    const snapshotManager = git.isGitRepo() ? new SnapshotManager(root) : null;
    let workspaceManager: WorkspaceManager | null = null;
    if (git.isGitRepo()) {
      // Honour the user's configured workspace settings here too; previously this
      // manager was built with no config and silently used the defaults.
      const candidate = new WorkspaceManager(root, this.workspaceConfig);
      try {
        await candidate.init();
        workspaceManager = candidate;
      } catch (err: unknown) {
        koryLog.warn(
          { root, err: err instanceof Error ? err.message : String(err) },
          'Session project worktree isolation is unavailable; delegation refused',
        );
        throw new Error('Session project worktree initialization failed', { cause: err });
      }
    }
    return { root, git, workspaceManager, snapshotManager };
  }

  /**
   * Release every per-session-project WorkspaceManager this service created.
   * The primary manager is owned and drained by KoryManager; these alternates
   * were previously never shut down, so their worktrees and slots leaked.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const pending = [...this.alternateProjectResources.values()];
    this.alternateProjectResources.clear();
    await Promise.allSettled(
      pending.map(async (resourcesPromise) => {
        const resources = await resourcesPromise.catch(() => null);
        if (!resources?.workspaceManager) return;
        try {
          await resources.workspaceManager.shutdown();
        } catch (err: unknown) {
          koryLog.warn(
            { project: resources.root, err: String(err) },
            'Failed to drain an alternate session project workspace during shutdown',
          );
        }
      }),
    );
  }

  private async prepareRecoveryBaseline(
    sessionId: string,
    project: ProjectExecutionResources,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!project.git.isGitRepo()) {
      return {
        ok: false,
        reason:
          'Delegated project changes require a Git repository so Koryphaios can create a reversible baseline. Initialize Git for this project before delegating write work.',
      };
    }

    try {
      const hash = await project.git.getCurrentHash();
      if (!hash) {
        return {
          ok: false,
          reason:
            'Delegated project changes require an existing Git commit so Koryphaios can create a reversible baseline. Commit the initial project state before delegating write work.',
        };
      }
      this.state.saveCheckpoint(sessionId, hash);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        reason: `Koryphaios could not verify a reversible Git baseline: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }

  /** Recovery must use the same per-chat manager as execution, never the
   * backend launch repository's manager. */
  async workspaceForSession(sessionId: string): Promise<WorkspaceManager | null> {
    return (await this.resolveProjectResources(sessionId)).workspaceManager;
  }

  private async resolveProjectResources(sessionId: string): Promise<ProjectExecutionResources> {
    const sessionRoot = await this.canonicalDirectory(
      await this.host.resolveSessionWorkingDirectoryPublic(sessionId),
      `Session ${sessionId} project directory`,
    );
    const configuredRoot = await this.canonicalDirectory(
      this.host.getWorkingDirectory(),
      'Koryphaios configured project directory',
    );
    if (sessionRoot === configuredRoot) {
      return {
        root: sessionRoot,
        git: this.git,
        workspaceManager: this.workspaceManager,
        snapshotManager: this.snapshotManager,
      };
    }

    let pending = this.alternateProjectResources.get(sessionRoot);
    if (!pending) {
      pending = this.createAlternateProjectResources(sessionRoot).catch((error) => {
        this.alternateProjectResources.delete(sessionRoot);
        throw error;
      });
      this.alternateProjectResources.set(sessionRoot, pending);
    }
    return pending;
  }

  private isWithinProject(root: string, path: string): boolean {
    const target = isAbsolute(path) ? resolve(path) : resolve(root, path);
    // The session project root and the worktree path can carry different
    // spellings of the same directory (Windows 8.3 tmpdirs), so compare
    // canonically - this gate asks where the worktree actually lands.
    return isCanonicallyContainedBy(root, target);
  }

  private checkpointChanges(
    changes: ChangeSummary[],
    projectRoot: string,
    workerDirectory: string,
    worktreePaths: string[],
  ): ChangeSummary[] {
    const normalized = new Map<string, ChangeSummary>();
    const add = (change: ChangeSummary, base: string, fallbackOnly = false) => {
      const source = isAbsolute(change.path) ? resolve(change.path) : resolve(base, change.path);
      let destination = source;
      if (workerDirectory !== projectRoot && this.isWithinProject(workerDirectory, source)) {
        destination = resolve(projectRoot, relative(workerDirectory, source));
      }
      if (!this.isWithinProject(projectRoot, destination)) return;
      const rel = relative(projectRoot, destination).replaceAll('\\', '/');
      if (
        !rel ||
        rel === '.git' ||
        rel.startsWith('.git/') ||
        rel === '.koryphaios' ||
        rel.startsWith('.koryphaios/')
      ) {
        return;
      }
      if (!fallbackOnly || !normalized.has(rel)) {
        normalized.set(rel, { ...change, path: resolve(projectRoot, rel) });
      }
    };

    for (const change of changes) add(change, workerDirectory);
    for (const path of worktreePaths) {
      add({ path, operation: 'edit', linesAdded: 0, linesDeleted: 0 }, workerDirectory, true);
    }
    return [...normalized.values()];
  }

  private markCheckpointDegraded(
    result: WorkerPipelineResult,
    reason: string,
  ): WorkerPipelineResult {
    const boundedReason = reason.replaceAll(/\s+/g, ' ').trim().slice(0, 280);
    const notice =
      'UNVERIFIED RECOVERY: Work completed, but Koryphaios could not persist a durable ' +
      `project checkpoint${boundedReason ? ` (${boundedReason})` : ''}. Turn evidence was retained.`;
    return {
      ...result,
      verification: 'unverified',
      criticFeedback: [result.criticFeedback, notice].filter(Boolean).join('\n'),
    };
  }

  private async persistCompletionCheckpoint(
    sessionId: string,
    task: string,
    preferredModel: string | undefined,
    result: WorkerPipelineResult,
    project: ProjectExecutionResources,
    workerDirectory: string,
    worktreePaths: string[],
  ): Promise<WorkerPipelineResult> {
    if (!project.git.isGitRepo()) {
      return this.markCheckpointDegraded(result, 'the session project is not a Git repository');
    }

    try {
      const checkpointStore = this.checkpointStoreFactory
        ? this.checkpointStoreFactory(project.root)
        : new (await import('../checkpoint-store')).CheckpointStore(project.root);
      const changes = this.checkpointChanges(
        this.state.getChanges(sessionId),
        project.root,
        workerDirectory,
        worktreePaths,
      );
      const toolCalls = this.state.getToolCalls(sessionId);
      const commands = this.state.getCommands(sessionId);
      const hash = await checkpointStore.createGhostCommit(task.slice(0, 72), {
        agentId: sessionId,
        model: result.model ?? preferredModel ?? 'unknown',
        prompt: task,
        tokensIn: result.tokensIn,
        tokensOut: result.tokensOut,
        cost:
          result.provider && result.model
            ? computeCostUsd(
                result.provider,
                result.model,
                result.tokensIn ?? 0,
                result.tokensOut ?? 0,
              )?.costUsd
            : undefined,
        checkpointType: 'auto_save',
        changedFiles: changes,
        summary: task.slice(0, 120),
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        commands: commands.length > 0 ? commands : undefined,
        fileEdits:
          changes.length > 0
            ? changes.map((file) => ({
                path: file.path,
                operation: file.operation,
                linesAdded: file.linesAdded,
                linesDeleted: file.linesDeleted,
              }))
            : undefined,
        provider: result.provider,
      });
      if (!hash) {
        return this.markCheckpointDegraded(result, 'checkpoint publication returned no hash');
      }
      // Instrumentation is acknowledged only after the checkpoint publication
      // returned a durable object id. A null/throw keeps it available for retry.
      this.state.clearTurnInstrumentation(sessionId);
      koryLog.info({ sessionId, project: project.root, hash }, 'Worker checkpoint persisted');
      return result;
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      serverLog.warn(
        { sessionId, project: project.root, err: reason },
        'Worker completed without a durable checkpoint; instrumentation retained',
      );
      return this.markCheckpointDegraded(result, reason);
    }
  }

  /** @internal Used by orchestration tests to stub worker routing. */
  routeToWorker = this._routeToWorker.bind(this);

  /**
   * Run the worker pipeline (confirm if needed, routeToWorker, return summary).
   * Used when the manager explicitly calls delegate_to_worker.
   */
  async runWorkerPipeline(
    sessionId: string,
    task: string,
    preferredModel?: string,
    reasoningLevel?: string,
    domainHint?: string,
    skillAssignment?: SkillAssignment,
    signal?: AbortSignal,
    worktreeOverride?: boolean,
    fallbackChain?: readonly AgentFallbackStep[],
  ): Promise<string> {
    return (
      await this.runWorkerPipelineDetailed(
        sessionId,
        task,
        preferredModel,
        reasoningLevel,
        domainHint,
        skillAssignment,
        signal,
        worktreeOverride,
        fallbackChain,
      )
    ).text;
  }

  /**
   * Run the worker pipeline and return its authoritative outcome.
   *
   * Kept separate from `runWorkerPipeline` so existing string-returning
   * callers keep their contract while orchestration can branch on `success`
   * rather than guessing from prose.
   */
  async runWorkerPipelineDetailed(
    sessionId: string,
    task: string,
    preferredModel?: string,
    reasoningLevel?: string,
    domainHint?: string,
    skillAssignment?: SkillAssignment,
    signal?: AbortSignal,
    worktreeOverride?: boolean,
    fallbackChain?: readonly AgentFallbackStep[],
  ): Promise<WorkerPipelineOutcome> {
    await this.host.updateWorkflowState(sessionId, 'executing');

    let project: ProjectExecutionResources;
    try {
      project = await this.resolveProjectResources(sessionId);
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      koryLog.warn({ sessionId, err: reason }, 'Worker project resolution failed closed');
      await this.host.updateWorkflowState(sessionId, 'idle');
      return {
        success: false,
        text: `Worker was not started because its exact session project could not be resolved: ${reason}`,
      };
    }

    const baseline = await this.prepareRecoveryBaseline(sessionId, project);
    if (!baseline.ok) {
      koryLog.warn({ sessionId, project: project.root }, 'Worker recovery baseline failed closed');
      await this.host.updateWorkflowState(sessionId, 'idle');
      return { success: false, text: `Worker was not started. ${baseline.reason}` };
    }

    const domainOverride =
      domainHint && ['general', 'ui', 'backend', 'test', 'review'].includes(domainHint)
        ? (domainHint as WorkerDomain)
        : undefined;

    const taskId = nanoid(12);
    const routing = this.host.resolveActiveRouting(
      preferredModel,
      domainOverride || 'general',
      false,
      undefined,
      undefined,
      undefined,
      sessionId,
    );
    if (this.tasks) {
      await this.tasks.create({
        id: taskId,
        sessionId,
        description: task,
        domain: domainOverride || 'general',
        assignedModel: routing.model,
        assignedProvider: routing.provider || 'copilot',
      });
    }

    const workspaceManager = project.workspaceManager;
    // 'always'/'never' are the user's durable choice and override the tool
    // argument; 'auto' leaves the per-task decision to the manager, defaulting
    // to isolation when the call omits it.
    const worktreeMode = this.host.getWorktreeMode(sessionId);
    const worktreeIsolated =
      worktreeMode === 'always'
        ? true
        : worktreeMode === 'never'
          ? false
          : (worktreeOverride ?? true);
    let workerDir: string;
    try {
      if (!worktreeIsolated) {
        workerDir = project.root;
        koryLog.info({ taskId, path: workerDir }, 'Worker running directly in the chat checkout');
      } else {
        if (!workspaceManager)
          throw new Error('Worktree isolation is unavailable or not initialized.');
        const worktree = await workspaceManager.spawn(taskId, task.slice(0, 60), sessionId, {
          signal,
        });
        if (!worktree) throw new Error('An isolated worktree could not be created.');
        workerDir = await workspaceManager.validateWorktree(taskId, sessionId);
        if (workerDir === project.root || !this.isWithinProject(project.root, workerDir)) {
          throw new Error('Worker worktree does not belong to the resolved session project.');
        }
        koryLog.info({ taskId, path: workerDir }, 'Worker running in isolated worktree');
      }
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      // A spawn can fail after registering a worktree. Cleanup is best effort;
      // unsafe or unrecoverable entries remain tracked for explicit recovery.
      try {
        await workspaceManager?.cleanup(taskId);
      } catch (cleanupError) {
        koryLog.warn(
          { taskId, err: String(cleanupError) },
          'Failed spawn cleanup retained for recovery',
        );
      }
      return this.finishPipelineOutcome(sessionId, taskId, {
        success: false,
        verification: 'unverified',
        criticFeedback: `Worker was not started because worktree isolation failed: ${reason}`,
      });
    }

    let result: WorkerPipelineResult;
    try {
      result = await this.routeToWorker(
        sessionId,
        task,
        preferredModel,
        reasoningLevel,
        [workerDir],
        domainOverride,
        taskId,
        project,
        true,
        normalizeSkillAssignment(skillAssignment),
        worktreeIsolated,
        fallbackChain,
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      koryLog.warn({ taskId, err: message }, 'Worker execution failed safely');
      result = {
        success: false,
        verification: 'unverified',
        criticFeedback: `Worker execution failed: ${message}`,
      };
    }

    let worktreePaths: string[] = [];
    if (workspaceManager && worktreeIsolated) {
      try {
        if (result.success) {
          if (typeof workspaceManager.getChangedFiles === 'function') {
            worktreePaths = await workspaceManager.getChangedFiles(taskId);
          }
          const reconcileResult = await workspaceManager.reconcile(taskId);
          if (reconcileResult.outcome === 'conflict') {
            // The user's checkout was never modified — the work is parked on its
            // branch and reported so it can be resolved or discarded explicitly.
            koryLog.warn(
              { taskId, recoveryBranch: reconcileResult.recoveryBranch },
              'Worker changes conflicted; destination untouched',
            );
            result = {
              success: false,
              verification: 'unverified',
              workerTranscript: result.workerTranscript,
              criticFeedback: reconcileResult.message,
            };
          } else if (!reconcileResult.success) {
            koryLog.warn({ taskId, msg: reconcileResult.message }, 'Worktree reconcile failed');
            result = {
              success: false,
              workerTranscript: result.workerTranscript,
              criticFeedback: `Worktree reconcile failed: ${reconcileResult.message}`,
            };
          } else if (reconcileResult.outcome === 'merged') {
            // Only work that actually landed needs destination verification. A
            // noop reconcile means the worker changed nothing (typical for a
            // read-only research agent), and running the repository check suite
            // for it turned a 10-agent fan-out into ten overlapping test runs.
            const destinationGate = await this.host.runDestinationChecks(sessionId, project.root);
            if (!destinationGate.passed) {
              result = {
                success: false,
                verification: 'unverified',
                workerTranscript: result.workerTranscript,
                criticFeedback: `Destination-tree verification failed after reconciliation:\n${destinationGate.output}`,
              };
              return await this.finishPipelineOutcome(sessionId, taskId, result);
            }
          }
        } else {
          // The worker failed. Discarding its worktree also destroyed whatever it
          // had written, so preserve it on the branch and surface it instead.
          await this.preserveIncompleteWork(workspaceManager, taskId);
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        koryLog.warn({ taskId, err: message }, 'Worktree cleanup/reconcile error');
        if (result.success) {
          result = {
            ...result,
            success: false,
            criticFeedback: `Worktree reconcile failed safely: ${message}`,
          };
        }
      }
    }

    if (result.success) {
      result = await this.persistCompletionCheckpoint(
        sessionId,
        task,
        preferredModel,
        result,
        project,
        workerDir,
        worktreePaths,
      );
    }

    const outcomeText = formatPipelineOutcomeText(result);
    if (this.tasks) {
      await this.tasks.update(taskId, {
        status: result.success ? 'done' : 'failed',
        result: result.success ? outcomeText : undefined,
        error: !result.success ? result.criticFeedback || 'Worker failed' : undefined,
      });
    }

    this.reportWorkerUsage(sessionId, result);
    await this.host.updateWorkflowState(sessionId, 'idle');

    return {
      success: result.success,
      model: result.model,
      verification: result.verification,
      text: outcomeText,
    };
  }

  /**
   * Preserve the output of a worker that did not pass review.
   *
   * The branch keeps every commit; the working copy is released so the
   * concurrency slot is reclaimed. Recorded as an `incomplete` resolution so
   * the work is discoverable instead of being destroyed with the worktree.
   * Nothing is merged — the work never passed review.
   */
  private async preserveIncompleteWork(manager: WorkspaceManager, taskId: string): Promise<void> {
    try {
      const abandoned = await manager.abandon(taskId);
      koryLog.info(
        { taskId, outcome: abandoned.outcome, recoveryBranch: abandoned.recoveryBranch },
        'Incomplete worker work handled',
      );
    } catch (err: unknown) {
      koryLog.warn({ taskId, err: String(err) }, 'Failed to preserve incomplete worker work');
    }
  }

  private reportWorkerUsage(sessionId: string, result: WorkerPipelineResult): void {
    try {
      if (!result.tokensIn && !result.tokensOut) return;
      this.host.recordWorkerUsage?.(sessionId, {
        provider: result.provider,
        model: result.model,
        tokensIn: result.tokensIn,
        tokensOut: result.tokensOut,
      });
    } catch {
      // Usage accounting must never fail the worker result.
    }
  }

  private async finishPipelineOutcome(
    sessionId: string,
    taskId: string,
    result: WorkerPipelineResult,
  ): Promise<WorkerPipelineOutcome> {
    const outcomeText = formatPipelineOutcomeText(result);
    if (this.tasks) {
      await this.tasks.update(taskId, {
        status: result.success ? 'done' : 'failed',
        result: result.success ? outcomeText : undefined,
        error: !result.success ? result.criticFeedback || 'Worker failed' : undefined,
      });
    }
    this.reportWorkerUsage(sessionId, result);
    await this.host.updateWorkflowState(sessionId, 'idle');
    return {
      success: result.success,
      model: result.model,
      verification: result.verification,
      text: outcomeText,
    };
  }

  private async _routeToWorker(
    sessionId: string,
    userMessage: string,
    preferredModel?: string,
    reasoningLevel?: string,
    allowedPaths: string[] = [],
    domainOverride?: WorkerDomain,
    taskId?: string,
    executionProject?: ProjectExecutionResources,
    recoveryBaselinePrepared = false,
    skillAssignment?: SkillAssignment,
    worktreeIsolated = true,
    fallbackChain?: readonly AgentFallbackStep[],
  ): Promise<WorkerPipelineResult> {
    let domain: WorkerDomain;
    if (domainOverride) domain = domainOverride;
    else
      try {
        domain = this.classifyDomainLLM(userMessage);
      } catch (err: unknown) {
        serverLog.debug(
          { err: err instanceof Error ? err.message : String(err) },
          'LLM domain classification failed, defaulting to general',
        );
        domain = 'general';
      }

    // A worker's natural posture is confined: it holds a single worktree grant,
    // so kernel enforcement is what makes that grant real. This is independent
    // of approval. The live worker context later applies the chat preset: YOLO
    // drops the confinement/pin, while every other preset keeps the grant real.
    const isSandboxed = !this.requiresSystemAccess(userMessage);
    let project: ProjectExecutionResources;
    try {
      project = executionProject ?? (await this.resolveProjectResources(sessionId));
    } catch (err: unknown) {
      return {
        success: false,
        verification: 'unverified',
        criticFeedback: `Session project resolution failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
    const workingDirectory = project.root;
    let effectivePaths: string[];
    try {
      effectivePaths = await Promise.all(
        allowedPaths.map((path, index) =>
          this.canonicalDirectory(path, `Worker filesystem grant ${index + 1}`),
        ),
      );
      if (worktreeIsolated) {
        if (!taskId || !project.workspaceManager) {
          throw new Error('A managed isolated worktree is required.');
        }
        const workerDirectory = await project.workspaceManager.validateWorktree(taskId, sessionId);
        if (
          effectivePaths.length !== 1 ||
          effectivePaths[0] !== workerDirectory ||
          workerDirectory === workingDirectory ||
          !this.isWithinProject(workingDirectory, workerDirectory)
        ) {
          throw new Error('Worker filesystem grants must match its isolated worktree.');
        }
      } else if (effectivePaths.length !== 1 || effectivePaths[0] !== workingDirectory) {
        // Direct mode grants exactly the chat checkout — never a parent, a
        // sibling project, or any unverified path.
        throw new Error('A direct worker must be granted exactly the chat checkout.');
      }
    } catch (err: unknown) {
      return {
        success: false,
        verification: 'unverified',
        criticFeedback: `Worker isolation is unavailable: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!recoveryBaselinePrepared) {
      const baseline = await this.prepareRecoveryBaseline(sessionId, project);
      if (!baseline.ok) {
        return {
          success: false,
          verification: 'unverified',
          criticFeedback: baseline.reason,
        };
      }
    }

    const immutableContract = createTaskContract(userMessage, {
      taskKind: undefined,
      scope: effectivePaths,
      constraints: isSandboxed ? ['Stay within the granted filesystem paths'] : [],
      skillAssignment,
    });
    const immutableObjective = `IMMUTABLE TASK CONTRACT:\n${JSON.stringify(immutableContract, null, 2)}`;
    let workerTask = immutableObjective;

    if (taskId && this.tasks) {
      await this.tasks.update(taskId, { status: 'active' });
    }

    let attempts = 0;
    const configuredPolicy = this.host.getQualityPolicy(workingDirectory, sessionId);
    const taskKind = classifyTask(userMessage, domain);
    const gateStrictness = resolveGateStrictness(taskKind, configuredPolicy.gateStrictness);
    // Read-only answer/research turns get a single worker attempt — a failed
    // review falls back to advisory reporting instead of forced retries.
    const maxAttempts =
      (isReadOnlyTaskKind(taskKind)
        ? 1
        : Math.max(1, Math.min(10, configuredPolicy.maxCriticIterations))) +
      (fallbackChain?.length ?? 0);
    let failedReviews = 0;
    // A fallback step is consumed only after a provider/rate failure. A critic
    // rejection keeps the same route and asks the same worker to revise.
    let fallbackIndex = 0;
    let usingFallback = false;
    // A transient upstream failure retries the same route before a fallback is
    // spent. Without this budget, a single 502 ended a delegated turn outright
    // whenever no fallback route was configured — the common long-horizon case.
    const maxSameRouteRetries = 2;
    let sameRouteRetries = 0;
    let lastFailure: WorkerPipelineResult | undefined;
    while (attempts < maxAttempts) {
      if (worktreeIsolated) {
        try {
          if (
            (await project.workspaceManager!.validateWorktree(taskId!, sessionId)) !==
            effectivePaths[0]
          ) {
            throw new Error('Worker worktree changed between attempts');
          }
        } catch (error) {
          return {
            success: false,
            verification: 'unverified',
            criticFeedback: `Worker isolation was lost: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }
      attempts++;
      const fallback = usingFallback ? fallbackChain?.[fallbackIndex] : undefined;
      if (usingFallback && !fallback) break;
      const requestedModel = fallback?.model ?? preferredModel;
      const requestedReasoning = fallback?.reasoningLevel ?? reasoningLevel;
      this.host.emitThought(
        sessionId,
        'delegating',
        fallback
          ? `Primary worker route failed; failing over to ${fallback.model}...`
          : `Delegating to ${domain} worker...`,
      );
      const routing = this.host.resolveActiveRouting(
        requestedModel,
        domain,
        false,
        userMessage,
        undefined,
        workingDirectory,
        sessionId,
      );
      const provider = this.providers.getAvailable().find((p) => p.name === routing.provider);
      if (!provider) {
        // Never substitute another provider for the routed model: a foreign
        // provider either rejects the model id or, worse, silently answers
        // with its own first model. Name the unavailable route and fail the
        // attempt; the fallback chain handles what runs next.
        return {
          success: false,
          verification: 'unverified',
          criticFeedback: `Routed worker provider ${routing.provider ?? 'unknown'} is unavailable for model ${routing.model}. No substitute provider was used.`,
        };
      }

      const result = await this.host.executeWithProvider(
        sessionId,
        provider,
        routing.model,
        workerTask,
        domain,
        requestedReasoning,
        true,
        effectivePaths,
        isSandboxed,
        immutableContract,
      );
      if (result.success) {
        const workerOutput = extractWorkerOutput(result.workerMessages);
        const workerTranscript = formatMessagesForCritic(result.workerMessages ?? []);
        if (gateStrictness === 'off') {
          return {
            success: true,
            provider: provider.name,
            model: routing.model,
            tokensIn: result.usage?.tokensIn,
            tokensOut: result.usage?.tokensOut,
            verification: 'unverified',
            workerOutput,
            workerTranscript,
            criticFeedback: 'UNVERIFIED: Quality gates were disabled for this run.',
          };
        }
        const criticResult = await this.host.runCriticGate(
          sessionId,
          result.workerMessages,
          preferredModel,
          userMessage,
          effectivePaths[0],
          { provider: provider.name, model: routing.model },
          result.skillReviewContext ?? { taskContract: immutableContract },
        );
        if (criticResult.criticUnavailable) {
          return {
            success: true,
            provider: provider.name,
            model: routing.model,
            tokensIn: result.usage?.tokensIn,
            tokensOut: result.usage?.tokensOut,
            verification: 'unverified',
            workerOutput,
            workerTranscript,
            criticFeedback: `UNVERIFIED: Critic could not run:\n${criticResult.feedback ?? ''}`,
          };
        }
        if (criticResult.passed) {
          const harness = getProviderHarnessCapabilities(provider.name);
          const criticFeedback = criticResult.skipped
            ? harness.verificationEligible
              ? undefined
              : `UNVERIFIED: ${provider.name} completed the worker role without OS filesystem isolation.`
            : harness.verificationEligible
              ? criticResult.feedback
              : `UNVERIFIED: ${provider.name} completed the worker role without OS filesystem isolation.\n${criticResult.feedback ?? ''}`;
          return {
            success: true,
            provider: provider.name,
            model: routing.model,
            tokensIn: result.usage?.tokensIn,
            tokensOut: result.usage?.tokensOut,
            verification:
              harness.verificationEligible &&
              !criticResult.skipped &&
              criticResult.independent !== false
                ? 'verified'
                : 'unverified',
            workerOutput,
            workerTranscript,
            criticFeedback,
          };
        }
        failedReviews += 1;
        if (
          resolveGateStrictness(taskKind, configuredPolicy.gateStrictness, failedReviews) ===
          'advisory'
        ) {
          return {
            success: true,
            provider: provider.name,
            model: routing.model,
            tokensIn: result.usage?.tokensIn,
            tokensOut: result.usage?.tokensOut,
            verification: 'unverified',
            workerOutput,
            workerTranscript,
            criticFeedback: `UNVERIFIED: Advisory gate findings:\n${criticResult.feedback ?? 'Review failed without structured findings.'}`,
          };
        }
        lastFailure = {
          success: false,
          provider: provider.name,
          model: routing.model,
          tokensIn: result.usage?.tokensIn,
          tokensOut: result.usage?.tokensOut,
          verification: 'unverified',
          workerTranscript: formatMessagesForCritic(result.workerMessages ?? []),
          criticFeedback:
            criticResult.feedback ?? 'Critic rejected the attempt without valid findings.',
        };
        workerTask = `${immutableObjective}\n\nREVIEW FINDINGS FROM ATTEMPT ${attempts}:\n${criticResult.feedback ?? 'Critic rejected the attempt without valid findings.'}\n\nAddress the findings without changing or narrowing the original objective.`;
        continue;
      }
      const failureResult: WorkerPipelineResult = {
        success: false,
        provider: provider.name,
        model: routing.model,
        verification: 'unverified',
        ...(result.error ? { criticFeedback: result.error } : {}),
      };
      lastFailure = failureResult;
      // A terminated provider may already have performed the change. Neither
      // this worker nor a configured backup may start the original task over.
      if (result.replayBlocked) return failureResult;
      const quota = this.providers.isQuotaError(result.error);
      const retriable =
        typeof (this.providers as { isRetriableProviderError?: (e: unknown) => boolean })
          .isRetriableProviderError === 'function'
          ? (
              this.providers as { isRetriableProviderError: (e: unknown) => boolean }
            ).isRetriableProviderError(result.error)
          : false;
      if (!quota && !retriable) {
        koryLog.warn(
          { sessionId, provider: provider.name, model: routing.model, error: result.error },
          'Worker route failed',
        );
        return failureResult;
      }
      // Quota exhaustion does not improve by waiting on the same account, so
      // only a transient failure (5xx/timeout/stream drop) earns a retry here.
      if (!quota && sameRouteRetries < maxSameRouteRetries && attempts < maxAttempts) {
        sameRouteRetries += 1;
        koryLog.warn(
          {
            sessionId,
            provider: provider.name,
            model: routing.model,
            attempt: attempts,
            retry: sameRouteRetries,
            error: result.error,
          },
          'Worker attempt failed transiently — retrying the same route',
        );
        await waitForProviderRetry(sameRouteRetries);
        continue;
      }
      if (usingFallback) fallbackIndex += 1;
      else usingFallback = true;
      if (!fallbackChain || fallbackIndex >= fallbackChain.length) {
        koryLog.warn(
          { sessionId, provider: provider.name, model: routing.model, error: result.error },
          'Worker route failed with no remaining fallback',
        );
        return failureResult;
      }
    }
    return lastFailure ?? { success: false };
  }

  private classifyDomainLLM(message: string): WorkerDomain {
    const lower = message.toLowerCase();
    const scores: Record<string, number> = {};
    for (const [domain, keywords] of Object.entries(DOMAIN.KEYWORDS)) {
      scores[domain] = (keywords as readonly string[]).filter((k) => lower.includes(k)).length;
    }
    const best = Object.entries(scores).sort((a, b) => b[1] - a[1])[0];
    return (best && best[1] > 0 ? best[0] : 'general') as WorkerDomain;
  }

  private requiresSystemAccess(message: string): boolean {
    const lower = message.toLowerCase();
    const systemPatterns = [
      /\b(sudo|apt|apt-get|yum|dnf|pacman|brew)\b/,
      /\b(systemctl|service|journalctl)\b/,
      /\b(chmod|chown)\b.*\/(etc|var|usr|bin|sbin|boot|lib|sys|dev)/,
      /\/etc\//,
      /\/var\/log\//,
    ];
    return systemPatterns.some((p) => p.test(lower));
  }
}

export const createWorkerPipelineService = (deps: WorkerPipelineServiceDependencies) =>
  new WorkerPipelineService(deps);
