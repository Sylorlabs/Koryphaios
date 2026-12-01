// SessionReviewService — the durable change-review decision lane, extracted
// from KoryManager.
//
// Owns handleSessionResponse plus the review plumbing it depends on:
// resolving the exact session project a keep/reject decision binds to,
// building the rollback contract, publishing the durable review before it is
// exposed, and projecting accept/reject/question resolutions onto the event
// log. Destructive decisions are claimed durably before Git is touched so a
// restart terminalizes instead of re-running rollback against an unknown
// workspace.
//
// Session state, project resolution, mutation barriers and event emission
// stay manager-owned; the service reaches them through the narrow
// SessionReviewHost seam. Host callbacks are arrows that re-dispatch through
// `this.<method>` on the manager, so a test that installs an own property on
// the manager still intercepts the lane exactly as it did when this code
// lived on KoryManager itself.

import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import type {
  ChangeSummary,
  KoryAskUserResolvedPayload,
  KorySessionChangesPayload,
  KorySessionChangesResolvedPayload,
  Session,
  WSMessage,
} from '@koryphaios/shared';

import { ConflictError } from '../../errors/types';
import { processSupervisor } from '../../process-supervisor/supervisor';
import type { ISessionStore } from '../../stores/session-store';
import {
  acceptSessionReview,
  beginSessionReviewRejection,
  completeSessionReviewRejection,
  ensurePendingSessionReview,
  getPendingSessionReview,
  getSessionReview,
  terminalizeSessionReview,
  type DurableSessionReview,
  type SessionReviewRollback,
} from '../../stores/session-review-store';
import { GitManager } from '../git-manager';
import type { SessionStateService } from './SessionStateService';

/** Seams into KoryManager. Every entry is late-bound: the host closures call
 *  `this.<method>` on the manager so own-property test patches keep
 *  intercepting the review lane. */
export interface SessionReviewHost {
  getActiveSession(sessionId: string): Promise<Session | undefined>;
  resolveSessionWorkingDirectory(sessionId: string): Promise<string>;
  tryAcquireSessionMutationBarrier(sessionId: string): { release(): void } | null;
  emitWSMessage(sessionId: string, type: string, payload: WSMessage['payload']): void;
  emitThought(sessionId: string, phase: string, thought: string): void;
  emitError(sessionId: string, error: string): void;
  /* Review-lane methods re-dispatched through the manager delegates so
   * own-property test patches stay authoritative inside the service. */
  resolveSessionProjectForResponse(sessionId: string): Promise<string>;
  reviewRollbackBinding(
    sessionId: string,
  ): Promise<{ projectRoot: string | null; rollback: SessionReviewRollback }>;
  publishPendingSessionReview(
    sessionId: string,
    changes: ChangeSummary[],
  ): Promise<DurableSessionReview>;
  emitSessionReviewResolution(sessionId: string, review: DurableSessionReview): void;
  emitQuestionResolution(
    sessionId: string,
    questionId: string | undefined,
    status: KoryAskUserResolvedPayload['status'],
  ): void;
  handleSessionResponse(
    sessionId: string,
    accepted: boolean,
    expectedReview?: Pick<DurableSessionReview, 'reviewId' | 'reviewRevision'>,
    assertAuthority?: (projectRoot: string) => void,
  ): Promise<DurableSessionReview>;
}

export interface SessionReviewServiceDependencies {
  state: SessionStateService;
  sessionStore(): ISessionStore | undefined;
  host: SessionReviewHost;
}

export class SessionReviewService {
  constructor(private readonly deps: SessionReviewServiceDependencies) {}

  private get host(): SessionReviewHost {
    return this.deps.host;
  }
  /** Resolve the exact durable project for a destructive keep/reject decision.
   * Legacy/global sessions are intentionally rejected here: falling back to
   * the manager launch directory could apply session B's checkpoint to repo A. */
  async resolveSessionProjectForResponse(sessionId: string): Promise<string> {
    const sessions = this.deps.sessionStore();
    if (!sessions) {
      throw new Error('Cannot apply the change decision because the session store is unavailable');
    }
    const session = await sessions.get(sessionId);
    if (!session) {
      throw new Error(
        `Cannot apply the change decision because session ${sessionId} was not found`,
      );
    }
    const configured = session.workingDirectory?.trim();
    if (!configured) {
      throw new Error(
        'Cannot apply the change decision because this session has no project folder',
      );
    }
    const requested = resolve(configured);
    if (!existsSync(requested) || !statSync(requested).isDirectory()) {
      throw new Error(
        `Cannot apply the change decision because its project is unavailable: ${requested}`,
      );
    }
    // Historical reviews remain bound to their original checkout. Do not
    // silently migrate a destructive keep/reject decision to a new repository.
    return session.gitWorkspace?.isolation === 'independent-repository'
      ? this.host.resolveSessionWorkingDirectory(sessionId)
      : realpathSync(requested);
  }

  /** Build a durable, session-bound rollback contract before exposing a
   * change review. A best-effort `latest` snapshot is never a safe substitute
   * after restart: it can belong to another turn or an incomplete write. */
  async reviewRollbackBinding(
    sessionId: string,
  ): Promise<{ projectRoot: string | null; rollback: SessionReviewRollback }> {
    let projectRoot: string | null = null;
    try {
      projectRoot = await this.host.resolveSessionProjectForResponse(sessionId);
    } catch (error) {
      return {
        projectRoot: null,
        rollback: {
          kind: 'unavailable',
          reason: `No exact session project is available: ${error instanceof Error ? error.message : String(error)}`,
        },
      };
    }
    const baselineHash = this.deps.state.getCheckpoint(sessionId);
    if (baselineHash && new GitManager(projectRoot).isGitRepo()) {
      return { projectRoot, rollback: { kind: 'git', baselineHash } };
    }
    return {
      projectRoot,
      rollback: {
        kind: 'unavailable',
        reason:
          'No durable pre-change Git checkpoint was recorded for this review. Snapshot fallback is disabled because it cannot prove the exact pre-review baseline after restart.',
      },
    };
  }

  /** Persist the current actionable review before publishing it to the event
   * log. Replaying the event alone is never enough to authorize rollback. */
  async publishPendingSessionReview(
    sessionId: string,
    changes: ChangeSummary[],
  ): Promise<DurableSessionReview> {
    const binding = await this.host.reviewRollbackBinding(sessionId);
    const review = await ensurePendingSessionReview({
      sessionId,
      changes,
      ...binding,
    });
    if (review.status !== 'pending') {
      throw new ConflictError(
        'This change review was resolved while its projection was being prepared.',
      );
    }
    const payload: KorySessionChangesPayload = {
      changes: review.changes,
      reviewId: review.reviewId,
      reviewRevision: review.reviewRevision,
    };
    this.host.emitWSMessage(sessionId, 'session.changes', payload);
    return review;
  }

  emitSessionReviewResolution(sessionId: string, review: DurableSessionReview): void {
    const payload: KorySessionChangesResolvedPayload = {
      reviewId: review.reviewId,
      reviewRevision: review.reviewRevision,
      status:
        review.status === 'accepted' ||
        review.status === 'rejected' ||
        review.status === 'terminalized'
          ? review.status
          : 'terminalized',
      ...(review.resolutionReason ? { reason: review.resolutionReason } : {}),
    };
    this.host.emitWSMessage(sessionId, 'session.changes_resolved', payload);
  }
  emitQuestionResolution(
    sessionId: string,
    questionId: string | undefined,
    status: KoryAskUserResolvedPayload['status'],
  ): void {
    const payload: KoryAskUserResolvedPayload = {
      ...(questionId ? { questionId } : {}),
      status,
    };
    this.host.emitWSMessage(sessionId, 'kory.ask_user_resolved', payload);
  }

  async handleSessionResponse(
    sessionId: string,
    accepted: boolean,
    expectedReview?: Pick<DurableSessionReview, 'reviewId' | 'reviewRevision'>,
    assertAuthority?: (projectRoot: string) => void,
  ) {
    const sessionLease = this.host.tryAcquireSessionMutationBarrier(sessionId);
    if (!sessionLease) {
      throw new Error('Wait for active session work to finish before applying this decision');
    }
    const processLease = processSupervisor.tryAcquireAgentToolBarrier(sessionId);
    if (!processLease) {
      sessionLease.release();
      throw new Error('Wait for active agent terminals to finish before applying this decision');
    }
    try {
      if (this.deps.sessionStore() && !(await this.host.getActiveSession(sessionId))) {
        const current = await this.deps.sessionStore()?.get(sessionId);
        if (current?.archivedAt !== undefined) {
          throw new ConflictError(
            'Recover this archived chat before accepting or rejecting its changes.',
          );
        }
        throw new Error(
          `Cannot apply the change decision because session ${sessionId} was not found`,
        );
      }
      const projectRoot = await this.host.resolveSessionProjectForResponse(sessionId);
      let review = await getPendingSessionReview(sessionId);
      assertAuthority?.(projectRoot);
      // Publish a legacy in-memory review so the controller can refresh it.
      // Publication never authorizes an identity-less decision against it.
      const legacyChanges = this.deps.state.getChanges(sessionId);
      if (!review && legacyChanges.length > 0) {
        review = await this.host.publishPendingSessionReview(sessionId, legacyChanges);
      }
      if (!review) {
        const previous = await getSessionReview(sessionId);
        assertAuthority?.(projectRoot);
        if (previous?.status === 'rejecting') {
          const terminalized = await terminalizeSessionReview(
            previous,
            'Backend restarted while a rejection rollback was in progress. No additional rollback was attempted.',
          );
          if (terminalized) this.host.emitSessionReviewResolution(sessionId, terminalized);
          throw new Error(
            'The prior rejection was interrupted during rollback. Koryphaios made no additional filesystem changes; review the project manually before continuing.',
          );
        }
        if (previous) {
          throw new Error('This change review is no longer actionable.');
        }
        throw new Error('There is no pending change review for this session.');
      }
      if (
        !expectedReview ||
        typeof expectedReview.reviewId !== 'string' ||
        !expectedReview.reviewId ||
        typeof expectedReview.reviewRevision !== 'string' ||
        !expectedReview.reviewRevision
      ) {
        throw new ConflictError('Missing review identity. Refresh this review before responding.');
      }
      if (
        expectedReview.reviewId !== review.reviewId ||
        expectedReview.reviewRevision !== review.reviewRevision
      ) {
        throw new ConflictError(
          'This review has changed. Refresh it before accepting or rejecting changes.',
        );
      }
      // Recheck linked authority after all lookups, directly before the
      // synchronous revision-checked store transition can claim a decision.
      assertAuthority?.(projectRoot);
      // Older persisted reviews may use a filesystem alias (on macOS,
      // /var and /private/var). Compare physical directories on both sides.
      // Missing/unresolvable review roots still fail closed.
      let reviewProjectRoot: string | null = null;
      try {
        if (review.projectRoot) reviewProjectRoot = realpathSync(review.projectRoot);
      } catch {
        // Terminalize below without attempting a rollback.
      }
      if (reviewProjectRoot !== projectRoot) {
        const terminalized = await terminalizeSessionReview(
          review,
          'The session project changed after this review was created. Koryphaios refused to apply a decision against a different project.',
        );
        if (terminalized) this.host.emitSessionReviewResolution(sessionId, terminalized);
        throw new Error(
          'This review is bound to a different project directory. No change decision was applied.',
        );
      }

      if (accepted) {
        const resolved = await acceptSessionReview(review);
        if (!resolved) {
          throw new ConflictError('This change review was resolved by another operation.');
        }
        this.host.emitThought(sessionId, 'synthesizing', 'User accepted changes.');
        this.deps.state.clearCheckpoint(sessionId);
        this.deps.state.clearChanges(sessionId);
        this.host.emitSessionReviewResolution(sessionId, resolved);
        return resolved;
      }

      if (review.rollback.kind !== 'git') {
        const terminalized = await terminalizeSessionReview(review, review.rollback.reason);
        if (terminalized) this.host.emitSessionReviewResolution(sessionId, terminalized);
        throw new Error(`Koryphaios cannot safely reject this review: ${review.rollback.reason}`);
      }
      const baselineHash = review.rollback.baselineHash;

      // Persist the destructive operation claim first. If this backend dies
      // after Git starts, startup terminalizes the review instead of rerunning
      // reset/clean against a workspace whose current state is unknown.
      const rejecting = await beginSessionReviewRejection(review);
      if (!rejecting) {
        throw new ConflictError('This change review was resolved by another operation.');
      }
      if (rejecting.rollback.kind !== 'git') {
        const terminalized = await terminalizeSessionReview(
          rejecting,
          'The recorded Git rollback checkpoint was unavailable after the rejection was claimed.',
        );
        if (terminalized) this.host.emitSessionReviewResolution(sessionId, terminalized);
        throw new Error(
          'Koryphaios cannot safely reject this review because its rollback checkpoint is unavailable.',
        );
      }
      this.host.emitThought(sessionId, 'synthesizing', 'User rejected changes. Rolling back...');
      const projectGit = new GitManager(projectRoot);
      try {
        if (!projectGit.isGitRepo()) {
          throw new Error('The review project is no longer a Git repository.');
        }
        const rolledBack = await projectGit.rollback(baselineHash);
        if (!rolledBack) {
          throw new Error('The session project could not be restored to its recorded checkpoint.');
        }
      } catch (error) {
        const reason = `Rollback outcome is not safe to retry automatically: ${
          error instanceof Error ? error.message : String(error)
        }`;
        const terminalized = await terminalizeSessionReview(rejecting, reason);
        if (terminalized) this.host.emitSessionReviewResolution(sessionId, terminalized);
        throw error;
      }

      const resolved = await completeSessionReviewRejection(rejecting);
      if (!resolved) {
        const terminalized = await terminalizeSessionReview(
          rejecting,
          'Rollback completed but its durable acknowledgement could not be proven. No automatic retry will occur.',
        );
        if (terminalized) this.host.emitSessionReviewResolution(sessionId, terminalized);
        throw new Error(
          'Rollback completed but Koryphaios could not durably acknowledge it. No automatic retry will occur.',
        );
      }
      this.deps.state.clearCheckpoint(sessionId);
      this.deps.state.clearChanges(sessionId);
      this.host.emitSessionReviewResolution(sessionId, resolved);
      return resolved;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.host.emitError(sessionId, message);
      throw error;
    } finally {
      processLease.release();
      sessionLease.release();
    }
  }
}
