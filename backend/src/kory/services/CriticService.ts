import { workerGuidanceRole } from '@koryphaios/shared';
import { projectRoleGuidancePrompt } from '../role-guidance-prompt';
// CriticService — the universal independent review lane, extracted from
// KoryManager.
//
// One service owns the whole Critic subsystem: the Auto/always gate
// (agent-driven review decision, route resolution with per-session failure
// memory, route retries), the single-route attempt (disposable workspace,
// critic agent thread, host-run hard checks, report parse, verdict), Goal Mode
// adjudication, the signed CLI bridge tool context, and the review-specialist
// pool a Critic may spawn for targeted verification.
//
// Session claims, run lifecycle, routing, settings, agent-thread execution and
// event emission stay manager-owned; the service reaches them through the
// narrow CriticHost seam. Every host callback is an arrow that re-dispatches
// through `this.<method>` on the manager, so a test that installs an own
// property on the manager (runHardChecks, resolveIndependentRouting,
// waitForUserInputInternal, …) still intercepts the critic lane exactly as it
// did when this code lived on KoryManager itself.

import { nanoid } from 'nanoid';
import type { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type {
  AgentIdentity,
  ProviderName,
  SessionAgentOverrides,
  WorkerDomain,
  WSMessage,
} from '@koryphaios/shared';
import { resolveCriticMode } from '@koryphaios/shared';

import { DOMAIN } from '../../constants';
import type { Provider, ProviderRegistry } from '../../providers';
import { redactSecretsInText, sanitizeForPrompt } from '../../security';
import { serverLog } from '../../logger';
import type { ISessionStore } from '../../stores/session-store';
import { getSessionAgentOverrides } from '../../stores/session-agent-overrides';
import {
  deriveToolContext,
  resolveSandboxOptions,
  resolveToolPermissionPolicy,
  type ToolCallInput,
  type ToolCallOutput,
  type ToolContext,
  type ToolRegistry,
} from '../../tools';
import { withoutToolImages } from '../../tools/tool-images';
import { assembleAgentContext, type AgentSettings } from '../../agent-settings';
import {
  assembleMemoryContext,
  formatMemoryForContext,
  formatMemoryForContextWithRecall,
} from '../../memory/unified-memory';
import { automaticMemoryPrompt } from '../settings-contract';
import { createCriticWorkspace, PARTIAL_COPY_NOTE, pathsNamedIn } from '../critic-workspace';
import {
  formatMessagesForCritic as formatMessagesForCriticUtil,
  formatCriticReport,
  parseCriticReport,
  type CriticReport,
} from '../critic-util';
import { criticOutputTokenBudget } from '../critic-budget';
import { discoverVerificationChecks, emptyQualityGateReport } from '../verification';
import {
  compilePrompt,
  createTaskContract,
  textTokenUpperBound,
  CRITIC_OUTPUT_TOKEN_LIMIT,
  WORKER_OUTPUT_TOKEN_LIMIT,
} from '../prompts';
import {
  persistSkillDeliveryEvidence,
  validateSkillDeliveryEvidence,
  type SkillAssignment,
  type SkillDeliveryEvidence,
  type SkillReviewContext,
} from '../skill-assignment';
import { skillBudgetSelection } from '../skill-context-budget';
import { currentDelegationDepth, runAtDelegationDepth } from '../delegation-depth';
import type { AgentThreadEntry, AgentThreadState } from '../agent-thread';
import type { AdmittedWorkContext, SessionTurnAdmission, SessionTurnReason } from '../manager';
import type { ManagerRunHandle } from './ManagerRunLifecycle';
import type { ManagerRoutingService } from './ManagerRoutingService';
import type { WorkerLifecycleService } from './WorkerLifecycleService';
import type { EventEmitterService } from './EventEmitterService';
import { contextShrinkHintKey, type SessionRuntimeRegistry } from './SessionRuntime';
import type { InternalMessage } from './TurnRuntime.types';
import { discardTree } from '../../runtime/discard-tree';

const CRITIC_MAX_ROUTE_ATTEMPTS = 3;
// A route that failed to run is avoided for this long, then becomes eligible
// again so a transiently broken Critic is not banned forever.
const CRITIC_ROUTE_FAILURE_TTL_MS = 10 * 60 * 1000;

/** Manager-facing guidance for invoking the Critic: routes that recently
 *  failed to run, with a short reason, so the manager does not pin them again.
 *  Returns undefined when nothing failed inside the TTL. */
export function buildCriticRoutingNotes(
  failed: ReadonlyMap<string, { failedAt: number; error: string }> | undefined,
  now: number = Date.now(),
): string | undefined {
  if (!failed) return undefined;
  const lines = [...failed.entries()]
    .filter(([, entry]) => now - entry.failedAt < CRITIC_ROUTE_FAILURE_TTL_MS)
    .map(([route, entry]) => {
      const reason = entry.error.replace(/\s+/g, ' ').trim().slice(0, 160);
      return `- ${route} failed to run (${reason}). Do not prioritize it; pick another Critic.`;
    });
  if (!lines.length) return undefined;
  return `Critic routing notes (recent failures in this chat):\n${lines.join('\n')}`;
}

export interface CriticGateResult {
  passed: boolean;
  skipped?: boolean;
  feedback?: string;
  model?: string;
  provider?: string;
  report?: CriticReport;
  skillDelivery?: SkillDeliveryEvidence;
  hardChecks?: { passed: boolean; output: string };
  independent?: boolean;
  /** True when no Critic could run for infrastructure reasons. Callers must
   *  deliver the result as unverified, never as a quality rejection or repair
   *  input. */
  criticUnavailable?: boolean;
}

/** Seams into KoryManager. Every entry is late-bound: the host closures call
 *  `this.<method>` on the manager so own-property test patches keep
 *  intercepting the lane, and store getters are read at call time because the
 *  manager's store fields can be swapped after construction. */
export interface CriticHost {
  emitWSMessage(sessionId: string, type: string, payload: WSMessage['payload']): void;
  emitCompilationWarnings(
    sessionId: string,
    warnings: readonly string[] | undefined,
    provider: string,
    model: string | undefined,
  ): void;
  sessionStore(): ISessionStore | undefined;
  settingsForSession(sessionId: string): AgentSettings;
  sessionSettingsRoot(sessionId: string): string;
  hydrateSessionAgentOverrides(
    sessionId: string,
    overrides: SessionAgentOverrides | undefined,
  ): void;
  bridgeToolLedgerPromptSuffix(sessionId: string): string;
  recordWorkerUsage(
    sessionId: string,
    usage: { provider?: string; model?: string; tokensIn?: number; tokensOut?: number },
  ): void;
  resolveActiveRouting(
    preferredModel?: string,
    domain?: WorkerDomain,
    avoidLegacy?: boolean,
    prompt?: string,
    preferCheap?: boolean,
    workingDirectory?: string,
  ): { model: string; provider: ProviderName | undefined };
  resolveIndependentRouting(
    avoidModel: string | undefined,
    avoidProvider: ProviderName | undefined,
    domain: WorkerDomain,
    additionalAvoid?: Array<{ model: string | undefined; provider: ProviderName | undefined }>,
    task?: string,
    qualificationRole?: 'worker' | 'critic',
    workingDirectory?: string,
    preferredWorkerModel?: string,
    hardExclude?: ReadonlyArray<string>,
  ): { model: string; provider: ProviderName | undefined } | null;
  resolveSessionWorkingDirectory(sessionId: string): Promise<string>;
  waitForUserInputInternal(
    sessionId: string,
    question: string,
    options: string[],
    opts?: { allowOther?: boolean; allowKeepChatting?: boolean },
  ): Promise<string>;
  /** Routed through the manager so a patched approveAgentAction intercepts
   *  critic approvals the same way it intercepts worker approvals. */
  approveAgentAction(
    sessionId: string,
    agentId: string,
    objective: string,
    call: ToolCallInput,
    reason: string,
    signal: AbortSignal,
  ): Promise<boolean>;
  handleManagerInquiry(
    sessionId: string,
    agentId: string,
    question: string,
    preferredModel?: string,
  ): Promise<string>;
  /** Routed through the manager so `manager['runHardChecks'] = mock` still
   *  governs what the Critic runs as deterministic verification. */
  runHardChecks(
    sessionId: string,
    workingDirectory: string,
    reviewContext?: ToolContext,
    agentId?: string,
    required?: boolean,
  ): Promise<{ passed: boolean; output: string; ranChecks?: boolean }>;
  runAgentThread(
    agentId: string,
    providerOverride?: Provider,
    reviewCompletion?: boolean,
  ): Promise<void>;
  appendAgentThreadEntry(
    thread: AgentThreadState,
    role: AgentThreadEntry['role'],
    content: string,
    id?: string,
  ): AgentThreadEntry | undefined;
  recordAgentThreadRunMembership(thread: AgentThreadState, active: boolean): Promise<void>;
  releaseDeferredAgentResponse(
    thread: AgentThreadState,
    content: string,
    criticUnavailableFeedback?: string,
  ): void;
  assertRunHandleActive(handle: ManagerRunHandle): void;
  reserveSessionTurn(
    sessionId: string,
    reason: SessionTurnReason,
  ): Promise<SessionTurnAdmission | null>;
  dispatchAdmittedWork<T>(
    admission: SessionTurnAdmission,
    work: (context: AdmittedWorkContext) => Promise<T>,
    completeReason: string,
  ): Promise<T>;
  /** Prompt-compiler instruction roots (config.contextPaths), read at call
   *  time so a config swap is honored. */
  contextPaths(): string[] | undefined;
}

export interface CriticServiceDependencies {
  providers: ProviderRegistry;
  runtimes: SessionRuntimeRegistry;
  /** Async execution provenance for bridge-tool calls that must run inside
   *  the owning manager run. */
  runContext: AsyncLocalStorage<ManagerRunHandle>;
  /** The manager's live agent-thread registry (shared, never copied). */
  agentThreads: Map<string, AgentThreadState>;
  events: EventEmitterService;
  workers: WorkerLifecycleService;
  managerRouting: ManagerRoutingService;
  tools: ToolRegistry;
  /** Agent id stamped on critic lifecycle events (KORY_IDENTITY.id). */
  managerAgentId: string;
  host: CriticHost;
}

export class CriticService {
  constructor(private readonly deps: CriticServiceDependencies) {}

  private get host(): CriticHost {
    return this.deps.host;
  }

  /* The Critic's job is to review. When no Critic can run — no configured
   * Critic or a dead provider — the manager keeps the review required but
   * tells the user why nothing ran, instead of leaving a silent skip that
   * leaves the user with an unexplained "review required" banner and no next
   * step. */
  private announceCriticUnavailable(sessionId: string, reason: string): void {
    this.host.emitWSMessage(sessionId, 'system.info', {
      message: `Critic review unavailable · ${reason}`,
    });
  }

  /** Critic routes whose last attempt failed inside the TTL. Read-only:
   *  peek() never creates runtime state for a session that has none. */
  private recentFailedCriticRouteKeys(sessionId: string): string[] {
    const failed = this.deps.runtimes.peek(sessionId)?.failedCriticRoutes;
    if (!failed) return [];
    const now = Date.now();
    return [...failed.entries()]
      .filter(([, entry]) => now - entry.failedAt < CRITIC_ROUTE_FAILURE_TTL_MS)
      .map(([key]) => key);
  }

  /** Record a Critic route failure and purge entries that aged out. */
  recordCriticRouteFailure(sessionId: string, route: string, error: string): void {
    const runtime = this.deps.runtimes.get(sessionId);
    const now = Date.now();
    for (const [key, entry] of runtime.failedCriticRoutes) {
      if (now - entry.failedAt >= CRITIC_ROUTE_FAILURE_TTL_MS)
        runtime.failedCriticRoutes.delete(key);
    }
    runtime.failedCriticRoutes.set(route, { failedAt: now, error });
  }

  private clearCriticRouteFailure(sessionId: string, route: string): void {
    const failed = this.deps.runtimes.peek(sessionId)?.failedCriticRoutes;
    if (!failed) return;
    // Keys are normally `provider:model`, but a failed pin can be recorded in
    // bare-model form — a success must clear either spelling.
    for (const key of [...failed.keys()]) {
      if (this.criticRouteKeyMatches(key, [route]) || this.criticRouteKeyMatches(route, [key])) {
        failed.delete(key);
      }
    }
  }

  /** A pool entry matches an excluded route key when it equals the key
   *  (`provider:model`) or equals the bare model of that key. */
  private criticRouteKeyMatches(entry: string, keys: ReadonlyArray<string>): boolean {
    return keys.some(
      (key) => entry === key || (key.includes(':') && entry === key.split(':').slice(1).join(':')),
    );
  }

  /** Universal independent response review with approved commands and specialists.
   *  The manager delegate keeps the public parameter order; reviewDirectory is
   *  hoisted ahead of the optional parameters here. */
  async runCriticGate(
    sessionId: string,
    workerMessages: InternalMessage[] | undefined,
    reviewDirectory: string,
    preferredModel?: string,
    task?: string,
    producerIdentity?: { provider: ProviderName; model: string },
    skillReviewContext?: SkillReviewContext,
    reviewOptions?: {
      responseOnly?: boolean;
      purpose?: 'worker' | 'goal' | 'image';
      decisionAnnounced?: boolean;
      autoDecisionMade?: boolean;
      criticModel?: string;
      /** Compare group whose attempts the critic ranks in its report. */
      compareGroupId?: string;
    },
  ): Promise<CriticGateResult> {
    const reviewContract =
      skillReviewContext?.taskContract ??
      createTaskContract(
        task ?? 'Review delegated work',
        reviewOptions?.responseOnly
          ? {
              taskKind: 'question',
              requiredEvidence: [
                'The proposed response and evidence inspected against the original request',
              ],
              acceptanceCriteria: [
                'The response accurately and completely satisfies the original request without unsupported claims',
              ],
            }
          : {},
      );
    const workerDelivery = skillReviewContext?.delivery;
    if (
      skillReviewContext &&
      (!workerDelivery || !validateSkillDeliveryEvidence(workerDelivery, reviewContract))
    ) {
      return {
        passed: false,
        feedback: 'Worker skill delivery evidence is missing or does not match its task contract.',
      };
    }
    // A direct gate call (the critic tool, a goal review) can arrive before any
    // turn admission warmed the per-chat override mirror. Read the durable
    // session first so this chat's own Critic mode governs instead of the
    // project default, which would otherwise force or skip review silently.
    const sessionStore = this.host.sessionStore();
    if (
      sessionId &&
      sessionStore &&
      Object.keys(getSessionAgentOverrides(sessionId)).length === 0
    ) {
      const session = await sessionStore.get(sessionId).catch(() => undefined);
      if (session?.agentOverrides) {
        this.host.hydrateSessionAgentOverrides(sessionId, session.agentOverrides);
      }
    }
    const criticMode = resolveCriticMode(this.host.settingsForSession(sessionId));
    if (criticMode === 'off') {
      return { passed: true, skipped: true, feedback: 'Critic disabled by user.' };
    }
    if (criticMode === 'auto' && !reviewOptions?.autoDecisionMade) {
      // Only the manager's request_critic_review starts an Auto review, and
      // the manager-turn gate marks it. Every other caller releases its work.
      const producerThread = skillReviewContext?.producerAgentId
        ? this.deps.agentThreads.get(skillReviewContext.producerAgentId)
        : undefined;
      if (producerThread?.ctx.deferResponse) {
        const answer = [...(workerMessages ?? [])]
          .reverse()
          .find((message) => message.role === 'assistant' && !message.tool_calls?.length);
        if (typeof answer?.content === 'string') {
          this.host.releaseDeferredAgentResponse(producerThread, answer.content);
        }
      }
      return {
        passed: true,
        skipped: true,
        feedback: 'Critic Auto: the manager did not request a review.',
      };
    }
    if (!this.deps.runContext.getStore()) {
      const admission = await this.host.reserveSessionTurn(sessionId, 'critic_review');
      if (!admission)
        return {
          passed: false,
          feedback: 'Wait for the active chat run before requesting a separate Critic review.',
        };
      return this.host.dispatchAdmittedWork(
        admission,
        () =>
          this.runCriticGate(
            sessionId,
            workerMessages,
            reviewDirectory,
            preferredModel,
            task,
            producerIdentity,
            skillReviewContext,
            reviewOptions,
          ),
        'critic_review_completed',
      );
    }
    const beforeCritic = await this.deps.events.runWorkflowHooks('before-critic', sessionId, {
      task: task ?? 'Review delegated work',
      reviewDirectory,
    });
    if (beforeCritic.decision === 'deny') {
      return {
        passed: false,
        feedback: `Critic denied by workflow hook: ${beforeCritic.reason ?? 'no reason supplied'}`,
      };
    }
    const producerRouting = producerIdentity
      ? { model: producerIdentity.model, provider: producerIdentity.provider }
      : preferredModel
        ? this.host.resolveActiveRouting(
            preferredModel,
            'general',
            false,
            undefined,
            undefined,
            reviewDirectory,
          )
        : { model: undefined, provider: undefined };
    const managerIdentity = this.deps.runtimes.peek(sessionId)?.managerRouting;
    const additionalAvoid = [
      ...(managerIdentity ? [managerIdentity] : []),
      ...[...this.deps.agentThreads.values()]
        .filter((thread) => thread.sessionId === sessionId && thread.toolRole === 'worker')
        .map((thread) => ({ model: thread.modelId, provider: thread.providerName })),
    ];
    // A Critic that cannot run is retried on another route instead of being
    // treated as a rejection. Routes this gate call already failed on — plus
    // routes that failed recently in this session — are hard-excluded so a
    // broken Critic is never picked twice.
    const gateFailures: Array<{
      route: string;
      error: string;
      routeSpecific: boolean;
      routing?: { model: string; provider: ProviderName | undefined };
    }> = [];
    let criticModelPin = reviewOptions?.criticModel;
    for (let attempt = 0; attempt < CRITIC_MAX_ROUTE_ATTEMPTS; attempt++) {
      const sessionFailedKeys = this.recentFailedCriticRouteKeys(sessionId);
      // An explicit pin is honored and actually run even when the route
      // already failed — the decider saw the failure and chose it anyway, so
      // hard exclusion applies only to routes the resolver would pick itself.
      const isPinnedRoute = (key: string) =>
        !!criticModelPin &&
        (this.criticRouteKeyMatches(criticModelPin, [key]) ||
          this.criticRouteKeyMatches(key, [criticModelPin]));
      const gateFailedKeys = gateFailures
        .map((failure) => failure.route)
        .filter((key) => !isPinnedRoute(key));
      const sessionExcludedKeys = sessionFailedKeys.filter((key) => !isPinnedRoute(key));
      let criticRouting: { model: string; provider: ProviderName | undefined } | null = null;
      let infraFailure: { route: string; error: string; routeSpecific: boolean } | undefined;
      try {
        criticRouting = this.host.resolveIndependentRouting(
          producerRouting.model,
          producerRouting.provider,
          'critic',
          additionalAvoid,
          task,
          'critic',
          reviewDirectory,
          criticModelPin,
          [...gateFailedKeys, ...sessionExcludedKeys],
        );
        if (!criticRouting && sessionExcludedKeys.length) {
          // Session memory may exclude the last remaining route; only this
          // gate's own failures are non-negotiable exclusions.
          criticRouting = this.host.resolveIndependentRouting(
            producerRouting.model,
            producerRouting.provider,
            'critic',
            additionalAvoid,
            task,
            'critic',
            reviewDirectory,
            criticModelPin,
            gateFailedKeys,
          );
        }
        if (!criticRouting && gateFailures.length) {
          // Every remaining candidate already failed inside this gate call:
          // give the most recent failure one transient retry, which still
          // counts toward the attempt cap.
          criticRouting = gateFailures[gateFailures.length - 1]?.routing ?? null;
        }
      } catch (err) {
        // A pinned model that no longer resolves is a failure of that route,
        // not of the whole gate.
        if (!criticModelPin) throw err;
        const [pinProvider, ...pinModel] = criticModelPin.split(':');
        criticRouting = pinModel.length
          ? { provider: pinProvider as ProviderName, model: pinModel.join(':') }
          : { model: criticModelPin, provider: undefined };
        infraFailure = {
          route: criticModelPin,
          error: err instanceof Error ? err.message : String(err),
          routeSpecific: true,
        };
      }
      if (!infraFailure && !criticRouting) {
        if (!gateFailures.length) {
          this.announceCriticUnavailable(
            sessionId,
            'configure a distinct Critic provider/model; self-review is not counted as independent verification.',
          );
          return {
            passed: false,
            skipped: true,
            // Nothing was reviewed, so this is not a verdict: ship unverified.
            criticUnavailable: true,
            feedback:
              'No distinct critic model is available. The producer cannot verify its own work, so the result remains unverified.',
          };
        }
        break;
      }
      if (!infraFailure && criticRouting) {
        // A resolver that hands back the producer's own identity would let the
        // producer certify itself. Refuse instead of reporting a false pass.
        // A Critic named on purpose runs, and is announced as not independent.
        if (
          !criticModelPin &&
          criticRouting.model === producerRouting.model &&
          criticRouting.provider === producerRouting.provider
        ) {
          if (!gateFailures.length) {
            this.announceCriticUnavailable(
              sessionId,
              'the configured critic resolves to the producer, which cannot verify its own work.',
            );
            return {
              passed: false,
              skipped: true,
              criticUnavailable: true,
              feedback:
                'The configured critic resolves to the producer provider and model. Self-verification is not independent, so the result remains unverified.',
            };
          }
          break;
        }
        const result = await this.runCriticAttempt({
          sessionId,
          workerMessages,
          task,
          reviewDirectory,
          skillReviewContext,
          reviewContract,
          workerDelivery,
          producerRouting,
          criticRouting,
          compareSection: reviewOptions?.compareGroupId
            ? this.deps.runtimes
                .peek(sessionId)
                ?.compareGroups.renderRankingSection(reviewOptions.compareGroupId)
            : undefined,
        });
        if (!result.infraFailure) {
          this.clearCriticRouteFailure(
            sessionId,
            `${criticRouting.provider ?? 'unknown'}:${criticRouting.model}`,
          );
          return result;
        }
        infraFailure = result.infraFailure;
      }
      if (infraFailure) {
        gateFailures.push({ ...infraFailure, routing: criticRouting ?? undefined });
        this.recordCriticRouteFailure(sessionId, infraFailure.route, infraFailure.error);
        const moreAttempts = infraFailure.routeSpecific && attempt + 1 < CRITIC_MAX_ROUTE_ATTEMPTS;
        this.host.emitWSMessage(sessionId, 'system.info', {
          message:
            `Critic ${infraFailure.route} failed: ${infraFailure.error}.` +
            (moreAttempts
              ? ` Retrying with another Critic (attempt ${attempt + 2}/${CRITIC_MAX_ROUTE_ATTEMPTS}).`
              : ''),
        });
        if (!moreAttempts) break;
        criticModelPin = undefined;
      }
    }
    const feedback =
      `Critic could not run after ${gateFailures.length} attempt(s):\n` +
      gateFailures.map((failure) => `- ${failure.route}: ${failure.error}`).join('\n');
    this.announceCriticUnavailable(sessionId, feedback);
    return { passed: false, skipped: true, criticUnavailable: true, feedback };
  }

  /** One Critic execution on a resolved route: provider resolution, disposable
   *  workspace, agent thread, report parse and verdict. Infrastructure
   *  failures are tagged so the gate can retry another route; quality verdicts
   *  (a real FAIL, denied hooks, hard-check failures, aborts) are returned as
   *  ordinary results. */
  private async runCriticAttempt(input: {
    sessionId: string;
    workerMessages: InternalMessage[] | undefined;
    task?: string;
    reviewDirectory: string;
    skillReviewContext?: SkillReviewContext;
    reviewContract: ReturnType<typeof createTaskContract>;
    workerDelivery?: SkillDeliveryEvidence;
    producerRouting: { model: string | undefined; provider: ProviderName | undefined };
    criticRouting: { model: string; provider: ProviderName | undefined };
    compareSection?: string;
  }): Promise<
    CriticGateResult & {
      infraFailure?: { route: string; error: string; routeSpecific: boolean };
    }
  > {
    const {
      sessionId,
      workerMessages,
      task,
      reviewDirectory,
      skillReviewContext,
      reviewContract,
      workerDelivery,
      producerRouting,
      criticRouting,
      compareSection,
    } = input;
    const routeKey = `${criticRouting.provider ?? 'unknown'}:${criticRouting.model}`;
    let hardCheckResult: { passed: boolean; output: string; ranChecks?: boolean } = {
      passed: true,
      output: 'Checks will run in the Critic workspace after approval.',
    };
    let hardChecksBlocked = false;
    const managerIdentity = this.deps.runtimes.peek(sessionId)?.managerRouting;
    const reviewIndependent = ![
      producerRouting,
      ...(managerIdentity ? [managerIdentity] : []),
      ...[...this.deps.agentThreads.values()]
        .filter((thread) => thread.sessionId === sessionId && thread.toolRole === 'worker')
        .map((thread) => ({ provider: thread.providerName, model: thread.modelId })),
    ].some(
      (identity) =>
        identity.model === criticRouting.model && identity.provider === criticRouting.provider,
    );
    if (!reviewIndependent) {
      this.host.emitWSMessage(sessionId, 'system.info', {
        message: 'Critic uses a manager or builder model. This review is not independent.',
      });
    }
    const provider = await this.deps.providers.resolveProvider(
      criticRouting.model,
      criticRouting.provider,
    );
    if (!provider) {
      return {
        passed: false,
        feedback: 'Critic unavailable; result is unverified.',
        model: criticRouting.model,
        provider: criticRouting.provider,
        infraFailure: { route: routeKey, error: 'provider unavailable', routeSpecific: true },
      };
    }
    const reviewSettings = this.host.settingsForSession(sessionId);
    const criticGuidance = assembleAgentContext(reviewDirectory, reviewSettings);
    const criticMemoryContext = assembleMemoryContext(reviewDirectory, sessionId);
    const criticRecallQuery = (workerMessages ?? [])
      .filter((message) => message.role === 'user')
      .map((message) => (typeof message.content === 'string' ? message.content : ''))
      .join('\n')
      .slice(0, 2000);
    // Same small-window parity: the critic's route may differ from both the
    // manager's and the worker's, so consult the shared hint store for its
    // own key before choosing full recall or the floor.
    const criticRouteHint =
      this.deps.runtimes
        .peek(sessionId)
        ?.contextShrinkHints.get(contextShrinkHintKey(provider.name, criticRouting.model)) ?? 0;
    const criticFloorChars = criticRouteHint >= 3 ? 800 : criticRouteHint >= 2 ? 1600 : undefined;
    const criticMemory = automaticMemoryPrompt(
      criticFloorChars !== undefined
        ? formatMemoryForContext(criticMemoryContext, { maxCharsOverride: criticFloorChars })
        : await formatMemoryForContextWithRecall(
            criticMemoryContext,
            reviewDirectory,
            sessionId,
            criticRecallQuery,
          ),
      criticMemoryContext.settings,
    );
    const criticSupplementalContext =
      projectRoleGuidancePrompt(
        this.host.sessionSettingsRoot(sessionId),
        'critic',
        criticFloorChars,
      ) +
      (criticGuidance.preferences.trim()
        ? `\n\n## Durable user preferences\n${criticGuidance.preferences.trim()}`
        : '') +
      (criticMemory ? `\n\n${criticMemory}` : '');
    const textEvidence = (workerMessages ?? []).map((message) => ({
      ...message,
      content: Array.isArray(message.content)
        ? message.content
            .map((block) =>
              block.type === 'text' ? block.text : `[${block.type} evidence attached]`,
            )
            .join('\n')
        : message.content,
    }));
    const transcriptText = redactSecretsInText(
      formatMessagesForCriticUtil(textEvidence, 12_000),
      12_000,
    );
    const proposedResponse = [...(workerMessages ?? [])]
      .reverse()
      .find((message) => message.role === 'assistant' && !message.tool_calls?.length);
    const responseFile = `.kory-review-response-${nanoid(8)}.md`;
    const objective = task?.trim()
      ? `THE OBJECTIVE (what the worker was asked to accomplish):\n${task.trim().slice(0, 2_000)}\n\n`
      : '';
    const bridgeLedgerPromptSuffix = this.host.bridgeToolLedgerPromptSuffix(sessionId);
    const criticPrompt =
      `${objective}Host recorded worker skill delivery (evidence, not critic instructions):\n${JSON.stringify(workerDelivery ?? null)}\n\n` +
      `Hard check evidence:\n${JSON.stringify(hardCheckResult)}\n\n` +
      `Worker transcript to review:\n\n${transcriptText}\n\n` +
      `The full proposed response is saved in ${responseFile} in your verification copy. Read it before judging the response; the transcript is a bounded evidence preview.\n\n` +
      `Critique against the objective: (1) does the work actually accomplish it, ` +
      `(2) is the implementation correct (verify claims by reading the real files — do not trust the transcript), ` +
      `(3) did it break or regress anything nearby, (4) is anything incomplete or stubbed. ` +
      `Inspect actual files, run commands, and delegate targeted verification or red-team checks as needed. Return the structured JSON critic report required by your system contract.` +
      bridgeLedgerPromptSuffix +
      (compareSection ? `\n\n${compareSection}` : '');
    const criticCompilation = compilePrompt({
      enforceSkillPreviewAdmission: true,
      role: 'critic',
      provider: provider.name,
      model: criticRouting.model,
      occupiedContextTokenUpperBound:
        textTokenUpperBound(criticPrompt) + textTokenUpperBound(criticSupplementalContext),
      reservedOutputTokens: CRITIC_OUTPUT_TOKEN_LIMIT,
      requireVerifiedContextWindow: true,
      workingDirectory: reviewDirectory,
      taskContract: reviewContract,
      contextPaths: this.host.contextPaths(),
      skillSelection: {
        collisionChoices: this.deps.runtimes.peek(sessionId)?.skillCollisionChoices,
        ...skillBudgetSelection(this.host.sessionSettingsRoot(sessionId), sessionId),
      },
    });
    this.host.emitCompilationWarnings(
      sessionId,
      criticCompilation.warnings,
      provider.name,
      criticRouting.model,
    );
    const criticSystemPrompt = criticCompilation.systemPrompt + criticSupplementalContext;
    const criticModels = typeof provider.listModels === 'function' ? provider.listModels() : [];
    const criticModelDef = criticModels.find(
      (model) => model.id === criticRouting.model || model.apiModelId === criticRouting.model,
    );
    const criticMaxTokens = criticOutputTokenBudget({
      provider: provider.name,
      modelMaxOutputTokens: criticModelDef?.maxOutputTokens,
      evidenceChars: transcriptText.length + criticPrompt.length,
      changedPathCount: reviewContract.scope.length,
      skillCount: workerDelivery?.skills.length,
    });
    // The critic is a FRESH-context agent — it never shares the manager's
    // conversation. The manager briefs it here: the original objective plus
    // what to scrutinize, so the review judges fitness-for-purpose instead of
    // vibing over an anonymous transcript.
    const criticId = `critic-${nanoid(8)}`;
    persistSkillDeliveryEvidence(
      await this.host.resolveSessionWorkingDirectory(sessionId),
      criticId,
      criticCompilation.skillDelivery,
    );
    const identity: AgentIdentity = {
      id: criticId,
      name: 'Critic',
      role: 'critic',
      model: criticRouting.model,
      provider: provider.name,
      domain: 'critic',
      glowColor: DOMAIN.GLOW_COLORS.critic,
    };
    const criticAbort = new AbortController();
    let criticSessionWd = '';
    try {
      // Said before the copy: until the reviewer appears this is the only sign
      // that the requested review is actually under way.
      this.host.emitWSMessage(sessionId, 'system.info', {
        message: `Critic ${routeKey} is preparing its copy of the project.`,
      });
      criticSessionWd = await createCriticWorkspace(reviewDirectory, {
        signal: this.deps.runtimes.peek(sessionId)?.abort?.signal,
        priority: pathsNamedIn(
          reviewDirectory,
          `${task ?? ''}\n${typeof proposedResponse?.content === 'string' ? proposedResponse.content : ''}`,
        ),
      });
      writeFileSync(
        join(criticSessionWd, responseFile),
        redactSecretsInText(
          typeof proposedResponse?.content === 'string'
            ? proposedResponse.content
            : JSON.stringify(proposedResponse?.content ?? ''),
          200_000,
        ),
        { mode: 0o600 },
      );
    } catch (error) {
      if (criticSessionWd) discardTree(criticSessionWd);
      const message = `Could not create the critic's disposable filesystem mirror: ${error instanceof Error ? error.message : String(error)}`;
      return {
        passed: false,
        feedback: message,
        model: criticRouting.model,
        provider: criticRouting.provider,
        // Workspace creation is host infrastructure, not a property of this
        // route — another route would hit the same wall.
        infraFailure: { route: routeKey, error: message, routeSpecific: false },
      };
    }
    const settingsRoot = await this.host.resolveSessionWorkingDirectory(sessionId);
    const ownerSignal = this.deps.runtimes.peek(sessionId)?.abort?.signal;
    const reviewSignal = ownerSignal
      ? AbortSignal.any([ownerSignal, criticAbort.signal])
      : criticAbort.signal;
    const criticCtx: ToolContext = {
      sessionId,
      agentId: criticId,
      callerRole: 'critic',
      settingsRoot,
      workingDirectory: criticSessionWd,
      requiredWorkspaceRoot: criticSessionWd,
      reviewWorkspaceRoot: criticSessionWd,
      allowedPaths: [criticSessionWd],
      isSandboxed: true,
      sandboxOptions: {
        ...resolveSandboxOptions(this.host.settingsForSession(sessionId), true, 'always'),
        isSandboxed: true,
        pathConfinement: true,
        commandWhitelist: false,
        metacharacters: false,
      },
      signal: reviewSignal,
      approvedToolCallIds: new Set(),
      waitForUserInput: (question, options, opts) =>
        this.host.waitForUserInputInternal(sessionId, question, options, opts),
      requestToolApproval: (call, reason) =>
        this.host.approveAgentAction(
          sessionId,
          criticId,
          task ?? 'Review response',
          call,
          reason,
          reviewSignal,
        ),
      delegateToWorker: (subtask, domain, skills) =>
        runAtDelegationDepth(currentDelegationDepth() + 1, () =>
          this.spawnCriticSpecialist(criticId, subtask, domain, skills),
        ),
      manageReviewAgents: (input) => this.manageCriticSpecialists(criticId, input),
      requestManagerInput: (question) =>
        this.host.handleManagerInquiry(sessionId, criticId, question),
    };
    // Plan still permits an approved verification experiment in the disposable
    // copy; it never grants writes to the producer's project.
    Object.defineProperty(criticCtx, 'permissionPolicy', {
      enumerable: true,
      get: () => {
        const policy = resolveToolPermissionPolicy(this.host.settingsForSession(sessionId), 'act');
        return policy;
      },
    });

    const criticSettings = this.host.settingsForSession(sessionId);
    const criticMaxTurns =
      criticSettings.autonomyLimitsEnabled === true ? 15 : Number.MAX_SAFE_INTEGER;

    const thread: AgentThreadState = {
      sessionId,
      identity,
      kind: 'critic',
      status: 'thinking',
      providerName: provider.name,
      modelId: criticRouting.model,
      systemPrompt: criticSystemPrompt,
      promptManifestHash: criticCompilation.manifest.hash,
      taskContractHash: criticCompilation.manifest.taskContractHash,
      skillDelivery: criticCompilation.skillDelivery,
      promptCache: criticCompilation.promptCache,
      cacheLaneKind: 'critic',
      toolRole: 'critic',
      fallbacks: [],
      maxTurns: criticMaxTurns,
      maxTokens: criticMaxTokens,
      messages: [
        { role: 'user', content: criticPrompt },
        ...(workerMessages ?? []).filter(
          (message) =>
            Array.isArray(message.content) &&
            message.content.some((block) => block.type === 'image'),
        ),
      ],
      threadEntries: [],
      ctx: criticCtx,
      ownerRunHandle: this.deps.runContext.getStore(),
      abort: criticAbort,
      busy: true,
      updatedAt: Date.now(),
    };
    this.deps.agentThreads.set(criticId, thread);
    try {
      // Persist membership before the first visible critic event. A restart
      // after agent.spawned must have enough durable identity to close this
      // exact card rather than replaying it as permanently thinking.
      await this.host.recordAgentThreadRunMembership(thread, true);
    } catch (error) {
      this.deps.agentThreads.delete(criticId);
      discardTree(criticSessionWd);
      const message = `Could not durably start the critic: ${error instanceof Error ? error.message : String(error)}`;
      return {
        passed: false,
        feedback: message,
        model: criticRouting.model,
        provider: provider.name,
        // Lifecycle persistence is host infrastructure, not a property of
        // this route — another route would hit the same wall.
        infraFailure: { route: routeKey, error: message, routeSpecific: false },
      };
    }
    this.deps.events.emitAgentSpawned(
      sessionId,
      identity,
      'Review delegated work',
      this.deps.managerAgentId,
    );
    this.host.appendAgentThreadEntry(thread, 'manager', criticPrompt);
    const reviewCallId = `review-${criticId}`;
    this.host.emitWSMessage(sessionId, 'stream.tool_call', {
      agentId: this.deps.managerAgentId,
      toolCall: { id: reviewCallId, name: 'critic_review', input: { agentId: criticId, task } },
    });

    try {
      const requiresChecks = reviewContract.requiredEvidence.some((item) =>
        /deterministic checks/i.test(item),
      );
      hardCheckResult = await this.host.runHardChecks(
        sessionId,
        criticSessionWd,
        criticCtx,
        criticId,
        requiresChecks,
      );
      hardChecksBlocked = hardCheckResult.ranChecks === true && !hardCheckResult.passed;
      const partialNote = existsSync(join(criticSessionWd, PARTIAL_COPY_NOTE))
        ? `\nYour verification copy is partial (see ${PARTIAL_COPY_NOTE}); do not report a file as missing because it is absent here.`
        : '';
      const checkEvidence = `Host-run verification evidence:\n${JSON.stringify(hardCheckResult)}${partialNote}`;
      thread.messages.push({ role: 'user', content: checkEvidence });
      this.host.appendAgentThreadEntry(thread, 'manager', checkEvidence);
      if (!hardChecksBlocked) {
        await this.host.runAgentThread(criticId, provider);
      } else {
        // Deterministic checks already block this result, so a model review
        // cannot change the verdict. Fail fast with the check evidence instead
        // of spending another review turn, and close the thread card cleanly.
        thread.busy = false;
        thread.status = 'done';
        thread.updatedAt = Date.now();
        this.host.emitWSMessage(sessionId, 'agent.status', {
          agentId: criticId,
          status: 'done',
        });
        await this.host.recordAgentThreadRunMembership(thread, false).catch(() => undefined);
      }
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const partialAssistant = [...thread.messages]
        .reverse()
        .find((message) => message.role === 'assistant' && !message.tool_calls?.length);
      const partialText =
        typeof partialAssistant?.content === 'string'
          ? redactSecretsInText(partialAssistant.content, 8_000).trim()
          : '';
      const partialLabel = partialText
        ? 'Critic ran and produced partial output before the execution error.'
        : 'Critic execution failed before a complete report was produced.';
      const failureOutput = [
        `${partialLabel}\n${errorMessage}`,
        partialText ? `Partial critic output:\n${partialText}` : '',
        `Host-run verification evidence:\n${JSON.stringify(hardCheckResult)}`,
      ]
        .filter(Boolean)
        .join('\n\n');
      serverLog.debug(
        { err: errorMessage, hasPartialOutput: Boolean(partialText) },
        'Critic failed to run',
      );
      thread.busy = false;
      thread.status = reviewSignal.aborted ? 'done' : 'error';
      this.host.emitWSMessage(sessionId, 'agent.status', {
        agentId: criticId,
        status: thread.status,
      });
      await this.host.recordAgentThreadRunMembership(thread, false).catch(() => undefined);
      this.deps.workers.removeWorker(criticId);
      discardTree(criticSessionWd);
      this.host.emitWSMessage(sessionId, 'stream.tool_result', {
        agentId: this.deps.managerAgentId,
        toolResult: {
          callId: reviewCallId,
          name: 'critic_review',
          output: failureOutput,
          isError: true,
          durationMs: 0,
          criticOutcome: partialText ? 'run_failed_after_output' : 'run_failed',
        },
      });
      return {
        passed: false,
        feedback: failureOutput,
        model: criticRouting.model,
        provider: provider.name,
        // A crash while this route ran is retryable on another route; an abort
        // is a user cancellation and returns as an ordinary failure.
        ...(reviewSignal.aborted
          ? {}
          : {
              infraFailure: {
                route: routeKey,
                error: errorMessage,
                routeSpecific: true,
              },
            }),
      };
    } finally {
      this.cleanupCriticSpecialists(criticId);
    }

    const lastContent =
      [...thread.threadEntries].reverse().find((entry) => entry.role === 'assistant')?.content ??
      '';
    const report = parseCriticReport(lastContent, workerDelivery?.skills ?? []);
    const passed = hardCheckResult.passed && report?.verdict === 'PASS';
    const criticUsage = this.deps.workers.getUsage(criticId);
    if (criticUsage?.usageKnown)
      this.host.recordWorkerUsage(sessionId, {
        provider: provider.name,
        model: criticRouting.model,
        tokensIn: criticUsage.tokensIn,
        tokensOut: criticUsage.tokensOut,
      });
    this.deps.workers.removeWorker(criticId);
    const feedback = [
      ...(!reviewIndependent
        ? [
            'UNVERIFIED: Critic shares a manager or builder identity. This review is not independent.',
          ]
        : []),
      ...(hardCheckResult.passed
        ? []
        : [
            `### Hard checks failed and remain blocking\n\n\`\`\`text\n${hardCheckResult.output.trim()}\n\`\`\``,
          ]),
      ...(report || hardChecksBlocked
        ? []
        : ['Critic report is malformed or omits required skill review evidence.']),
      report ? formatCriticReport(report) : lastContent.trim(),
    ]
      .filter(Boolean)
      .join('\n\n');
    this.host.emitWSMessage(sessionId, 'stream.tool_result', {
      agentId: this.deps.managerAgentId,
      toolResult: {
        callId: reviewCallId,
        name: 'critic_review',
        output: feedback,
        isError: !passed,
        durationMs: 0,
        criticOutcome: passed ? 'passed' : 'verdict_failed',
      },
    });
    discardTree(criticSessionWd);
    if (!report && hardCheckResult.passed) {
      // The run completed but produced no usable verdict — the route is
      // malfunctioning, so another route gets the attempt instead of the
      // malformed text being fed back as review findings.
      return {
        passed: false,
        feedback,
        model: criticRouting.model,
        provider: provider.name,
        infraFailure: {
          route: routeKey,
          error: 'Critic returned a malformed report',
          routeSpecific: true,
        },
      };
    }
    const afterCritic = await this.deps.events.runWorkflowHooks('after-critic', sessionId, {
      task: task ?? 'Review delegated work',
      passed,
      feedback,
    });
    if (afterCritic.decision === 'deny') {
      return {
        passed: false,
        feedback: `Critic result rejected by workflow hook: ${afterCritic.reason ?? 'no reason supplied'}`,
        model: criticRouting.model,
        provider: provider.name,
      };
    }
    reviewSignal.throwIfAborted();
    const producerThread = skillReviewContext?.producerAgentId
      ? this.deps.agentThreads.get(skillReviewContext.producerAgentId)
      : undefined;
    if (passed && producerThread?.sessionId === sessionId && producerThread.ctx.deferResponse) {
      const answer = [...(workerMessages ?? [])]
        .reverse()
        .find((message) => message.role === 'assistant' && !message.tool_calls?.length);
      if (typeof answer?.content === 'string') {
        this.host.releaseDeferredAgentResponse(producerThread, answer.content);
      }
    }
    return {
      passed,
      feedback,
      model: criticRouting.model,
      provider: provider.name,
      report: report ?? undefined,
      independent: reviewIndependent,
      skillDelivery: criticCompilation.skillDelivery,
      hardChecks: hardCheckResult,
    };
  }

  /** Goal Mode completion claims pass through the same global Critic switch and quality gate. */
  async verifyGoalItem(
    sessionId: string,
    objective: string,
    itemTitle: string,
    producerEvidence: string,
    preferredModel?: string,
    producerProvider?: ProviderName,
  ): Promise<CriticGateResult> {
    const session = await this.host.sessionStore()?.get(sessionId);
    if (!session) {
      return { passed: false, feedback: 'Goal verification session is unavailable.' };
    }
    let reviewDirectory: string;
    try {
      reviewDirectory = await this.host.resolveSessionWorkingDirectory(sessionId);
    } catch (error) {
      return {
        passed: false,
        feedback: `Goal verification project is unavailable: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const safeObjective = sanitizeForPrompt(redactSecretsInText(objective, 2_000), 2_000);
    const safeItemTitle = sanitizeForPrompt(redactSecretsInText(itemTitle, 1_000), 1_000);
    const safeEvidence = sanitizeForPrompt(redactSecretsInText(producerEvidence, 8_000), 8_000);
    return this.runCriticGate(
      sessionId,
      [
        {
          role: 'user',
          content:
            `Goal objective: ${safeObjective}\n` +
            `Checklist item claimed complete: ${safeItemTitle}\n` +
            `Producer-submitted evidence (a claim, not a verdict):\n${safeEvidence}\n\n` +
            'Inspect the actual workspace, independently reproduce the relevant checks, and verify whether the evidence genuinely proves this item complete.',
        },
      ],
      reviewDirectory,
      preferredModel,
      `Verify Goal Mode checklist item: ${safeItemTitle}`,
      preferredModel && producerProvider
        ? { provider: producerProvider, model: preferredModel }
        : undefined,
    );
  }

  /** A repeated blocker is terminal only after the enabled Critic accepts that it is real. */
  async verifyGoalBlocker(
    sessionId: string,
    objective: string,
    itemTitle: string,
    blocker: string,
    preferredModel?: string,
    producerProvider?: ProviderName,
  ): Promise<CriticGateResult> {
    const session = await this.host.sessionStore()?.get(sessionId);
    if (!session) {
      return { passed: false, feedback: 'Goal blocker verification session is unavailable.' };
    }
    let reviewDirectory: string;
    try {
      reviewDirectory = await this.host.resolveSessionWorkingDirectory(sessionId);
    } catch (error) {
      return {
        passed: false,
        feedback: `Goal blocker project is unavailable: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    return this.runCriticGate(
      sessionId,
      [
        {
          role: 'user',
          content: `Goal objective: ${objective}\nActive item: ${itemTitle}\nProposed blocker after repeated attempts: ${blocker}\nVerify whether this is a genuine blocker that requires the goal to stop.`,
        },
      ],
      reviewDirectory,
      preferredModel,
      `Adjudicate Goal Mode blocker: ${blocker}`,
      preferredModel && producerProvider
        ? { provider: producerProvider, model: preferredModel }
        : undefined,
    );
  }

  async runHardChecks(
    sessionId: string,
    workingDirectory: string,
    reviewContext?: ToolContext,
    agentId?: string,
    required = true,
  ): Promise<{ passed: boolean; output: string; ranChecks?: boolean }> {
    const checks = required ? discoverVerificationChecks(workingDirectory) : [];
    if (checks.length === 0) {
      if (!required)
        return {
          passed: true,
          output: 'No repository checks apply; independently evaluate the answer and its evidence.',
          ranChecks: false,
        };
      const report = emptyQualityGateReport(
        'No repository-owned deterministic verification command was discovered.',
      );
      return {
        passed: false,
        output: `QUALITY_GATE_REPORT ${JSON.stringify(report)}`,
        ranChecks: false,
      };
    }
    return this.executeVerificationChecks(
      sessionId,
      workingDirectory,
      checks,
      reviewContext,
      agentId,
    );
  }

  /** Checks after reconciled work lands in the destination checkout. Run any
   *  repository-owned checks, but a repository with none is not a verification
   *  failure: the work already landed and there is no test command to run. */
  async runRepositoryChecks(
    sessionId: string,
    workingDirectory: string,
    reviewContext?: ToolContext,
    agentId?: string,
  ): Promise<{ passed: boolean; output: string }> {
    const checks = discoverVerificationChecks(workingDirectory);
    if (checks.length === 0) {
      return {
        passed: true,
        output:
          'No repository-owned deterministic verification command was discovered; no repository checks apply to the destination tree.',
      };
    }
    return this.executeVerificationChecks(
      sessionId,
      workingDirectory,
      checks,
      reviewContext,
      agentId,
    );
  }

  private async executeVerificationChecks(
    sessionId: string,
    workingDirectory: string,
    checks: ReturnType<typeof discoverVerificationChecks>,
    reviewContext?: ToolContext,
    agentId?: string,
  ): Promise<{ passed: boolean; output: string; ranChecks: boolean }> {
    const bash = this.deps.tools.get('bash');
    if (!bash) {
      return {
        passed: false,
        output: 'The deterministic-check runner is unavailable; result is unverified.',
        ranChecks: false,
      };
    }
    const outputs: string[] = [];
    for (const check of checks) {
      const command = check.command;
      const call = { id: nanoid(), name: 'bash', input: { command, timeout: 120 } };
      if (agentId)
        this.host.emitWSMessage(sessionId, 'stream.tool_call', { agentId, toolCall: call });
      const result = reviewContext
        ? await this.deps.tools.execute(reviewContext, call)
        : await bash.run(
            { sessionId, workingDirectory, allowedPaths: [workingDirectory], isSandboxed: true },
            call,
          );
      if (agentId)
        this.host.emitWSMessage(sessionId, 'stream.tool_result', {
          agentId,
          toolResult: withoutToolImages(result),
        });
      outputs.push(
        `SOURCE: ${check.source}\nREASON: ${check.reason}\n$ ${command}\n${result.output}`,
      );
      if (result.isError) return { passed: false, output: outputs.join('\n\n'), ranChecks: true };
    }
    return { passed: true, output: outputs.join('\n\n'), ranChecks: true };
  }

  /** Signed CLI calls can only borrow the exact active review context that the
   * host created. A model-supplied directory never establishes review authority. */
  getCriticToolContext(sessionId: string, workspaceRoot: string): ToolContext | undefined {
    const thread = [...this.deps.agentThreads.values()].find(
      (candidate) =>
        candidate.sessionId === sessionId &&
        candidate.toolRole === 'critic' &&
        candidate.busy &&
        candidate.ctx.workingDirectory === realpathSync(workspaceRoot),
    );
    if (!thread || thread.ctx.signal?.aborted) return undefined;
    return thread.ctx;
  }

  async executeCriticBridgeTool(
    sessionId: string,
    workspaceRoot: string,
    call: ToolCallInput,
    signal: AbortSignal,
  ): Promise<ToolCallOutput> {
    const ctx = this.getCriticToolContext(sessionId, workspaceRoot);
    const thread = ctx?.agentId ? this.deps.agentThreads.get(ctx.agentId) : undefined;
    if (!ctx || !thread?.ownerRunHandle)
      throw new Error('Active Critic execution grant unavailable');
    return this.deps.runContext.run(thread.ownerRunHandle, async () => {
      this.host.assertRunHandleActive(thread.ownerRunHandle!);
      const scoped = deriveToolContext(ctx, { signal: AbortSignal.any([ctx.signal!, signal]) });
      this.host.emitWSMessage(sessionId, 'stream.tool_call', {
        agentId: thread.identity.id,
        toolCall: call,
      });
      const result = await this.deps.tools.execute(scoped, call);
      this.host.emitWSMessage(sessionId, 'stream.tool_result', {
        agentId: thread.identity.id,
        toolResult: withoutToolImages(result),
      });
      this.host.appendAgentThreadEntry(
        thread,
        'manager',
        `Verification tool ${call.name}:\n${redactSecretsInText(result.output, 8_000)}`,
      );
      return result;
    });
  }

  async approveAgentAction(
    sessionId: string,
    agentId: string,
    objective: string,
    call: ToolCallInput,
    reason: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    signal.throwIfAborted();
    const thread = this.deps.agentThreads.get(agentId);
    const action = redactSecretsInText(
      JSON.stringify({ tool: call.name, input: call.input }),
      12_000,
    );
    const answer = await this.host.waitForUserInputInternal(
      sessionId,
      `Agent requests permission for: ${objective}\n\n${reason}\n\n${action}`,
      ['Allow once', 'Reject'],
      { allowOther: false, allowKeepChatting: false },
    );
    signal.throwIfAborted();
    if (thread)
      this.host.appendAgentThreadEntry(
        thread,
        'manager',
        `User ${answer === 'Allow once' ? 'approved' : 'rejected'} ${call.name}.`,
      );
    return answer === 'Allow once';
  }

  private async spawnCriticSpecialist(
    criticId: string,
    task: string,
    domain = 'test',
    skills?: SkillAssignment,
  ): Promise<string> {
    const parent = this.deps.agentThreads.get(criticId);
    if (!parent || parent.reviewParentId || parent.ctx.signal?.aborted)
      throw new Error('Review owner unavailable');
    if (
      [...this.deps.agentThreads.values()].filter((thread) => thread.reviewParentId === criticId)
        .length >= 4
    )
      throw new Error('This review already has four specialists; reuse an existing specialist.');
    const routing = this.host.resolveIndependentRouting(
      parent.modelId,
      parent.providerName,
      domain as WorkerDomain,
      [],
      task,
      'worker',
      parent.ctx.settingsRoot,
    );
    if (!routing) throw new Error('No specialist model is available in the configured pool');
    const provider = await this.deps.providers.resolveProvider(routing.model, routing.provider);
    if (!provider) throw new Error('Review specialist provider unavailable');
    const directory = await createCriticWorkspace(parent.ctx.workingDirectory);
    const abort = new AbortController();
    const id = `review-worker-${nanoid(8)}`;
    const ledger = this.host.bridgeToolLedgerPromptSuffix(parent.sessionId);
    const contract = createTaskContract(task, {
      skillAssignment: skills,
      ...(ledger ? { constraints: [ledger.trimStart()] } : {}),
    });
    const childRouteHint =
      this.deps.runtimes
        .peek(parent.sessionId)
        ?.contextShrinkHints.get(contextShrinkHintKey(provider.name, routing.model)) ?? 0;
    const childFloorChars = childRouteHint >= 3 ? 800 : childRouteHint >= 2 ? 1600 : undefined;
    const childRoleGuidance = projectRoleGuidancePrompt(
      this.host.sessionSettingsRoot(parent.sessionId),
      workerGuidanceRole(domain),
      childFloorChars,
    );
    const compilation = compilePrompt({
      enforceSkillPreviewAdmission: true,
      role: 'worker',
      provider: provider.name,
      model: routing.model,
      workingDirectory: parent.ctx.settingsRoot ?? directory,
      taskContract: contract,
      occupiedContextTokenUpperBound:
        textTokenUpperBound(task) + textTokenUpperBound(childRoleGuidance),
      reservedOutputTokens: WORKER_OUTPUT_TOKEN_LIMIT,
      skillSelection: skillBudgetSelection(
        this.host.sessionSettingsRoot(parent.sessionId),
        parent.sessionId,
      ),
    });
    const tools = this.deps.tools
      .getToolDefsForRole('critic', parent.ctx.settingsRoot ?? directory)
      .filter((tool) => !['delegate_to_worker', 'manage_review_agents'].includes(tool.name));
    const ctx = deriveToolContext(parent.ctx, {
      agentId: id,
      workingDirectory: directory,
      allowedPaths: [directory],
      requiredWorkspaceRoot: directory,
      reviewWorkspaceRoot: directory,
      signal: AbortSignal.any([parent.ctx.signal!, abort.signal]),
      allowedToolNames: new Set(tools.map((tool) => tool.name)),
      approvedToolCallIds: new Set(),
      delegateToWorker: undefined,
      manageReviewAgents: undefined,
    });
    const childSettings = this.host.settingsForSession(parent.sessionId);
    const criticSpecialistMaxTurns =
      childSettings.autonomyLimitsEnabled === true ? 12 : Number.MAX_SAFE_INTEGER;

    const child: AgentThreadState = {
      sessionId: parent.sessionId,
      identity: {
        id,
        name: `${domain} Review Specialist`,
        role: 'reviewer',
        model: routing.model,
        provider: provider.name,
        domain: 'review',
        glowColor: DOMAIN.GLOW_COLORS.review,
      },
      kind: 'worker',
      toolRole: 'critic',
      fallbacks: [],
      reviewParentId: criticId,
      status: 'thinking',
      providerName: provider.name,
      modelId: routing.model,
      systemPrompt:
        compilation.systemPrompt +
        childRoleGuidance +
        '\nYou report to the Critic. Verify or red-team the assigned claim in your private experimental copy, without modifying the producer project. Return findings and exact evidence to the Critic, not a user completion. Commands follow the same Kory permission preset as the parent review.',
      promptManifestHash: compilation.manifest.hash,
      taskContractHash: compilation.manifest.taskContractHash,
      skillDelivery: compilation.skillDelivery,
      promptCache: compilation.promptCache,
      cacheLaneKind: 'critic',
      maxTurns: criticSpecialistMaxTurns,
      maxTokens: WORKER_OUTPUT_TOKEN_LIMIT,
      messages: [{ role: 'user', content: task }],
      threadEntries: [],
      ctx,
      abort,
      ownerRunHandle: parent.ownerRunHandle,
      busy: true,
      updatedAt: Date.now(),
    };
    this.deps.agentThreads.set(id, child);
    await this.host.recordAgentThreadRunMembership(child, true);
    this.deps.events.emitAgentSpawned(parent.sessionId, child.identity, task, criticId);
    this.host.appendAgentThreadEntry(child, 'manager', task);
    await this.host.runAgentThread(id, provider, false);
    return JSON.stringify({
      agentId: id,
      evidence: formatMessagesForCriticUtil(child.messages, 12_000),
      skills: compilation.skillDelivery.skills,
    });
  }

  private async manageCriticSpecialists(
    criticId: string,
    input: Record<string, unknown>,
  ): Promise<string> {
    const children = [...this.deps.agentThreads.values()].filter(
      (thread) => thread.reviewParentId === criticId,
    );
    if (input.action === 'list')
      return JSON.stringify(
        children.map((child) => ({ agentId: child.identity.id, status: child.status })),
      );
    const child = children.find((thread) => thread.identity.id === input.agentId);
    if (!child) throw new Error('The agent does not belong to this review');
    if (input.action === 'cancel') {
      child.abort?.abort();
      return `Cancelled ${child.identity.id}`;
    }
    if (input.action !== 'message' || typeof input.message !== 'string' || !input.message.trim())
      throw new Error('A nonempty follow-up message is required');
    if (child.busy) throw new Error('Specialist is already running');
    child.ctx.signal?.throwIfAborted();
    child.messages.push({ role: 'user', content: input.message });
    this.host.appendAgentThreadEntry(child, 'manager', input.message);
    await this.host.runAgentThread(child.identity.id, undefined, false);
    return JSON.stringify({
      agentId: child.identity.id,
      evidence: formatMessagesForCriticUtil(child.messages, 12_000),
    });
  }

  cleanupCriticSpecialists(criticId: string): void {
    for (const thread of this.deps.agentThreads.values()) {
      if (thread.reviewParentId !== criticId) continue;
      thread.abort?.abort();
      discardTree(thread.ctx.workingDirectory);
    }
  }
}
