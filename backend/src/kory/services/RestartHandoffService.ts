// RestartHandoffService — durable answered-question handoffs, extracted from
// KoryManager.
//
// When a backend restart leaves a user question answered but its replacement
// turn unexecuted, the durable SessionRun restart handoff is the recovery
// surface: this service claims the handoff lease, projects the resumed answer
// onto the exact conversation boundary, reserves a turn through the normal
// admission path and consumes the lease only once the durable response
// exists. Ownership is process-local (the owner tag is minted per manager)
// while the lease is durable, so two backends can never double-execute the
// same resumed answer.
//
// Turn admission, dispatch and session lookup stay manager-owned and arrive
// through the RestartHandoffHost seam.

import type { Session } from '@koryphaios/shared';

import { ConflictError } from '../../errors/types';
import { koryLog } from '../../logger';
import { laneWrap } from '../../runtime/lanes';
import type { SessionRunCoordinator } from '../../runs/session-run-coordinator';
import type { SessionRunRestartHandoff } from '../../runs/session-run-store';
import type { IMessageStore } from '../../stores/message-store';
import type { ISessionStore } from '../../stores/session-store';
import type {
  AdmittedTaskInput,
  SessionTurnAdmission,
  SessionTurnReason,
  SessionTurnResult,
} from '../manager';

/** Seams into KoryManager: session resolution and the turn admission pipeline
 *  remain manager-owned so a handoff executes exactly like any other turn. */
export interface RestartHandoffHost {
  /** Late-bound store accessors (the manager's store fields are replaceable). */
  sessionStore(): ISessionStore | undefined;
  messageStore(): IMessageStore | undefined;
  getActiveSession(sessionId: string): Promise<Session | undefined>;
  reserveSessionTurn(
    sessionId: string,
    reason: SessionTurnReason,
  ): Promise<SessionTurnAdmission | null>;
  cancelSessionTurn(admission: SessionTurnAdmission, reason: string): Promise<void>;
  rejectSessionTurn(admission: SessionTurnAdmission, reason: string): Promise<void>;
  dispatchAdmittedTask(
    admission: SessionTurnAdmission,
    input: AdmittedTaskInput,
  ): Promise<SessionTurnResult>;
}

export interface RestartHandoffServiceDependencies {
  runs?: SessionRunCoordinator;
  host: RestartHandoffHost;
}

export class RestartHandoffService {
  private readonly owner = `kory-manager-${crypto.randomUUID()}`;
  private readonly tasks = new Map<string, Promise<void>>();
  private readonly consumers = new Map<
    string,
    { sessionId: string; controller: AbortController }
  >();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: RestartHandoffServiceDependencies) {}

  private get host(): RestartHandoffHost {
    return this.deps.host;
  }

  /** Requeue expired leases and schedule every pending durable handoff.
   *  Called at backend recovery time and periodically thereafter. */
  async recover(): Promise<{ requeued: number; queued: number }> {
    if (!this.deps.runs) return { requeued: 0, queued: 0 };
    const requeued = this.deps.runs.requeueExpiredRestartHandoffs(Date.now(), 100);
    const pending = this.deps.runs.listPendingRestartHandoffs(100);
    for (const handoff of pending) this.schedule(handoff);
    return { requeued, queued: pending.length };
  }

  schedule(handoff: SessionRunRestartHandoff): void {
    if (!this.deps.runs || this.tasks.has(handoff.id)) return;
    const retryTimer = this.retryTimers.get(handoff.id);
    if (retryTimer) {
      clearTimeout(retryTimer);
      this.retryTimers.delete(handoff.id);
    }
    const controller = new AbortController();
    this.consumers.set(handoff.id, {
      sessionId: handoff.sessionId,
      controller,
    });
    const task = this.process(handoff.id, controller.signal)
      .catch((error: unknown) => {
        koryLog.error(
          { handoffId: handoff.id, sessionId: handoff.sessionId, error },
          'Durable answered-question handoff failed',
        );
      })
      .finally(() => {
        this.tasks.delete(handoff.id);
        this.consumers.delete(handoff.id);
      });
    this.tasks.set(handoff.id, task);
  }

  private scheduleRetry(handoffId: string, attemptCount: number): void {
    if (!this.deps.runs || this.retryTimers.has(handoffId)) return;
    const delayMs = Math.min(30_000, Math.max(500, 500 * 2 ** Math.min(attemptCount, 6)));
    const timer = setTimeout(() => {
      this.retryTimers.delete(handoffId);
      const pending = this.deps.runs?.getRestartHandoff(handoffId);
      if (pending?.state === 'pending') this.schedule(pending);
    }, delayMs);
    timer.unref?.();
    this.retryTimers.set(handoffId, timer);
  }

  // ─── Consumer/session management (used by cancel, cleanup and shutdown) ───

  /** Whether a restart-handoff consumer is executing for this session. */
  hasConsumerForSession(sessionId: string): boolean {
    return [...this.consumers.values()].some((consumer) => consumer.sessionId === sessionId);
  }

  /** Abort every handoff consumer for the session; consumers requeue or
   *  abandon their durable lease themselves from the abort signal. */
  abortConsumersForSession(sessionId: string): void {
    for (const consumer of this.consumers.values()) {
      if (consumer.sessionId === sessionId) consumer.controller.abort();
    }
  }

  /** Abort consumers and drop their retry timers (session cleanup). */
  cancelSessionHandoffs(sessionId: string): void {
    for (const [handoffId, consumer] of this.consumers) {
      if (consumer.sessionId !== sessionId) continue;
      consumer.controller.abort();
      const retry = this.retryTimers.get(handoffId);
      if (retry) clearTimeout(retry);
      this.retryTimers.delete(handoffId);
    }
  }

  /** Abort every consumer (manager shutdown). */
  abortAll(): void {
    for (const consumer of this.consumers.values()) consumer.controller.abort();
  }

  /** Clear every pending retry timer. */
  clearRetryTimers(): void {
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
  }

  /** Resolve once every in-flight handoff runner has settled. */
  async settleAll(): Promise<void> {
    await Promise.allSettled([...this.tasks.values()]);
  }

  private async process(handoffId: string, signal: AbortSignal): Promise<void> {
    const runs = this.deps.runs;
    const sessions = this.host.sessionStore();
    const messages = this.host.messageStore();
    if (!runs || !sessions || !messages) return;
    if (signal.aborted) return;
    const LEASE_MS = 30_000;
    const claimed = runs.claimRestartHandoff(handoffId, this.owner, LEASE_MS);
    if (!claimed) return;
    const userMessageId = `restart-user-${claimed.id}`;
    const responseMessageId = `restart-response-${claimed.id}`;
    // Lane-contained: a throwing renewal must degrade the handoff lane, never
    // reach the process as an uncaught timer exception.
    // eslint-disable-next-line no-restricted-globals -- Existing per-turn/instance timer wrapped with laneWrap/laneRun or unref()d; see AGENTS.md fault isolation
    const renew = setInterval(
      laneWrap('manager.restart-handoff-renew', () => {
        const renewed = runs.renewRestartHandoff(claimed.id, claimed.claimToken, LEASE_MS);
        if (!renewed) clearInterval(renew);
      }),
      LEASE_MS / 3,
    );
    renew.unref?.();

    let admission: SessionTurnAdmission | null = null;
    let executionProjected = false;
    try {
      if (signal.aborted) return;
      // A prior attempt that durably projected its final answer is complete
      // even if the process died before acknowledging this command lease.
      if (await messages.getById(claimed.sessionId, responseMessageId)) {
        runs.consumeRestartHandoff(claimed.id, claimed.claimToken);
        return;
      }
      if (!claimed.expectedBoundary) {
        runs.abandonRestartHandoff(
          claimed.id,
          claimed.claimToken,
          'legacy restart handoff has no conversation boundary',
        );
        return;
      }
      if (await messages.getById(claimed.sessionId, userMessageId)) {
        // The prior owner crossed the durable execution boundary. Retrying a
        // model/tool turn could duplicate external side effects, so surface the
        // interrupted SessionRun and require an explicit user retry.
        runs.abandonRestartHandoff(
          claimed.id,
          claimed.claimToken,
          'replacement turn previously started but has no durable response',
        );
        return;
      }
      const session = await this.host.getActiveSession(claimed.sessionId);
      if (signal.aborted) return;
      if (!session) {
        const requeued = runs.requeueRestartHandoff(
          claimed.id,
          claimed.claimToken,
          'session unavailable or archived',
        );
        if (requeued) this.scheduleRetry(claimed.id, claimed.attemptCount);
        return;
      }
      admission = await this.host.reserveSessionTurn(claimed.sessionId, 'user_input_after_restart');
      if (signal.aborted) {
        if (admission) {
          await this.host.cancelSessionTurn(admission, 'restart_handoff_cancelled_before_dispatch');
          admission = null;
        }
        return;
      }
      if (!admission) {
        const requeued = runs.requeueRestartHandoff(
          claimed.id,
          claimed.claimToken,
          'session busy; retry durable handoff',
        );
        if (requeued) this.scheduleRetry(claimed.id, claimed.attemptCount);
        return;
      }
      const content = `Resume after restart. Pending question: ${claimed.question.question}\nUser answer: ${claimed.answer}`;
      try {
        await messages.addIdempotentAtBoundary(
          claimed.sessionId,
          {
            id: userMessageId,
            sessionId: claimed.sessionId,
            role: 'user',
            content,
            createdAt: claimed.createdAt,
          },
          claimed.expectedBoundary,
        );
        executionProjected = true;
      } catch (error) {
        // SQLite reports writer contention as a thrown error. With several
        // agents writing concurrently a 5s wait can be exceeded, and that is
        // not a lost answer: the handoff keeps its durable claim, so requeue
        // it instead of ending the turn. A conflict still abandons below; any
        // other error is a real persistence failure and stays fatal.
        const code = (error as { code?: unknown } | null)?.code;
        const transientStorage =
          code === 'SQLITE_BUSY' ||
          code === 'SQLITE_LOCKED' ||
          (error instanceof Error &&
            /database is locked|database table is locked/i.test(error.message));
        await this.host.rejectSessionTurn(
          admission,
          transientStorage
            ? 'restart_handoff_storage_busy'
            : 'restart_handoff_input_persistence_failed',
        );
        admission = null;
        if (transientStorage) {
          const requeued = runs.requeueRestartHandoff(
            claimed.id,
            claimed.claimToken,
            'database busy while persisting the resumed answer',
          );
          if (requeued) this.scheduleRetry(claimed.id, claimed.attemptCount);
          return;
        }
        if (error instanceof ConflictError) {
          runs.abandonRestartHandoff(
            claimed.id,
            claimed.claimToken,
            `stale conversation boundary: ${error.message}`,
          );
          return;
        }
        throw error;
      }

      if (signal.aborted) {
        await this.host.cancelSessionTurn(admission, 'restart_handoff_cancelled_before_dispatch');
        admission = null;
        return;
      }

      const work = this.host.dispatchAdmittedTask(admission, {
        userMessage: content,
        interactionMode: session.interactionMode ?? 'act',
        inputAlreadyPersisted: true,
        responseMessageId,
      });
      admission = null;
      const outcome = await work;
      const responsePersisted = await messages.getById(claimed.sessionId, responseMessageId);
      if (
        responsePersisted ||
        (outcome.status === 'waiting' && outcome.phase === 'waiting_terminal')
      ) {
        const consumed = runs.consumeRestartHandoff(claimed.id, claimed.claimToken);
        if (!consumed) throw new Error('Durable restart handoff lease expired before consumption');
        return;
      }
      runs.abandonRestartHandoff(
        claimed.id,
        claimed.claimToken,
        `replacement turn ${outcome.status}: ${outcome.reason ?? outcome.phase}; explicit retry required`,
      );
    } catch (error) {
      if (admission) {
        await (
          signal.aborted
            ? this.host.cancelSessionTurn(admission, 'restart_handoff_cancelled_before_dispatch')
            : this.host.rejectSessionTurn(admission, 'restart_handoff_dispatch_failed')
        ).catch(() => undefined);
      }
      if (signal.aborted) return;
      const reason = error instanceof Error ? error.message : String(error);
      if (executionProjected) {
        runs.abandonRestartHandoff(
          claimed.id,
          claimed.claimToken,
          `${reason}; replacement execution had already started`,
        );
      } else {
        const requeued = runs.requeueRestartHandoff(claimed.id, claimed.claimToken, reason);
        if (requeued) this.scheduleRetry(claimed.id, claimed.attemptCount);
      }
      throw error;
    } finally {
      clearInterval(renew);
    }
  }
}
