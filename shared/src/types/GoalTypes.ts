/** Durable, chat-independent goal and checklist contracts. */
export type GoalScope = 'workspace' | 'project' | 'session';
export type GoalStatus =
  'queued' | 'planning' | 'running' | 'paused' | 'blocked' | 'completed' | 'cancelled';
export type GoalItemStatus = 'pending' | 'running' | 'completed' | 'blocked' | 'skipped';
export type GoalEvidenceSource = 'producer' | 'verifier' | 'legacy';
export type GoalVerificationStatus =
  'submitted' | 'verified' | 'rejected' | 'unverified' | 'legacy-unverified';

export interface GoalEvidence {
  id: string;
  kind: 'check' | 'artifact' | 'note';
  value: string;
  /** Optional on disk only for goals created before producer/verifier evidence was split. */
  source?: GoalEvidenceSource;
  /** Optional on disk only for older goals; readers normalize it to legacy-unverified. */
  verificationStatus?: GoalVerificationStatus;
  /** Verifier records point to the exact producer submission they evaluated. */
  producerEvidenceId?: string;
  /** Execution identity attached to producer submissions after the evidence split. */
  producerModel?: string;
  producerProvider?: string;
  verifierModel?: string;
  verifierProvider?: string;
  verified: boolean;
  createdAt: number;
}
export interface GoalChecklistItem {
  id: string;
  title: string;
  status: GoalItemStatus;
  order: number;
  dependsOn: string[];
  evidence: GoalEvidence[];
  startedAt?: number;
  completedAt?: number;
}
export interface GoalActivity {
  id: string;
  type: string;
  message: string;
  createdAt: number;
  sessionId?: string;
}
export interface GoalExecutionConfig {
  sessionId: string;
  provider: string;
  model: string;
  /** Durable epoch for retry/blocker accounting; regenerated on each human start/resume. */
  attemptId?: string;
  attemptStartedAt?: number;
  reasoningLevel?: string;
  instructions?: string;
}
export interface Goal {
  id: string;
  objective: string;
  scope: GoalScope;
  /** Immutable authenticated principal; absent only on historical records. */
  ownerUserId?: string;
  projectPath?: string;
  workspacePath?: string;
  sessionId?: string;
  priority: number;
  sortOrder: number;
  status: GoalStatus;
  checklist: GoalChecklistItem[];
  linkedSessionIds: string[];
  activity: GoalActivity[];
  blocker?: string;
  execution?: GoalExecutionConfig;
  activeDurationMs: number;
  activeStartedAt?: number;
  createdAt: number;
  updatedAt: number;
}

/** The execution boundary is recorded with each goal item, never inferred from prose. */
export interface GoalExecutionRecord {
  provider: string;
  mode: 'managed' | 'native-passthrough' | 'cloud';
  verification: 'eligible' | 'unverified';
  reason?: string;
}

export const goalProgress = (goal: Pick<Goal, 'checklist'>): number => {
  const total = goal.checklist.length;
  return total === 0
    ? 0
    : Math.round(
        (goal.checklist.filter((item) => item.status === 'completed').length / total) * 100,
      );
};
