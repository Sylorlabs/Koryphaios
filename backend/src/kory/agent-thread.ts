// Agent thread state — the durable record KoryManager keeps for every live or
// completed sub-agent (worker, critic, review specialist) in a session.
//
// The thread MAP is manager-owned per-session infrastructure; the type lives
// here so the manager and the CriticService lane can share one definition
// without a value-level import cycle.

import type {
  AgentFallbackStep,
  AgentIdentity,
  AgentStatus,
  ProviderName,
} from '@koryphaios/shared';

import type { StreamRequest } from '../providers';
import type { ToolContext } from '../tools';
import type { ToolContextMode } from '../tool-context-policy';
import type { ManagerRunHandle } from './services/ManagerRunLifecycle';
import type { InternalMessage } from './services/TurnRuntime.types';
import type { TurnUsageFold } from './services/turn-usage-fold';
import type { FallbackHopRecord } from './fallback-chain';
import type { SkillDeliveryEvidence } from './skill-assignment';

export interface AgentThreadEntry {
  id: string;
  role: 'manager' | 'user' | 'assistant';
  content: string;
  createdAt: number;
}

/** Steering row ids for host continuations are `hoststeer_<sessionId>_<batchId>`. */
export function hostSteerBatchId(sessionId: string, rowId: string): string | undefined {
  const prefix = `hoststeer_${sessionId}_`;
  return rowId.startsWith(prefix) ? rowId.slice(prefix.length) : undefined;
}

export interface AgentThreadState {
  sessionId: string;
  identity: AgentIdentity;
  kind: 'worker' | 'critic';
  /** A malformed-only response gets one model-side correction in this run. */
  toolRepairAttempted?: boolean;
  /** Hops this thread made during the current run (fallback chain). */
  fallbackHops?: FallbackHopRecord[];
  status: AgentStatus;
  providerName: ProviderName;
  modelId: string;
  systemPrompt: string;
  promptManifestHash: string;
  taskContractHash: string;
  skillDelivery?: SkillDeliveryEvidence;
  promptCache: StreamRequest['promptCache'];
  cacheLaneKind?: StreamRequest['cacheLaneKind'];
  toolRole: 'worker' | 'critic';
  reasoningLevel?: string;
  /** Options bound to one admitted direct follow-up, never a sibling worker. */
  /** Account snapshot for the current provider, including tool continuations. */
  runAccountId?: string;
  followup?: import('./services/AgentThreadService').AgentSendOptions;
  /** Ordered models for the next turn, used only after provider/rate failure. */
  fallbacks: AgentFallbackStep[];
  maxTurns: number;
  maxTokens: number;
  messages: InternalMessage[];
  threadEntries: AgentThreadEntry[];
  ctx: ToolContext;
  abort?: AbortController;
  busy: boolean;
  /** Exact owner task for a post-run follow-up. It remains set until the
   * provider/tool stack has acknowledged cancellation and released SessionRun. */
  activeRun?: Promise<void>;
  updatedAt: number;
  /** Review specialists report to this Critic; the parent adjudicates their
   *  evidence, avoiding recursive Critic-of-Critic spawning. */
  reviewParentId?: string;
  ownerRunHandle?: ManagerRunHandle;
  /** One visible worker turn, including its tool loop. Distinct from the parent manager. */
  steeringRunId?: string;
  /** `manage_context` state for this thread alone. A Worker or Critic must never
   *  change what the Manager (or a sibling agent) sees, so its per-tool
   *  overrides, summaries and hidden ids live on the thread instead of in
   *  SessionRuntime. */
  toolContextOverrides?: Map<string, ToolContextMode>;
  toolSummaries?: Map<
    string,
    { summary: string; toolName: string; ts: number; source: 'agent' | 'model' }
  >;
  toolHidden?: Set<string>;
  /** Per-turn usage fold (latest per-request snapshot wins; cumulative receipts
   * are estimates that never replace a measured request). Reset at the start
   * of each runAgentThread call so one fold covers one worker/critic turn. */
  usageFold?: TurnUsageFold;
}
