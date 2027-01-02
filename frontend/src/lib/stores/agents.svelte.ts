// Agent Store — handles agent state, identity, and per-agent thread feeds
// Split from the monolithic websocket.svelte.ts for better separation of concerns

import type {
  AgentIdentity,
  AgentStatus,
  StreamUsagePayload,
  ContextBreakdown,
  SessionRunTerminalPhase,
  AgentSteeringCommand,
} from '@koryphaios/shared';
import type { FeedEntry } from '$lib/types';
import { sessionStore } from './sessions.svelte';
import { apiUrl } from '$lib/utils/api-url';
import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import { feedStore, getGroupedEntries } from './feed.svelte';
import { runStateStore } from './run-state.svelte';
import { deviceRouting, mapDeviceSessionIds } from './device-routing.svelte';
import { TERMINAL_AGENT_STATUSES } from './run-state-core';
import { onSessionRemoved, onSessionsRemoved } from './session-removal';
import {
  forgetPersistedManagerContext,
  readPersistedManagerContext,
  writePersistedManagerContext,
} from '$lib/utils/context-carry';
import { boundOpaqueCumulativeOccupancy, carryContextEstimate } from '@koryphaios/shared';
import { insertByChronology } from '$lib/utils/feed-timeline';

// ─── Agent State ────────────────────────────────────────────────────────────

export interface AgentState {
  identity: AgentIdentity;
  reasoningLevel?: string;
  status: AgentStatus;
  statusDetail?: string;
  content: string;
  thinking: string;
  toolCalls: Array<{ name: string; status: string }>;
  task: string;
  tokensUsed: number;
  contextMax: number;
  contextKnown: boolean;
  hasUsageData: boolean;
  /** True when tokensUsed is approximate (provider-flagged cumulative total
   *  or clamped to the window). Display clamps to contextMax regardless. */
  usageEstimated: boolean;
  /** Estimated prompt composition from the backend (context-usage bar segments). */
  contextBreakdown?: ContextBreakdown;
  /** Provider-reported cached input already included in tokensUsed. */
  cachedInputTokens?: number;
  /** Provider-reported prompt-cache writes for the latest live turn. */
  cacheWriteInputTokens?: number;
  /** Latest live turn cost estimate from backend pricing. */
  estimatedCostUsd?: number;
  /** Latest live turn savings estimate from prompt caching. */
  cacheSavingsUsd?: number;
  sessionId: string;
  /** Hidden from the Activity rail, but retained so its thread can be reopened
   * from the manager timeline after the user closes the card. */
  closed?: boolean;
  /** When the agent was spawned (event timestamp). Display only: the rail and
   *  the lineage view use it for elapsed/duration labels. */
  startedAt?: number;
  /** Server/event time of the newest status transition the client applied. */
  updatedAt?: number;
  /** When the agent last reached a terminal status. Cleared if it resumes. */
  endedAt?: number;
  /** Agent that spawned this one, when the spawn event names it (or a Critic
   *  review specialist, whose parent is the running Critic). Display only. */
  parentAgentId?: string;
  /** Why a terminal agent ended, when it was the user rather than the agent:
   *  a cancelled worker reports `done`, and the UI must not call that a
   *  success. */
  stopReason?: 'cancelled';
}

// ─── Reactive State ──────────────────────────────────────────────────────────

const MANAGER_ID = 'kory-manager';

/** Every agent record is keyed by the chat it belongs to. The same agentId in two
 *  chats is two records; the manager is no exception. */
export function agentKey(sessionId: string, agentId: string): string {
  return `${sessionId}::${agentId}`;
}

function createManagerRecord(sessionId: string): AgentState {
  return reactiveAgent({
    identity: {
      id: MANAGER_ID,
      name: 'Kory',
      role: 'manager',
      model: 'Unknown',
      provider: 'google',
      domain: 'general',
      glowColor: 'rgba(255,215,0,0.6)',
    },
    status: 'idle',
    content: '',
    thinking: '',
    toolCalls: [],
    task: 'Orchestrating...',
    tokensUsed: 0,
    contextMax: 0,
    contextKnown: false,
    hasUsageData: false,
    usageEstimated: false,
    sessionId,
  });
}

let agents = $state<Map<string, AgentState>>(new Map());

/**
 * Wrap an AgentState so it is a reactive proxy.
 *
 * A `$state` Map does not deep-proxy the plain objects stored in it, so
 * `agent.status = 'done'` was invisible to every reader: the components that
 * render a card (WorkerCard, AgentThreadFeed) are handed the object through a
 * keyed `#each`, and Svelte treats an unchanged object reference as an unchanged
 * prop, so no $derived depending on `agent.status` re-evaluated. A finished
 * worker kept its spinner and its "Stop and close" label indefinitely.
 *
 * Proxying at construction keeps the existing in-place mutation style working
 * instead of forcing every status writer to copy the record.
 */
function reactiveAgent(state: AgentState): AgentState {
  // `$state` is only legal as a declaration initializer, so it cannot be written
  // as `return $state(state)`.
  const proxied = $state(state);
  return proxied;
}
let agentThreadFeeds = $state<Map<string, FeedEntry[]>>(new Map());
interface SteeringSnapshot {
  commands: AgentSteeringCommand[];
  paused: boolean;
  revision?: number;
  activeRunId?: string;
}

const EMPTY_STEERING_SNAPSHOT: SteeringSnapshot = { commands: [], paused: false };
let agentSteeringQueues = $state<Map<string, SteeringSnapshot>>(new Map());
let agentThreadVersion = $state(0);
let agentThreadVersionTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleAgentThreadVersion(): void {
  if (agentThreadVersionTimer !== undefined) return;
  agentThreadVersionTimer = setTimeout(() => {
    agentThreadVersionTimer = undefined;
    agentThreadVersion++;
  }, 32);
}
type ManagerSelection = { sessionId: string; provider: string; model: string };
const managerContextSelections = new Map<string, ManagerSelection>();
// Monotonic counter bumped by every authoritative occupancy write (a real
// `stream.usage` report, a durable seed, or a selection change). A model
// preview captures the value in effect when its request was issued; applying
// the response after the counter moved means a newer measurement already
// landed, so the snapshot is stale and must not overwrite it.
let managerOccupancyRevision = 0;
const managerSessionRevisions = new Map<string, number>();
const managerPreviewRevisions = new Map<string, number>();
function sessionUsageRevision(id: string) {
  return managerSessionRevisions.get(id) ?? 0;
}
function bumpManagerUsage(id: string) {
  managerOccupancyRevision++;
  managerSessionRevisions.set(id, sessionUsageRevision(id) + 1);
}
let sessionRemovalGeneration = 0;

type ManagerContextState = Pick<
  AgentState,
  | 'tokensUsed'
  | 'contextMax'
  | 'contextKnown'
  | 'hasUsageData'
  | 'usageEstimated'
  | 'contextBreakdown'
  | 'cachedInputTokens'
  | 'cacheWriteInputTokens'
  | 'estimatedCostUsd'
  | 'cacheSavingsUsd'
> & { provider: string; model: string; carried?: boolean };
// Like the feed cache, context belongs to the chat, not to the currently
// visible manager object. Switching away must not erase a known reading.
const sessionManagerContext = new Map<string, ManagerContextState>();
type ManagerUsageSnapshot = {
  used: number;
  max: number;
  contextKnown: boolean;
  provider?: string;
  model?: string;
  estimated?: boolean;
  cachedInputTokens?: number;
  breakdown?: ContextBreakdown;
};
// History can beat the composer's selection during startup. Retain that
// snapshot until it can be checked against the exact selected route.
const pendingManagerUsage = new Map<string, ManagerUsageSnapshot>();
// Replay can beat both the composer's selection and the final archive write.
// Retain the latest receipt without displaying it until its exact route is pinned.
const pendingManagerLiveUsage = new Map<string, StreamUsagePayload>();
// Managers, keyed agentKey(sessionId, MANAGER_ID), whose occupancy is a local
// estimate: carried across a model switch, restored from this device's last
// reading, or a backend character estimate. Any provider report or exact saved
// snapshot replaces it; a weaker estimate never does.
const carriedManagerEstimates = new Set<string>();
function isCarriedEstimate(agent: AgentState): boolean {
  return carriedManagerEstimates.has(agentKey(agent.sessionId, MANAGER_ID));
}
function setCarriedEstimate(agent: AgentState, carried: boolean): void {
  const key = agentKey(agent.sessionId, MANAGER_ID);
  if (carried) carriedManagerEstimates.add(key);
  else carriedManagerEstimates.delete(key);
}
/** Show the prior route's context against the newly selected route at once,
 *  as an estimate, instead of an empty bar until the provider reports. */
function carryManagerUsage(
  agent: AgentState,
  previous: { used: number; breakdown?: ContextBreakdown; provider?: string },
  nextProvider: string,
): boolean {
  const carried = carryContextEstimate(previous, nextProvider);
  if (!carried) return false;
  agent.tokensUsed = carried.used;
  agent.hasUsageData = true;
  agent.usageEstimated = true;
  agent.contextBreakdown = carried.breakdown;
  // A different model is a different prompt-cache identity.
  agent.cachedInputTokens = undefined;
  agent.cacheWriteInputTokens = undefined;
  agent.estimatedCostUsd = undefined;
  agent.cacheSavingsUsd = undefined;
  setCarriedEstimate(agent, true);
  return true;
}
function rememberManagerContext(agent: AgentState): void {
  const selection = agent.sessionId ? managerContextSelections.get(agent.sessionId) : undefined;
  if (
    !agent.sessionId ||
    !selection ||
    selection.provider !== agent.identity.provider ||
    selection.model !== agent.identity.model
  ) {
    return;
  }
  sessionManagerContext.delete(agent.sessionId);
  sessionManagerContext.set(agent.sessionId, {
    provider: agent.identity.provider,
    model: agent.identity.model,
    tokensUsed: agent.tokensUsed,
    contextMax: agent.contextMax,
    contextKnown: agent.contextKnown,
    hasUsageData: agent.hasUsageData,
    usageEstimated: agent.usageEstimated,
    contextBreakdown: agent.contextBreakdown ? { ...agent.contextBreakdown } : undefined,
    cachedInputTokens: agent.cachedInputTokens,
    cacheWriteInputTokens: agent.cacheWriteInputTokens,
    estimatedCostUsd: agent.estimatedCostUsd,
    cacheSavingsUsd: agent.cacheSavingsUsd,
    carried: isCarriedEstimate(agent),
  });
  if (sessionManagerContext.size > 100) {
    sessionManagerContext.delete(sessionManagerContext.keys().next().value!);
  }
  if (agent.hasUsageData && agent.tokensUsed > 0) {
    writePersistedManagerContext(agent.sessionId, {
      provider: agent.identity.provider,
      model: agent.identity.model,
      tokensUsed: agent.tokensUsed,
      contextMax: agent.contextMax,
      contextKnown: agent.contextKnown,
      contextBreakdown: agent.contextBreakdown ? { ...agent.contextBreakdown } : undefined,
    });
  }
}

function restoreManagerContext(agent: AgentState, sessionId: string): void {
  const saved = sessionManagerContext.get(sessionId);
  if (!saved) {
    restorePersistedManagerContext(agent, sessionId);
    return;
  }
  const { provider, model, carried, ...telemetry } = saved;
  Object.assign(agent, telemetry);
  agent.identity.provider = provider as AgentIdentity['provider'];
  agent.identity.model = model;
  setCarriedEstimate(agent, carried === true);
  managerContextSelections.set(sessionId, { sessionId, provider, model });
}

/** A chat opened for the first time in this page paints this device's last
 *  reading for it immediately, labelled as an estimate. No network involved. */
function restorePersistedManagerContext(agent: AgentState, sessionId: string): void {
  const saved = readPersistedManagerContext(sessionId);
  if (!saved) return;
  agent.identity.provider = saved.provider as AgentIdentity['provider'];
  agent.identity.model = saved.model;
  agent.tokensUsed = saved.tokensUsed;
  agent.contextMax = saved.contextMax > 0 ? saved.contextMax : 0;
  agent.contextKnown = saved.contextKnown === true && agent.contextMax > 0;
  agent.hasUsageData = true;
  agent.usageEstimated = true;
  agent.contextBreakdown = saved.contextBreakdown ? { ...saved.contextBreakdown } : undefined;
  agent.cachedInputTokens = undefined;
  agent.cacheWriteInputTokens = undefined;
  agent.estimatedCostUsd = undefined;
  agent.cacheSavingsUsd = undefined;
  setCarriedEstimate(agent, true);
  managerContextSelections.set(sessionId, {
    sessionId,
    provider: saved.provider,
    model: saved.model,
  });
}

// Svelte 5's $state does not proxy Map contents or the plain objects
// stored in them — mutating an AgentState in place is invisible to the
// UI. Every mutation must go through commitAgents() to publish a new
// Map reference.
function commitAgents() {
  agents = new Map(agents);
}

/** Write a status and keep the display-only timing in step with it: a
 *  terminal status stamps `endedAt` once, anything else clears it (the agent
 *  resumed) along with a stale cancellation reason. */
function applyStatus(
  agent: AgentState,
  status: AgentStatus,
  at: number = Date.now(),
  detail?: string,
): void {
  agent.status = status;
  agent.statusDetail =
    status === 'waiting' && typeof detail === 'string' ? detail.trim() || undefined : undefined;
  agent.updatedAt = at;
  if (TERMINAL_AGENT_STATUSES.has(status)) {
    clearAgentToolCalls(agent.sessionId, agent.identity.id);
    if (agent.endedAt === undefined) agent.endedAt = at;
  } else {
    if (agent.endedAt !== undefined) agent.endedAt = undefined;
    if (agent.stopReason !== undefined) agent.stopReason = undefined;
  }
}

/** The record for one chat's agent. Never falls back to another chat. */
export function getAgent(sessionId: string, agentId: string): AgentState | undefined {
  if (!sessionId || !agentId) return undefined;
  return agents.get(agentKey(sessionId, agentId));
}

/** Every agent record belonging to one chat. */
export function getSessionAgents(sessionId: string): AgentState[] {
  if (!sessionId) return [];
  return [...agents.values()].filter((a) => a.sessionId === sessionId);
}

/** In-flight tool calls keyed (sessionId, agentId) → callId → call. The agent
 *  rail reads the latest entry to render what the agent is doing right now. */
let agentCurrentTools = $state(
  new Map<
    string,
    Map<
      string,
      {
        name: string;
        input?: Record<string, unknown>;
        runId?: string;
        startedAt?: number;
        lastAt?: number;
      }
    >
  >(),
);

export function noteAgentToolCall(
  sessionId: string | undefined,
  agentId: string,
  call: { id?: string; name: string; input?: Record<string, unknown> },
  live?: { runId: string; observedAt: number },
): void {
  if (!sessionId || !agentId) return;
  const key = agentKey(sessionId, agentId);
  const calls = agentCurrentTools.get(key) ?? new Map();
  const id = call.id ?? `call-${calls.size}`;
  const prior = calls.get(id);
  calls.set(id, {
    name: call.name,
    input: call.input,
    ...(live
      ? {
          runId: live.runId,
          startedAt:
            prior?.runId === live.runId ? (prior.startedAt ?? live.observedAt) : live.observedAt,
          lastAt: live.observedAt,
        }
      : {}),
  });
  agentCurrentTools = new Map(agentCurrentTools).set(key, calls);
}

export function noteAgentToolResult(
  sessionId: string | undefined,
  agentId: string,
  callId: string,
): void {
  if (!sessionId || !agentId) return;
  const key = agentKey(sessionId, agentId);
  const calls = agentCurrentTools.get(key);
  if (!calls?.size) return;
  calls.delete(callId);
  // A result we never saw the call for still ends whatever the agent showed.
  if (!calls.size) calls.clear();
  const next = new Map(agentCurrentTools);
  if (calls.size) next.set(key, calls);
  else next.delete(key);
  agentCurrentTools = next;
}

/** The most recently started tool call that has no result yet. */
export function getAgentCurrentTool(
  sessionId: string | undefined,
  agentId: string,
): { name: string; input?: Record<string, unknown> } | undefined {
  if (!sessionId || !agentId) return undefined;
  const calls = agentCurrentTools.get(agentKey(sessionId, agentId));
  if (!calls?.size) return undefined;
  const current = [...calls.values()][calls.size - 1];
  return current ? { name: current.name, input: current.input } : undefined;
}

/** A historical tool_call row is not evidence that work is still running.
 * Match the exact live invocation, owner, observed run and row time. */
export function isAgentToolInvocationLive(
  sessionId: string | undefined,
  agentId: string,
  callId: string,
  runId: string | null,
  entryTimestamp: number,
): boolean {
  if (!sessionId || !callId || !agentId || !runId) return false;
  const call = agentCurrentTools.get(agentKey(sessionId, agentId))?.get(callId);
  return (
    !!call &&
    call.runId === runId &&
    (call.startedAt === entryTimestamp || call.lastAt === entryTimestamp)
  );
}

export function clearAgentToolCalls(sessionId?: string, agentId?: string): void {
  const next = new Map(agentCurrentTools);
  if (!sessionId) next.clear();
  else if (agentId) next.delete(agentKey(sessionId, agentId));
  else for (const key of next.keys()) if (key.startsWith(sessionId + '::')) next.delete(key);
  if (next.size !== agentCurrentTools.size) agentCurrentTools = next;
}

/** The record to write to. The manager is created on first use for a chat;
 *  workers are only ever created by spawnAgent. */
function ensureAgent(sessionId: string, agentId: string): AgentState | undefined {
  if (!sessionId || !agentId) return undefined;
  const key = agentKey(sessionId, agentId);
  const existing = agents.get(key);
  if (existing) return existing;
  if (agentId !== MANAGER_ID) return undefined;
  const created = createManagerRecord(sessionId);
  agents.set(key, created);
  agents = new Map(agents);
  return created;
}

import {
  continuationTargetKey,
  findContinuationRow,
  frozenThinkingDuration,
  applyReasoningStopEvidence,
  applyReasoningUsageToRows,
  isLiveThreadDraft,
  isTranscriptContinuation,
  resumeThinkingTiming,
} from './transcript-continuation';

const MAX_THREAD_ENTRIES = 2000;
// Answer text can continue across tool rows, but reasoning after a tool must
// start a fresh row so the drill-down transcript preserves event order. Track
// the row each thread's current turn is still filling for text continuation.
const threadStreamTargets = new Map<
  string,
  { sessionId: string; agentId: string; entryId: string }
>();
// Threads whose turn has ended: a later delta opens a new row instead of
// continuing the finished answer.
const closedThreadTurns = new Set<string>();

// ─── Agent Thread Helpers ───────────────────────────────────────────────────

function getAgentThreadKey(sessionId: string, agentId: string): string {
  return `${sessionId}:${agentId}`;
}

function setAgentThreadFeed(sessionId: string, agentId: string, entries: FeedEntry[]) {
  agentThreadFeeds.set(getAgentThreadKey(sessionId, agentId), entries);
  scheduleAgentThreadVersion();
}

/** A provider retried one streamed thread entry before it was persisted. */
function discardThreadDraft(sessionId: string, agentId: string, threadEntryId: string) {
  const key = getAgentThreadKey(sessionId, agentId);
  const current = agentThreadFeeds.get(key) ?? [];
  const removed = new Set(
    current.filter((row) => isLiveThreadDraft(row, agentId, threadEntryId)).map(({ id }) => id),
  );
  if (removed.size === 0) return;

  for (const [targetKey, target] of threadStreamTargets) {
    if (
      target.sessionId === sessionId &&
      target.agentId === agentId &&
      removed.has(target.entryId)
    ) {
      threadStreamTargets.delete(targetKey);
    }
  }
  setAgentThreadFeed(
    sessionId,
    agentId,
    current.filter((row) => !removed.has(row.id)),
  );
  const lastAnswer = current.findLast((row) => row.type === 'content' && row.agentId === agentId);
  const agent = getAgent(sessionId, agentId);
  if (agent && lastAnswer && removed.has(lastAnswer.id)) {
    agent.content = '';
    commitAgents();
  }
}

/** Map values are not deep Svelte proxies. Publish a replacement row with the
 * same ID so a keyed, open drilldown updates without remounting its details. */
function patchAgentThreadEntry(
  sessionId: string,
  agentId: string,
  current: FeedEntry[],
  target: FeedEntry,
  patch: Partial<FeedEntry>,
): FeedEntry {
  const updated = { ...target, ...patch };
  setAgentThreadFeed(
    sessionId,
    agentId,
    current.map((row) => (row.id === target.id ? updated : row)),
  );
  return updated;
}

function upsertAgentThreadEntry(
  sessionId: string,
  agentId: string,
  entry: Omit<FeedEntry, 'id'>,
): FeedEntry | undefined {
  const key = getAgentThreadKey(sessionId, agentId);
  const current = agentThreadFeeds.get(key) ?? [];
  const candidate: FeedEntry = { ...entry, id: feedStore.nextFeedId('aft') };
  const nextEntry = feedStore.visibleEntriesForSession(sessionId, [candidate])[0];
  if (!nextEntry) return undefined;
  const callId = (entry.metadata?.toolCall as { id?: string } | undefined)?.id;
  const existingCall =
    entry.type === 'tool_call' && callId
      ? current.findLast(
          (row) =>
            (row.type === 'tool_call' || row.type === 'tool_result') &&
            ((row.metadata?.toolCall as { id?: string } | undefined)?.id ??
              (row.metadata?.toolResult as { callId?: string } | undefined)?.callId) === callId,
        )
      : undefined;
  if (existingCall) {
    if (existingCall.type === 'tool_result') {
      const toolCall = nextEntry.metadata?.toolCall as { input?: Record<string, unknown> };
      if (Object.keys(toolCall?.input ?? {}).length) {
        return patchAgentThreadEntry(sessionId, agentId, current, existingCall, {
          metadata: { ...existingCall.metadata, toolCall },
        });
      }
      return existingCall;
    }
    return patchAgentThreadEntry(sessionId, agentId, current, existingCall, {
      timestamp: nextEntry.timestamp,
      text: nextEntry.text,
      metadata: {
        ...existingCall.metadata,
        ...nextEntry.metadata,
        ...(Number.isSafeInteger(existingCall.metadata?.sequenceStart) && {
          sequenceStart: existingCall.metadata?.sequenceStart,
        }),
      },
    });
  }
  const next = [...current, nextEntry];
  if (next.length > MAX_THREAD_ENTRIES) {
    next.splice(0, next.length - MAX_THREAD_ENTRIES);
  }
  setAgentThreadFeed(sessionId, agentId, next);
  return nextEntry;
}

function accumulateAgentThreadEntry(
  sessionId: string,
  agentId: string,
  entry: Omit<FeedEntry, 'id'>,
) {
  const key = getAgentThreadKey(sessionId, agentId);
  const current = agentThreadFeeds.get(key) ?? [];
  const candidate: FeedEntry = { ...entry, id: 'pending-agent-thread-entry' };
  const visible = feedStore.visibleEntriesForSession(sessionId, [candidate])[0];
  if (!visible) return;
  entry = visible;
  if (entry.type !== 'thinking') {
    threadStreamTargets.delete(`${key}::thinking::visible`);
    threadStreamTargets.delete(`${key}::thinking::hidden`);
  }
  const incomingThreadEntryId = entry.metadata?.threadEntryId;
  if (
    incomingThreadEntryId &&
    current.some(
      (row) =>
        row.metadata?.threadEntryId === incomingThreadEntryId &&
        row.metadata?.threadEntryDurable === true,
    )
  ) {
    return;
  }
  const lastIdx = current.length - 1;
  const last = lastIdx >= 0 ? current[lastIdx] : null;
  const targetKey = continuationTargetKey(key, entry.type, entry.userHidden);
  const continuesTurn = isTranscriptContinuation(entry.type);
  const continuationTarget = continuesTurn
    ? openThreadStreamTarget(current, targetKey, key, entry as FeedEntry)
    : last &&
        last.type === entry.type &&
        last.agentId === entry.agentId &&
        Boolean(last.userHidden) === Boolean(entry.userHidden)
      ? last
      : null;
  const targetThreadEntryId = continuationTarget?.metadata?.threadEntryId;
  const target =
    continuationTarget && targetThreadEntryId === entry.metadata?.threadEntryId
      ? continuationTarget
      : null;

  if (target) {
    target.text += entry.text;
    target.timestamp = entry.timestamp;
    if (target.type === 'thinking') {
      Object.assign(target, resumeThinkingTiming(target, entry));
      const priorTokens =
        typeof target.metadata?.thinkingTokens === 'number' ? target.metadata.thinkingTokens : 0;
      const nextTokens =
        typeof entry.metadata?.thinkingTokens === 'number' ? entry.metadata.thinkingTokens : 0;
      target.metadata = { ...target.metadata, ...entry.metadata };
      if (priorTokens || nextTokens)
        target.metadata.thinkingTokens = Math.max(priorTokens, nextTokens);
    }
    scheduleAgentThreadVersion();
    if (continuesTurn) {
      threadStreamTargets.set(targetKey, { sessionId, agentId, entryId: target.id });
    }
    return;
  }

  const created = upsertAgentThreadEntry(sessionId, agentId, entry);
  if (created && continuesTurn) {
    closedThreadTurns.delete(key);
    threadStreamTargets.set(targetKey, { sessionId, agentId, entryId: created.id });
  }
}

/** The row this thread delta continues, or null when this turn has no open row. */
function openThreadStreamTarget(
  current: FeedEntry[],
  targetKey: string,
  threadKey: string,
  entry: FeedEntry,
): FeedEntry | null {
  if (closedThreadTurns.has(threadKey)) return null;
  const recorded = threadStreamTargets.get(targetKey);
  const target = findContinuationRow(current, entry, {
    recordedEntryId: recorded?.entryId,
  });
  if (!target && recorded) threadStreamTargets.delete(targetKey);
  return target;
}

/** Close the rows a thread's current turn may still append to so the next delta
 *  opens a new item. Called when an agent's turn ends. */
export function closeAgentThreadTurn(sessionId: string, agentId?: string) {
  if (!sessionId) return;
  const closedAgents = new Set<string>();
  for (const [key, target] of [...threadStreamTargets]) {
    if (target.sessionId !== sessionId) continue;
    if (agentId && target.agentId !== agentId) continue;
    threadStreamTargets.delete(key);
    closedAgents.add(target.agentId);
  }
  if (agentId) closedAgents.add(agentId);
  for (const closedAgent of closedAgents) {
    closedThreadTurns.add(getAgentThreadKey(sessionId, closedAgent));
  }
}

/** Agent-drilldown mirror of the feed's completion flip: turn the thread's
 *  live "running" card into its completed result card in place. Returns true
 *  when a live row was completed or was already complete, so the caller can
 *  skip appending a duplicate output row. */
function completeAgentThreadEntry(
  sessionId: string,
  agentId: string,
  callId: string,
  resultText: string,
  toolResult: Record<string, unknown>,
  timestamp: number,
  eventMetadata: Record<string, unknown> = {},
): boolean {
  const key = getAgentThreadKey(sessionId, agentId);
  const current = agentThreadFeeds.get(key) ?? [];
  const entry = current.findLast(
    (candidate) =>
      candidate.type === 'tool_call' &&
      (candidate.metadata as { toolCall?: { id?: string } } | undefined)?.toolCall?.id === callId,
  );
  if (entry) {
    patchAgentThreadEntry(sessionId, agentId, current, entry, {
      type: 'tool_result',
      text: resultText,
      timestamp,
      metadata: {
        ...entry.metadata,
        ...eventMetadata,
        ...(Number.isSafeInteger(entry.metadata?.sequenceStart) && {
          sequenceStart: entry.metadata?.sequenceStart,
        }),
        toolResult,
      },
    });
    return true;
  }
  return current.some(
    (candidate) =>
      candidate.type === 'tool_result' &&
      (candidate.metadata as { toolResult?: { callId?: string } } | undefined)?.toolResult
        ?.callId === callId,
  );
}

interface DurableAgentThreadEntry {
  id: string;
  role: 'manager' | 'user' | 'assistant';
  content: string;
  createdAt: number;
}

function durableThreadEntryRow(
  sessionId: string,
  agentId: string,
  entry: DurableAgentThreadEntry,
  eventMetadata: Record<string, unknown> = {},
): FeedEntry {
  const identity = getAgent(sessionId, agentId)?.identity;
  return {
    id: `ath-${entry.id}`,
    timestamp: entry.createdAt,
    type: entry.role === 'user' ? 'user_message' : 'content',
    agentId: entry.role === 'manager' ? 'kory-manager' : entry.role === 'user' ? 'user' : agentId,
    agentName:
      entry.role === 'manager'
        ? 'Manager'
        : entry.role === 'user'
          ? 'You'
          : (identity?.name ?? 'Agent'),
    glowClass:
      entry.role === 'assistant'
        ? feedStore.resolveGlowClass(identity)
        : entry.role === 'manager'
          ? 'glow-kory'
          : '',
    text: entry.content,
    metadata: {
      ...eventMetadata,
      sessionId,
      sourceAgentId: agentId,
      threadRole: entry.role,
      threadEntryId: entry.id,
      threadEntryDurable: true,
    },
  };
}

function mergeThreadEntryMetadata(
  existing: Record<string, unknown> | undefined,
  eventMetadata: Record<string, unknown>,
  durable: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...eventMetadata, ...existing, ...durable };
  const existingStart = Number(existing?.sequenceStart);
  const eventStart = Number(eventMetadata.sequenceStart);
  if (Number.isSafeInteger(existingStart)) {
    merged.sequenceStart = existingStart;
    if (existing?.eventEpoch !== undefined) merged.eventEpoch = existing.eventEpoch;
    if (Number.isSafeInteger(eventStart)) {
      merged.sequenceEnd = Math.max(Number(existing?.sequenceEnd ?? existingStart), eventStart);
    }
  }
  return merged;
}

function mergeDurableThreadEntryInto(
  entries: FeedEntry[],
  sessionId: string,
  agentId: string,
  entry: DurableAgentThreadEntry,
  eventMetadata: Record<string, unknown> = {},
): FeedEntry[] {
  const durableRow = durableThreadEntryRow(sessionId, agentId, entry, eventMetadata);
  const durableIndex = entries.findIndex(
    (row) => row.id === durableRow.id || row.metadata?.threadEntryId === entry.id,
  );
  const next = [...entries];

  if (durableIndex >= 0) {
    const existing = next[durableIndex];
    next[durableIndex] = {
      ...existing,
      timestamp: entry.createdAt,
      text: entry.content,
      agentName: durableRow.agentName,
      glowClass: durableRow.glowClass,
      metadata: mergeThreadEntryMetadata(existing.metadata, eventMetadata, {
        sessionId,
        sourceAgentId: agentId,
        threadRole: entry.role,
        threadEntryId: entry.id,
        threadEntryDurable: true,
      }),
    };
  } else {
    insertByChronology(next, durableRow);
  }

  if (next.length > MAX_THREAD_ENTRIES) next.splice(0, next.length - MAX_THREAD_ENTRIES);
  return next;
}

function mergeAgentThreadEntry(
  sessionId: string,
  agentId: string,
  entry: DurableAgentThreadEntry,
  eventMetadata: Record<string, unknown> = {},
): void {
  const key = getAgentThreadKey(sessionId, agentId);
  const merged = mergeDurableThreadEntryInto(
    agentThreadFeeds.get(key) ?? [],
    sessionId,
    agentId,
    entry,
    eventMetadata,
  );
  setAgentThreadFeed(sessionId, agentId, feedStore.visibleEntriesForSession(sessionId, merged));
}

function getAgentFeedLabel(sessionId: string, agentId: string, fallback = 'Agent'): string {
  return getAgent(sessionId, agentId)?.identity.name ?? fallback;
}

function getAgentThreadEntries(sessionId: string, agentId: string): FeedEntry[] {
  return agentThreadFeeds.get(getAgentThreadKey(sessionId, agentId)) ?? [];
}

function getAgentThreadFeed(sessionId: string, agentId: string): FeedEntry[] {
  return getGroupedEntries(getAgentThreadEntries(sessionId, agentId));
}

function ensureAgentThreadFeed(sessionId: string, agentId: string) {
  const key = getAgentThreadKey(sessionId, agentId);
  if (!agentThreadFeeds.has(key)) {
    setAgentThreadFeed(sessionId, agentId, []);
  }
}

// ─── Agent Actions ──────────────────────────────────────────────────────────

export function spawnAgent(
  sessionId: string,
  identity: AgentIdentity,
  task: string,
  options: { parentAgentId?: string; startedAt?: number } = {},
) {
  if (!sessionId) return;
  const parentAgentId = options.parentAgentId ?? inferParentAgentId(sessionId, identity);
  agents.set(
    agentKey(sessionId, identity.id),
    reactiveAgent({
      identity,
      status: 'thinking',
      content: '',
      thinking: '',
      toolCalls: [],
      task,
      tokensUsed: 0,
      contextMax: 0,
      contextKnown: false,
      hasUsageData: false,
      usageEstimated: false,
      sessionId,
      closed: false,
      startedAt: options.startedAt ?? Date.now(),
      updatedAt: options.startedAt ?? Date.now(),
      ...(parentAgentId && parentAgentId !== identity.id ? { parentAgentId } : {}),
    }),
  );
  agents = new Map(agents);
}

/** The backend's spawn event does not name a parent today. One parent is
 *  certain from the role alone: a review specialist reports to the Critic
 *  that is running in the same chat. Everything else is a child of the
 *  manager, which the lineage view draws as the root. */
function inferParentAgentId(sessionId: string, identity: AgentIdentity): string | undefined {
  if (identity.role !== 'reviewer') return undefined;
  let parent: AgentState | undefined;
  for (const candidate of agents.values()) {
    if (
      candidate.sessionId === sessionId &&
      candidate.identity.role === 'critic' &&
      !TERMINAL_AGENT_STATUSES.has(candidate.status)
    ) {
      if (!parent || (candidate.startedAt ?? 0) >= (parent.startedAt ?? 0)) parent = candidate;
    }
  }
  return parent?.identity.id;
}

/** The manager object is the visible chat's projection. Background manager
 * events still populate their session/thread lanes, but cannot take over this
 * object's ownership and make the foreground context meter disappear. */

export function updateAgentStatus(
  sessionId: string,
  agentId: string,
  status: AgentStatus,
  at?: number,
  detail?: string,
) {
  const agent = ensureAgent(sessionId, agentId);
  if (agent) {
    applyStatus(agent, status, at, agentId === MANAGER_ID ? undefined : detail);
    commitAgents();
  }
}

export function updateAgentControls(
  sessionId: string,
  agentId: string,
  patch: { model?: string; provider?: string; reasoningLevel?: string },
) {
  const agent = ensureAgent(sessionId, agentId);
  if (!agent) return;
  if (patch.model) agent.identity.model = patch.model;
  if (patch.provider) agent.identity.provider = patch.provider as AgentIdentity['provider'];
  if (patch.reasoningLevel !== undefined) agent.reasoningLevel = patch.reasoningLevel;
  commitAgents();
}

export function appendAgentContent(sessionId: string, agentId: string, content: string) {
  const agent = ensureAgent(sessionId, agentId);
  if (agent) {
    agent.content += content;
    // Terminal statuses are sticky: a late delta must not flip a finished card
    // back to streaming. Explicit re-activation goes through updateAgentStatus.
    if (!TERMINAL_AGENT_STATUSES.has(agent.status)) {
      agent.status = 'streaming';
      agent.statusDetail = undefined;
    }
    commitAgents();
  }
}

export function appendAgentThinking(sessionId: string, agentId: string, thinking: string) {
  const agent = ensureAgent(sessionId, agentId);
  if (agent) {
    agent.thinking += thinking;
    if (thinking && agentId !== MANAGER_ID && agent.status === 'waiting') {
      agent.status = 'thinking';
      agent.statusDetail = undefined;
    }
    commitAgents();
  }
}

export function addToolCall(sessionId: string, agentId: string, name: string) {
  const agent = ensureAgent(sessionId, agentId);
  if (agent) {
    agent.toolCalls.push({ name, status: 'running' });
    // Same stickiness guard as appendAgentContent.
    if (!TERMINAL_AGENT_STATUSES.has(agent.status)) {
      agent.status = 'tool_calling';
      agent.statusDetail = undefined;
    }
    commitAgents();
  }
}

export function updateUsage(sessionId: string, agentId: string, payload: StreamUsagePayload) {
  const agent = ensureAgent(sessionId, agentId);
  if (!agent) return;

  if (agentId === MANAGER_ID) {
    const selection = managerContextSelections.get(sessionId);
    if (!selection && payload.usageKnown === true && payload.provider && payload.model) {
      pendingManagerLiveUsage.set(sessionId, {
        ...payload,
        breakdown: payload.breakdown ? { ...payload.breakdown } : undefined,
      });
      if (pendingManagerLiveUsage.size > 100) {
        pendingManagerLiveUsage.delete(pendingManagerLiveUsage.keys().next().value!);
      }
      bumpManagerUsage(sessionId);
      return;
    }
    if (
      !selection ||
      payload.provider !== selection.provider ||
      payload.model !== selection.model
    ) {
      // Late events from the prior provider/model cannot take ownership.
      return;
    }
  }

  // A usage receipt can arrive without model catalog metadata. Only a
  // verified window can replace the existing one for this route.
  const authoritative = payload.usageKnown === true;
  if (payload.contextKnown === true && payload.contextWindow && payload.contextWindow > 0) {
    agent.contextMax = payload.contextWindow;
    agent.contextKnown = true;
  }
  agent.identity.provider = payload.provider;
  agent.identity.model = payload.model;

  // A non-authoritative event carries no provider telemetry and must not move
  // occupancy. Only a genuine provider report does.
  if (!authoritative) {
    if (agentId === MANAGER_ID) rememberManagerContext(agent);
    commitAgents();
    return;
  }

  // Clamp to the window: cumulative harness totals must never render an impossible ratio.
  const rawUsed = Math.max(0, payload.tokensUsed || 0);
  const windowSize = agent.contextKnown ? agent.contextMax : 0;
  agent.tokensUsed = windowSize > 0 ? Math.min(rawUsed, windowSize) : rawUsed;
  agent.usageEstimated = payload.estimated === true || (windowSize > 0 && rawUsed > windowSize);
  agent.hasUsageData = true;
  agent.contextBreakdown = payload.breakdown;
  agent.cachedInputTokens = Math.max(0, payload.cachedInputTokens ?? 0);
  agent.cacheWriteInputTokens = Math.max(0, payload.cacheWriteInputTokens ?? 0);
  agent.estimatedCostUsd = payload.estimatedCostUsd;
  agent.cacheSavingsUsd = payload.cacheSavingsUsd;
  // A real provider report supersedes any model preview still in flight.
  if (agentId === MANAGER_ID) {
    setCarriedEstimate(agent, false);
    bumpManagerUsage(sessionId);
    rememberManagerContext(agent);
  }
  commitAgents();
}

/** Seed the manager's usage from a persisted snapshot (session reload) so the
 *  context bar shows real data before any new turn runs. */
export function seedManagerUsage(sessionId: string, usage: ManagerUsageSnapshot): boolean {
  const agent = ensureAgent(sessionId, MANAGER_ID);
  if (!agent) return false;
  // Legacy snapshots have no provider/model provenance: fail closed.
  if (!usage.provider || !usage.model) return false;
  const selection = managerContextSelections.get(sessionId);
  if (!selection) {
    pendingManagerUsage.set(sessionId, {
      ...usage,
      breakdown: usage.breakdown ? { ...usage.breakdown } : undefined,
    });
    if (pendingManagerUsage.size > 100) {
      pendingManagerUsage.delete(pendingManagerUsage.keys().next().value!);
    }
    return false;
  }
  if (selection.provider !== usage.provider || selection.model !== usage.model) {
    // Measured on another route: not exact for the selected one, but the same
    // conversation. Show it as an estimate rather than an empty bar, unless the
    // selected route already has a better reading.
    if (
      (!agent.hasUsageData || isCarriedEstimate(agent)) &&
      agent.identity.provider === selection.provider &&
      agent.identity.model === selection.model &&
      carryManagerUsage(agent, usage, selection.provider)
    ) {
      rememberManagerContext(agent);
      commitAgents();
    }
    return false;
  }
  const rawUsed = Math.max(0, usage.used);
  if (usage.contextKnown && usage.max > 0) {
    agent.contextMax = usage.max;
    agent.contextKnown = true;
  }
  const windowSize = agent.contextKnown ? agent.contextMax : 0;
  agent.tokensUsed = windowSize > 0 ? Math.min(rawUsed, windowSize) : rawUsed;
  agent.hasUsageData = true;
  agent.usageEstimated = usage.estimated === true || (windowSize > 0 && rawUsed > windowSize);
  agent.identity.provider = usage.provider;
  agent.identity.model = usage.model;
  agent.contextBreakdown = usage.breakdown;
  agent.cachedInputTokens = Math.max(0, usage.cachedInputTokens ?? 0);
  agent.cacheWriteInputTokens = undefined;
  agent.estimatedCostUsd = undefined;
  agent.cacheSavingsUsd = undefined;
  setCarriedEstimate(agent, false);
  bumpManagerUsage(sessionId);
  rememberManagerContext(agent);
  commitAgents();
  return true;
}

export interface ManagerContextPreview {
  provider?: string;
  model?: string;
  used?: number;
  contextWindow?: number;
  contextKnown?: boolean;
  usageKnown?: boolean;
  estimated?: boolean;
  carried?: boolean;
  cachedInputTokens?: number;
  breakdown?: ContextBreakdown;
}

function clearManagerUsage(agent: AgentState) {
  agent.tokensUsed = 0;
  agent.hasUsageData = false;
  agent.usageEstimated = false;
  agent.contextBreakdown = undefined;
  agent.cachedInputTokens = undefined;
  agent.cacheWriteInputTokens = undefined;
  agent.estimatedCostUsd = undefined;
  agent.cacheSavingsUsd = undefined;
  setCarriedEstimate(agent, false);
}

/** Start a backend-owned context preview for an exact provider/model pair.
 *  A changed selection immediately re-renders the old pair's composition
 *  against the new window as an estimate (minus the old CLI's own overhead and
 *  cache figures); a matching backend preview, saved snapshot or stream usage
 *  event replaces it. */
export function beginManagerContextPreview(
  sessionId: string,
  provider: string,
  model: string,
  contextWindow?: number,
) {
  const isNew = !agents.has(agentKey(sessionId, MANAGER_ID));
  const agent = ensureAgent(sessionId, MANAGER_ID);
  if (!agent) return;
  if (isNew || (!agent.hasUsageData && !managerContextSelections.has(sessionId))) {
    // Replay or thread restoration can create the manager before the composer.
    restoreManagerContext(agent, sessionId);
    bumpManagerUsage(sessionId);
  }
  const selectionChanged = agent.identity.provider !== provider || agent.identity.model !== model;
  if (selectionChanged) {
    const previous =
      agent.hasUsageData && agent.tokensUsed > 0
        ? {
            used: agent.tokensUsed,
            breakdown: agent.contextBreakdown,
            provider: agent.identity.provider,
          }
        : null;
    clearManagerUsage(agent);
    if (previous) carryManagerUsage(agent, previous, provider);
    bumpManagerUsage(sessionId);
  }
  managerContextSelections.set(sessionId, { sessionId, provider, model });
  // Responses to the request this call is about to issue are only allowed to
  // write occupancy while nothing newer has landed since.
  managerPreviewRevisions.set(sessionId, sessionUsageRevision(sessionId));
  agent.identity.provider = provider;
  agent.identity.model = model;
  if (contextWindow && contextWindow > 0) {
    agent.contextMax = contextWindow;
    agent.contextKnown = true;
  } else if (selectionChanged) {
    agent.contextMax = 0;
    agent.contextKnown = false;
  }
  const pending = pendingManagerUsage.get(sessionId);
  pendingManagerUsage.delete(sessionId);
  if (pending && (!agent.hasUsageData || isCarriedEstimate(agent))) {
    seedManagerUsage(sessionId, pending);
  }
  const live = pendingManagerLiveUsage.get(sessionId);
  pendingManagerLiveUsage.delete(sessionId);
  if (live) updateUsage(sessionId, MANAGER_ID, live);
  rememberManagerContext(agent);
  commitAgents();
}

/** Apply a model-preview response only while its provider/model is still the
 *  active selection. Missing telemetry is a discovery gap, not a revocation
 *  of a reading already verified for this same session/provider/model.
 *
 *  A preview is a request/response snapshot, so it can resolve AFTER a newer
 *  authoritative `stream.usage` event. Applying it then rolled the meter
 *  backwards to a stale number, or blanked it via `clearManagerUsage` when the
 *  snapshot no longer matched the (now advanced) conversation boundary. The
 *  composer already guards selection changes with a generation counter, but a
 *  delayed response for an UNCHANGED selection sailed straight through. Record
 *  the occupancy revision the request was issued against and refuse to apply
 *  anything older. */
export function applyManagerContextPreview(
  sessionId: string,
  provider: string,
  model: string,
  usage: ManagerContextPreview | undefined,
): boolean {
  const agent = getAgent(sessionId, MANAGER_ID);
  if (
    !agent ||
    !managerContextSelections.has(sessionId) ||
    agent.identity.provider !== provider ||
    agent.identity.model !== model ||
    (usage?.provider !== undefined && usage.provider !== provider) ||
    (usage?.model !== undefined && usage.model !== model)
  ) {
    return false;
  }

  // A newer authoritative measurement landed while this request was in flight.
  if (sessionUsageRevision(sessionId) !== managerPreviewRevisions.get(sessionId)) return false;

  if (usage?.contextKnown && usage.contextWindow && usage.contextWindow > 0) {
    agent.contextMax = usage.contextWindow;
    agent.contextKnown = true;
  }

  // A preview can carry a prior route's categories or estimate the transcript
  // alone. Neither is allowed to replace a report from the selected route.
  const weakEstimate = usage?.estimated === true && !usage.breakdown;
  const carried = usage?.carried === true || weakEstimate;
  if (
    usage?.usageKnown === true &&
    typeof usage.used === 'number' &&
    !(carried && agent.hasUsageData && !isCarriedEstimate(agent)) &&
    !(weakEstimate && agent.hasUsageData && agent.tokensUsed >= Math.max(0, usage.used))
  ) {
    const rawUsed = Math.max(0, usage.used);
    const windowSize = agent.contextKnown ? agent.contextMax : 0;
    agent.tokensUsed = !carried && windowSize > 0 ? Math.min(rawUsed, windowSize) : rawUsed;
    agent.hasUsageData = true;
    agent.usageEstimated =
      carried || usage.estimated === true || (windowSize > 0 && rawUsed > windowSize);
    agent.contextBreakdown = usage.breakdown;
    agent.cachedInputTokens = carried ? undefined : Math.max(0, usage.cachedInputTokens ?? 0);
    agent.cacheWriteInputTokens = undefined;
    agent.estimatedCostUsd = undefined;
    agent.cacheSavingsUsd = undefined;
    // An estimate is not a measurement: it must not lock out the saved
    // snapshot that the history request is still fetching.
    setCarriedEstimate(agent, carried);
    if (!carried) bumpManagerUsage(sessionId);
  }
  managerPreviewRevisions.set(sessionId, sessionUsageRevision(sessionId));
  rememberManagerContext(agent);
  commitAgents();
  return true;
}

export function clearManagerContextPreview(sessionId: string) {
  const agent = ensureAgent(sessionId, MANAGER_ID);
  if (!agent) return;
  managerContextSelections.delete(sessionId);
  managerPreviewRevisions.delete(sessionId);
  sessionManagerContext.delete(sessionId);
  forgetPersistedManagerContext(sessionId);
  pendingManagerUsage.delete(sessionId);
  pendingManagerLiveUsage.delete(sessionId);
  agent.contextMax = 0;
  agent.contextKnown = false;
  clearManagerUsage(agent);
  bumpManagerUsage(sessionId);
  commitAgents();
}

/**
 * Invalidate the occupancy measurement after the conversation branch changes.
 * Keep the selected model and its known window, but never display usage that
 * was measured against a response which is no longer in the active context.
 */
export function invalidateManagerContextUsage(sessionId: string) {
  pendingManagerUsage.delete(sessionId);
  pendingManagerLiveUsage.delete(sessionId);
  // The device snapshot was measured against the discarded branch.
  forgetPersistedManagerContext(sessionId);
  const cached = sessionManagerContext.get(sessionId);
  if (cached) {
    cached.tokensUsed = 0;
    cached.hasUsageData = false;
    cached.usageEstimated = false;
    cached.contextBreakdown = undefined;
    cached.cachedInputTokens = undefined;
    cached.cacheWriteInputTokens = undefined;
    cached.estimatedCostUsd = undefined;
    cached.cacheSavingsUsd = undefined;
  }
  const agent = getAgent(sessionId, MANAGER_ID);
  if (!agent) return;
  clearManagerUsage(agent);
  bumpManagerUsage(sessionId);
  managerPreviewRevisions.set(sessionId, sessionUsageRevision(sessionId));
  commitAgents();
}

/** Legacy window-only update. New model selections should use
 *  beginManagerContextPreview so provider/model provenance is retained. */
export function setManagerContextWindow(sessionId: string, contextWindow?: number) {
  const agent = ensureAgent(sessionId, MANAGER_ID);
  if (!agent) return;
  if (contextWindow && contextWindow > 0) {
    agent.contextMax = contextWindow;
    agent.contextKnown = true;
  } else {
    // Unknown window for the new model: show "window unknown", not the stale max.
    agent.contextKnown = false;
    agent.contextMax = 0;
  }
  commitAgents();
}

export function completeAgent(sessionId: string, agentId: string) {
  const agent = ensureAgent(sessionId, agentId);
  if (agent) {
    applyStatus(agent, 'done');
    commitAgents();
  }
}

export function clearAgentContent(sessionId: string, agentId: string) {
  const agent = getAgent(sessionId, agentId);
  if (agent) {
    agent.content = '';
    agent.thinking = '';
    agent.toolCalls = [];
    commitAgents();
  }
}

export function clearAgentStreamingState(sessionId: string, agentId: string) {
  const agent = ensureAgent(sessionId, agentId);
  if (agent) {
    agent.content = '';
    applyStatus(agent, 'idle');
    commitAgents();
  }
}

/** Bind the manager to a session without discarding an already-correct
 *  selection. Multiple mounted composers retain independent route authority;
 *  the feed activation handoff never clears another session's selection. */
export function bindManagerSession(sessionId: string) {
  if (!sessionId) return;
  // An existing chat manager already carries its own state; only a chat seen for
  // the first time is restored from its remembered context.
  if (agents.has(agentKey(sessionId, MANAGER_ID))) return;
  const manager = ensureAgent(sessionId, MANAGER_ID);
  if (!manager) return;
  restoreManagerContext(manager, sessionId);
  bumpManagerUsage(sessionId);
  commitAgents();
}

export function setManagerSessionId(sessionId: string) {
  if (!sessionId) return;
  // Creates the chat's manager record if it does not exist yet. Each chat owns its
  // own manager, so nothing is reassigned between chats here.
  ensureAgent(sessionId, MANAGER_ID);
}

export function removeAgent(sessionId: string, agentId: string) {
  if (agentId === MANAGER_ID) return;
  clearAgentToolCalls(sessionId, agentId);
  const key = agentKey(sessionId, agentId);
  const agent = agents.get(key);
  if (!agent) return;
  // The card is gone, so its transcript is unreachable: release the buffered entries.
  if (agentThreadFeeds.delete(getAgentThreadKey(sessionId, agentId))) {
    scheduleAgentThreadVersion();
  }
  agents.delete(key);
  agents = new Map(agents);
}

function clearSessionAgentState(sessionId: string): void {
  clearAgentToolCalls(sessionId);
  sessionManagerContext.delete(sessionId);
  forgetPersistedManagerContext(sessionId);
  carriedManagerEstimates.delete(agentKey(sessionId, MANAGER_ID));
  pendingManagerUsage.delete(sessionId);
  pendingManagerLiveUsage.delete(sessionId);

  const threadPrefix = `${sessionId}:`;
  let threadsChanged = false;
  const nextThreadFeeds = new Map(agentThreadFeeds);
  for (const key of [...agentThreadFeeds.keys()]) {
    if (key.startsWith(threadPrefix)) {
      nextThreadFeeds.delete(key);
      threadsChanged = true;
    }
  }
  if (threadsChanged) agentThreadFeeds = nextThreadFeeds;
  let queuesChanged = false;
  const nextSteeringQueues = new Map(agentSteeringQueues);
  for (const key of [...agentSteeringQueues.keys()]) {
    if (key.startsWith(threadPrefix)) {
      nextSteeringQueues.delete(key);
      queuesChanged = true;
    }
  }
  if (queuesChanged) agentSteeringQueues = nextSteeringQueues;
  for (const [key, target] of [...threadStreamTargets]) {
    if (target.sessionId === sessionId) threadStreamTargets.delete(key);
  }
  for (const key of [...closedThreadTurns]) {
    if (key.startsWith(threadPrefix)) closedThreadTurns.delete(key);
  }

  managerContextSelections.delete(sessionId);
  managerPreviewRevisions.delete(sessionId);
  managerSessionRevisions.delete(sessionId);

  // Every record for the removed chat, the manager included, is dropped in one pass.
  let agentsChanged = false;
  for (const [key, agent] of [...agents]) {
    if (agent.sessionId === sessionId) {
      agents.delete(key);
      agentsChanged = true;
    }
  }
  if (agentsChanged) managerOccupancyRevision++;

  if (threadsChanged) scheduleAgentThreadVersion();
  if (threadsChanged || agentsChanged) {
    agents = new Map(agents);
  }
}

onSessionRemoved((sessionId) => {
  sessionRemovalGeneration++;
  clearSessionAgentState(sessionId);
});
onSessionsRemoved((sessionIds) => {
  sessionRemovalGeneration++;
  for (const sessionId of sessionIds) clearSessionAgentState(sessionId);
});

/** Close only the rail card. Keep the identity and thread so the manager's
 * delegation card can reopen this agent after the user closes the rail tile. */
export function closeAgentCard(sessionId: string, agentId: string): void {
  if (agentId === MANAGER_ID) return;
  const agent = getAgent(sessionId, agentId);
  if (!agent || agent.closed) return;
  agent.closed = true;
  commitAgents();
}

export function reopenAgentCard(sessionId: string, agentId: string): void {
  const agent = getAgent(sessionId, agentId);
  if (!agent || !agent.closed) return;
  agent.closed = false;
  commitAgents();
}

/**
 * Drop the agent cards that are not worth carrying across a chat switch.
 *
 * Two different reasons an agent is kept:
 *
 * - Still running. Wiping another session's live agent would kill its busy
 *   indicator and orphan the stream events still arriving for it.
 * - Belonging to the session being opened. Its completed workers must survive:
 *   this runs from activateSessionFeed()/loadSessionMessages(), which race
 *   loadAgentThreads() on every switch. Keeping only live agents here meant a
 *   worker that had already finished was deleted the instant you changed chats,
 *   so it could never be reviewed or closed. That also contradicted
 *   terminalizeSessionSubAgents(), which deliberately preserves records so
 *   finished work stays inspectable.
 *
 * Finished agents of *other* sessions are still dropped; they come back from
 * the durable thread list when that session is opened, so nothing is lost and
 * the map stays bounded by the open session plus whatever is live elsewhere.
 */
export function clearNonManagerAgents(activeSessionId: string) {
  const next = new Map<string, AgentState>();
  for (const [key, a] of agents) {
    if (a.identity.id === MANAGER_ID) {
      if (a.sessionId === activeSessionId) {
        next.set(key, reactiveAgent({ ...a, content: '', thinking: '', toolCalls: [] }));
      } else if (isActiveStatus(a.status)) {
        // A background chat's manager that is still running keeps its stream.
        next.set(key, a);
      }
    } else if (isActiveStatus(a.status) || a.sessionId === activeSessionId) {
      next.set(key, a);
    }
  }
  agents = next;

  // Completed worker cards are dropped when leaving a chat; their transcripts are
  // released and reloaded when the chat is opened again. Manager lanes are kept.
  const retainedWorkerKeys = new Set<string>();
  for (const a of next.values()) {
    if (a.identity.id !== MANAGER_ID && a.sessionId) {
      retainedWorkerKeys.add(getAgentThreadKey(a.sessionId, a.identity.id));
    }
  }
  let threadStateChanged = false;
  const nextThreadFeeds = new Map(agentThreadFeeds);
  for (const key of nextThreadFeeds.keys()) {
    const agentId = key.slice(key.lastIndexOf(':') + 1);
    if (agentId !== MANAGER_ID && !retainedWorkerKeys.has(key)) {
      nextThreadFeeds.delete(key);
      threadStateChanged = true;
    }
  }
  if (threadStateChanged) agentThreadFeeds = nextThreadFeeds;

  const nextSteeringQueues = new Map(agentSteeringQueues);
  for (const key of nextSteeringQueues.keys()) {
    if (!retainedWorkerKeys.has(key)) {
      nextSteeringQueues.delete(key);
      threadStateChanged = true;
    }
  }
  if (threadStateChanged) agentSteeringQueues = nextSteeringQueues;

  for (const [key, target] of [...threadStreamTargets]) {
    const threadKey = getAgentThreadKey(target.sessionId, target.agentId);
    if (target.agentId !== MANAGER_ID && !retainedWorkerKeys.has(threadKey)) {
      threadStreamTargets.delete(key);
      threadStateChanged = true;
    }
  }
  for (const key of [...closedThreadTurns]) {
    const agentId = key.slice(key.lastIndexOf(':') + 1);
    if (agentId !== MANAGER_ID && !retainedWorkerKeys.has(key)) {
      closedThreadTurns.delete(key);
      threadStateChanged = true;
    }
  }
  if (threadStateChanged) scheduleAgentThreadVersion();
}

/** Mark all agents for this session as done (optimistic UI when user clicks Stop). */
export function markSessionAgentsStopped(sessionId: string) {
  let changed = false;
  for (const a of agents.values()) {
    if (a.sessionId === sessionId && a.status !== 'idle' && a.status !== 'done') {
      applyStatus(a, 'done');
      if (a.identity.role !== 'manager') a.stopReason = 'cancelled';
      changed = true;
    }
  }
  if (changed) commitAgents();
}

/** Thread-feed mirror of the feed store's finalizeThinking: freeze any live
 *  reasoning timers in per-agent thread feeds. Thread entries carry their own
 *  thinkingStartedAt/durationMs copies, so finalizing only the main feed
 *  leaves drill-down timers ticking `Date.now() - thinkingStartedAt` forever
 *  when a terminal event never arrives for that agent.
 *
 *  `endedAt` must be a server timestamp, differenced against the
 *  server-sourced `thinkingStartedAt`. Pass null when no such event exists
 *  (Stop, or a run that simply went quiet): the block then freezes at the last
 *  server timestamp observed for it instead of at the client clock, which
 *  would report the distance between the two machines' clocks as reasoning
 *  time. */
export function finalizeThreadThinking(
  sessionId: string,
  agentId?: string,
  endedAt: number | null = null,
  stop?: import('@koryphaios/shared').StreamThinkingStopPayload,
) {
  if (!sessionId) return;
  let changed = false;
  const prefix = `${sessionId}:`;
  for (const [key, entries] of agentThreadFeeds) {
    if (!key.startsWith(prefix)) continue;
    for (const e of entries) {
      if (e.type === 'thinking' && !e.thinkingFinalized && (!agentId || e.agentId === agentId)) {
        if (e.thinkingStartedAt !== undefined) {
          const serverEnd = endedAt ?? e.timestamp;
          // Keep the duration the live deltas already measured (last reasoning
          // token, not this later action); only a block that never recorded one
          // falls back to the sealing timestamp.
          e.durationMs ??= frozenThinkingDuration(undefined, e.thinkingStartedAt, serverEnd);
        }
        if (stop) applyReasoningStopEvidence(e, stop);
        e.thinkingFinalized = true;
        changed = true;
      }
    }
  }
  if (changed) scheduleAgentThreadVersion();
}

function recordThreadReasoningUsage(
  sessionId: string,
  usage: import('@koryphaios/shared').StreamThinkingUsagePayload,
): boolean {
  const entries = agentThreadFeeds.get(getAgentThreadKey(sessionId, usage.agentId));
  if (!entries || !applyReasoningUsageToRows(entries, usage)) return false;
  scheduleAgentThreadVersion();
  return true;
}

/**
 * Resolve non-manager cards left visually active after an authoritative
 * terminal SessionRun projection. The run aggregate is the only source that
 * may make this call; keeping the agent records (and their thread/output)
 * lets users still inspect completed work while removing a false spinner.
 */
export function terminalizeSessionSubAgents(
  sessionId: string,
  terminalPhase: SessionRunTerminalPhase,
): number {
  if (!sessionId) return 0;
  // A cancellation is terminal but not a worker execution failure. Failed
  // and restart-interrupted runs use error so the card remains truthful.
  const terminalStatus: AgentStatus = terminalPhase === 'error' ? 'error' : 'done';
  let changed = 0;
  for (const [agentId, agent] of agents) {
    if (
      agentId === 'kory-manager' ||
      agent.identity.role === 'manager' ||
      agent.sessionId !== sessionId ||
      TERMINAL_AGENT_STATUSES.has(agent.status)
    ) {
      continue;
    }
    applyStatus(agent, terminalStatus);
    if (terminalPhase === 'cancelled') agent.stopReason = 'cancelled';
    changed++;
  }
  if (changed) commitAgents();
  return changed;
}

/** Mark a single agent as done (optimistic UI when user cancels one worker). */
export function markAgentStopped(sessionId: string, agentId: string) {
  clearAgentToolCalls(sessionId, agentId);
  const agent = getAgent(sessionId, agentId);
  if (agent && agent.status !== 'idle' && agent.status !== 'done') {
    applyStatus(agent, 'done');
    agent.stopReason = 'cancelled';
    agents = new Map(agents);
  }
}

// ─── Derived State ───────────────────────────────────────────────────────────

function isActiveStatus(status: AgentStatus | undefined): boolean {
  // 'waiting' = parked on a background process / user input — the composer
  // shows a Waiting state instead of Stop, and sending is allowed.
  return !!status && status !== 'idle' && status !== 'done' && status !== 'waiting';
}

export function getManagerStatus(): AgentStatus {
  // Per-session status tracking is now owned by runStateStore. The shared
  // manager entry's sessionId flips across chats, so we can't trust it.
  return runStateStore.getAgentStatusForSession(sessionStore.activeSessionId);
}

/** Returns the manager status for a specific session (not just the active
 *  one). Used by the sidebar to show reasoning/thinking indicators on all
 *  sessions, not just the currently selected one. */
export function getManagerStatusForSession(sessionId: string | null | undefined): AgentStatus {
  return runStateStore.getAgentStatusForSession(sessionId);
}

/** Statuses of the session's non-manager (worker) agents.
 *
 *  The manager's per-session status is owned by runStateStore, so it is
 *  reported by getManagerStatusForSession instead. Workers live here, keyed by
 *  their own sessionId — the sidebar's status filter needs both to count a
 *  session as running/failed/waiting rather than only its manager. */
export function getAgentStatusesForSession(sessionId: string | null | undefined): AgentStatus[] {
  if (!sessionId) return [];
  const statuses: AgentStatus[] = [];
  for (const a of agents.values()) {
    if (a.identity.id === 'kory-manager' || a.identity.role === 'manager') continue;
    if (a.sessionId === sessionId && a.status) statuses.push(a.status);
  }
  return statuses;
}

/** True when the session's manager is parked waiting (background terminal or
 *  a question to the user) — the composer shows the Waiting button state. */
export function isSessionWaiting(sessionId: string | null | undefined): boolean {
  return runStateStore.isWaiting(sessionId);
}

export function isSessionRunning(sessionId: string): boolean {
  return runStateStore.isRunning(sessionId);
}

export function getContextUsage(sessionId = sessionStore.activeSessionId): {
  used: number;
  max: number;
  percent: number;
  isReliable: boolean;
  reason?: string;
  estimated?: boolean;
  breakdown?: ContextBreakdown;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  estimatedCostUsd?: number;
  cacheSavingsUsd?: number;
  provider?: string;
  /** The CLI reported only a cumulative turn total, so its runtime overhead
   *  was capped at `harnessCap` and `used` lowered to match. */
  harnessCapped?: boolean;
  harnessCap?: number;
  /** Occupancy is a local estimate (carried across a model switch, or this
   *  device's last reading) awaiting the selected route's first report. */
  carried?: boolean;
} {
  const sessionManager = getAgent(sessionId, MANAGER_ID);

  if (!sessionManager?.hasUsageData) {
    return {
      used: 0,
      max: sessionManager?.contextKnown ? Math.max(0, sessionManager.contextMax) : 0,
      percent: 0,
      isReliable: false,
      reason: 'usage_unknown',
      provider: sessionManager?.identity.provider,
    };
  }
  // The bar is the manager conversation's context window. A worker or critic
  // has a separate provider call and must never take over merely because it is
  // the only agent with usage while the selected manager awaits a fresh report.
  const agent = sessionManager;
  const estimated = agent.usageEstimated || agent.identity.provider === 'antigravity';
  // A cumulative CLI total counts the shared prefix once per internal request;
  // bound its runtime-overhead remainder by what Kory itself measured.
  const bounded = boundOpaqueCumulativeOccupancy(
    agent.contextBreakdown,
    agent.tokensUsed,
    agent.identity.provider,
    estimated,
  );
  const boundFields = {
    ...(bounded.harnessCapped ? { harnessCapped: true, harnessCap: bounded.harnessCap } : {}),
    ...(isCarriedEstimate(agent) ? { carried: true } : {}),
  };
  if (!agent.contextKnown || agent.contextMax <= 0) {
    // Window size unknown — still report real usage so the bar never lies by
    // omission; the UI shows tokens-used with an "unknown window" treatment.
    return {
      used: Math.max(0, bounded.used),
      max: 0,
      percent: 0,
      isReliable: false,
      reason: 'context_unknown',
      estimated,
      breakdown: agent.contextBreakdown,
      cachedInputTokens: agent.cachedInputTokens,
      cacheWriteInputTokens: agent.cacheWriteInputTokens,
      estimatedCostUsd: agent.estimatedCostUsd,
      cacheSavingsUsd: agent.cacheSavingsUsd,
      provider: agent.identity.provider,
      ...boundFields,
    };
  }

  const max = agent.contextMax;
  const used = Math.max(0, Math.min(bounded.used, max));
  const percent = Math.min(100, Math.round((used / max) * 100));
  return {
    used,
    max,
    percent,
    isReliable: true,
    // Older saved Antigravity receipts predate the turn-total estimate flag.
    // They still cannot establish exact live occupancy after a reload.
    estimated,
    breakdown: agent.contextBreakdown,
    cachedInputTokens: agent.cachedInputTokens,
    cacheWriteInputTokens: agent.cacheWriteInputTokens,
    estimatedCostUsd: agent.estimatedCostUsd,
    cacheSavingsUsd: agent.cacheSavingsUsd,
    provider: agent.identity.provider,
    ...boundFields,
  };
}

// ─── API Loading ─────────────────────────────────────────────────────────────

async function loadAgentThreads(sessionId: string): Promise<void> {
  if (!sessionId) return;
  const removalGeneration = sessionRemovalGeneration;
  try {
    const res = await apiFetch(apiUrl(`/api/agent/threads/${sessionId}`));
    const data = await parseJsonResponse<{
      ok?: boolean;
      data?: Array<{
        agent: AgentIdentity;
        status: AgentStatus;
        updatedAt?: number;
        task?: string;
        lastMessage?: string;
      }>;
    }>(res);
    if (!res.ok || data?.ok === false || !Array.isArray(data?.data)) return;

    // Agent identities are held in a shared map (not one map per chat). A slow
    // response for the previously viewed chat must never replace the manager
    // or worker identities belonging to the chat now on screen.
    if (
      sessionRemovalGeneration !== removalGeneration ||
      sessionStore.activeSessionId !== sessionId
    )
      return;

    for (const thread of data.data) {
      const key = agentKey(sessionId, thread.agent.id);
      const existing = agents.get(key);
      const selectedManager =
        thread.agent.id === 'kory-manager' ? managerContextSelections.get(sessionId) : undefined;
      const backendStatusIsCurrent =
        !existing ||
        typeof thread.updatedAt !== 'number' ||
        typeof existing.updatedAt !== 'number' ||
        thread.updatedAt >= existing.updatedAt;
      const effectiveStatus = backendStatusIsCurrent
        ? thread.status
        : (existing?.status ?? thread.status);
      const restoreFinishedResult =
        backendStatusIsCurrent &&
        TERMINAL_AGENT_STATUSES.has(effectiveStatus) &&
        Boolean(thread.lastMessage);
      agents.set(
        key,
        reactiveAgent({
          ...existing,
          // Thread identity describes the last persisted run. The composer
          // owns the current manager route, including before the next run.
          identity: selectedManager
            ? {
                ...thread.agent,
                provider: selectedManager.provider as AgentIdentity['provider'],
                model: selectedManager.model,
              }
            : thread.agent,
          status: effectiveStatus,
          statusDetail: effectiveStatus === 'waiting' ? existing?.statusDetail : undefined,
          updatedAt: backendStatusIsCurrent
            ? (thread.updatedAt ?? existing?.updatedAt)
            : existing?.updatedAt,
          content: restoreFinishedResult
            ? (thread.lastMessage ?? '')
            : existing?.content || thread.lastMessage || '',
          thinking: existing?.thinking ?? '',
          toolCalls: existing?.toolCalls ?? [],
          task: existing?.task || thread.task || '',
          tokensUsed: existing?.tokensUsed ?? 0,
          contextMax: existing?.contextMax ?? 0,
          contextKnown: existing?.contextKnown ?? false,
          hasUsageData: existing?.hasUsageData ?? false,
          usageEstimated: existing?.usageEstimated ?? false,
          sessionId,
        }),
      );
      const threadKey = getAgentThreadKey(sessionId, thread.agent.id);
      if (!agentThreadFeeds.has(threadKey)) {
        setAgentThreadFeed(sessionId, thread.agent.id, []);
      }
    }
    if (data.data.length > 0) commitAgents();
  } catch (error) {
    if (import.meta.env.DEV) console.warn('Failed to load agent threads', error);
  }
}

async function loadAgentThreadMessages(sessionId: string, agentId: string): Promise<void> {
  if (!sessionId || !agentId) return;
  const removalGeneration = sessionRemovalGeneration;
  try {
    await feedStore.loadFeedPersistence(sessionId);
    const res = await apiFetch(
      apiUrl(`/api/agent/${agentId}/thread?sessionId=${encodeURIComponent(sessionId)}`),
    );
    const data = await parseJsonResponse<{
      ok?: boolean;
      data?: Array<{
        id: string;
        role: 'manager' | 'user' | 'assistant';
        content: string;
        createdAt: number;
      }>;
    }>(res);
    if (
      !res.ok ||
      data?.ok === false ||
      !Array.isArray(data?.data) ||
      sessionRemovalGeneration !== removalGeneration
    )
      return;
    const key = getAgentThreadKey(sessionId, agentId);
    let merged = agentThreadFeeds.get(key) ?? [];
    for (const entry of data.data) {
      merged = mergeDurableThreadEntryInto(merged, sessionId, agentId, entry);
    }
    setAgentThreadFeed(sessionId, agentId, feedStore.visibleEntriesForSession(sessionId, merged));
  } catch (error) {
    if (import.meta.env.DEV) console.warn('Failed to load agent thread messages', error);
  }
}

/** Reapply durable view tombstones after a thread action changes visibility. */
function applySessionFeedVisibility(sessionId: string): void {
  const prefix = `${sessionId}:`;
  let changed = false;
  for (const [key, entries] of agentThreadFeeds) {
    if (!key.startsWith(prefix)) continue;
    agentThreadFeeds.set(key, feedStore.visibleEntriesForSession(sessionId, entries));
    changed = true;
  }
  if (changed) scheduleAgentThreadVersion();
}

function steeringKey(sessionId: string, agentId: string): string {
  return `${sessionId}:${agentId}`;
}

function setAgentSteeringQueue(
  sessionId: string,
  agentId: string,
  commands: AgentSteeringCommand[] | undefined,
  metadata?: Partial<Omit<SteeringSnapshot, 'commands'>>,
): boolean {
  if (!sessionId || !agentId) return false;
  const key = steeringKey(sessionId, agentId);
  const current = agentSteeringQueues.get(key);
  const observedRevision = metadata?.revision;
  const revision =
    typeof observedRevision === 'number' &&
    Number.isSafeInteger(observedRevision) &&
    observedRevision >= 0
      ? observedRevision
      : undefined;
  if (current?.revision !== undefined && (revision === undefined || revision < current.revision)) {
    return false;
  }
  agentSteeringQueues = new Map(agentSteeringQueues).set(key, {
    commands: Array.isArray(commands)
      ? commands.filter(
          (command) => command?.sessionId === sessionId && command.agentId === agentId,
        )
      : [],
    paused: metadata?.paused ?? false,
    revision,
    activeRunId: metadata?.activeRunId,
  });
  return true;
}

function getSteeringSnapshot(sessionId: string, agentId: string): SteeringSnapshot {
  return agentSteeringQueues.get(steeringKey(sessionId, agentId)) ?? EMPTY_STEERING_SNAPSHOT;
}

function getAgentSteeringQueue(sessionId: string, agentId: string): AgentSteeringCommand[] {
  return getSteeringSnapshot(sessionId, agentId).commands;
}

interface SteeringResponse extends Partial<Omit<SteeringSnapshot, 'commands'>> {
  ok?: boolean;
  data?: AgentSteeringCommand[];
  error?: string;
  unavailableWorkerIds?: string[];
}

function steeringPath(agentId: string): string {
  return `/api/agent/${encodeURIComponent(agentId)}/steering`;
}

async function loadAgentSteeringQueue(sessionId: string, agentId: string): Promise<string[]> {
  const removalGeneration = sessionRemovalGeneration;
  const current = getSteeringSnapshot(sessionId, agentId);
  const query = new URLSearchParams({ sessionId });
  const response = await apiFetch(apiUrl(`${steeringPath(agentId)}?${query}`), {
    headers: { 'X-Koryphaios-Session': sessionId },
  });
  const data = await parseJsonResponse<SteeringResponse>(response);
  if (!response.ok || data.ok === false)
    throw new Error(data.error ?? 'Steering queue could not be loaded.');
  if (sessionRemovalGeneration !== removalGeneration) return [];
  const latest = getSteeringSnapshot(sessionId, agentId);
  if (current === latest || (data.revision ?? -1) > (latest.revision ?? -1)) {
    setAgentSteeringQueue(sessionId, agentId, data.data, data);
  }
  // Worker discovery has no relationship to the manager's queue revision.
  if (agentId !== MANAGER_ID || !Array.isArray(data.unavailableWorkerIds)) return [];
  const ids = [
    ...new Set(
      data.unavailableWorkerIds.filter((id) => typeof id === 'string' && id && id !== MANAGER_ID),
    ),
  ];
  const target = deviceRouting.targetForSession(sessionId);
  return target ? ids.map((id) => mapDeviceSessionIds({ agentId: id }, target, true).agentId) : ids;
}

async function mutateSteering(
  sessionId: string,
  agentId: string,
  suffix: string,
  method: 'POST' | 'PATCH' | 'DELETE',
  body: Record<string, unknown> = {},
  expectedRevision = getSteeringSnapshot(sessionId, agentId).revision,
  providerModelHint?: string,
): Promise<AgentSteeringCommand[]> {
  const removalGeneration = sessionRemovalGeneration;
  const current = getSteeringSnapshot(sessionId, agentId);
  let url = `${steeringPath(agentId)}${suffix}`;
  const headers = {
    'X-Koryphaios-Session': sessionId,
    ...(providerModelHint
      ? { 'X-Koryphaios-Provider-Model': encodeURIComponent(providerModelHint) }
      : {}),
  };
  let init: RequestInit = { method, headers };
  if (method === 'DELETE') {
    const query = new URLSearchParams({ sessionId });
    if (expectedRevision !== undefined) query.set('expectedRevision', String(expectedRevision));
    url += `?${query}`;
  } else {
    init = {
      method,
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, expectedRevision, ...body }),
    };
  }
  const response = await apiFetch(apiUrl(url), init);
  const data = await parseJsonResponse<SteeringResponse>(response);
  if (sessionRemovalGeneration === removalGeneration) {
    const latest = getSteeringSnapshot(sessionId, agentId);
    if (data.data && (latest === current || (data.revision ?? -1) > (latest.revision ?? -1))) {
      setAgentSteeringQueue(sessionId, agentId, data.data, data);
    } else if (response.status === 409) {
      await loadAgentSteeringQueue(sessionId, agentId).catch(() => undefined);
    }
  }
  if (!response.ok || data.ok === false) {
    throw new Error(data.error ?? 'The message queue could not be updated.');
  }
  return getAgentSteeringQueue(sessionId, agentId);
}

function editAgentSteering(
  sessionId: string,
  agentId: string,
  commandId: string,
  content: string,
  expectedRevision?: number,
) {
  return mutateSteering(
    sessionId,
    agentId,
    `/${encodeURIComponent(commandId)}`,
    'PATCH',
    { content },
    expectedRevision,
  );
}

function deleteAgentSteering(sessionId: string, agentId: string, commandId: string) {
  return mutateSteering(sessionId, agentId, `/${encodeURIComponent(commandId)}`, 'DELETE');
}

function reorderAgentSteering(
  sessionId: string,
  agentId: string,
  commandId: string,
  beforeId: string | null,
  expectedRevision?: number,
) {
  return mutateSteering(
    sessionId,
    agentId,
    '/reorder',
    'POST',
    { commandId, beforeId },
    expectedRevision,
  );
}

function sendAgentSteeringNow(sessionId: string, agentId: string, commandId: string) {
  return mutateSteering(sessionId, agentId, `/${encodeURIComponent(commandId)}/send-now`, 'POST', {
    expectedRunId:
      (agentId === 'kory-manager' ? runStateStore.getRunId(sessionId) : undefined) ??
      getSteeringSnapshot(sessionId, agentId).activeRunId,
  });
}

function retrySteering(sessionId: string, agentId: string, commandId: string) {
  const command = getAgentSteeringQueue(sessionId, agentId).find((entry) => entry.id === commandId);
  return mutateSteering(
    sessionId,
    agentId,
    `/${encodeURIComponent(commandId)}/retry`,
    'POST',
    {},
    undefined,
    command?.model,
  );
}

function dismissSteering(sessionId: string, agentId: string, commandId: string, revision?: number) {
  return mutateSteering(
    sessionId,
    agentId,
    `/${encodeURIComponent(commandId)}/dismiss`,
    'POST',
    {},
    revision,
  );
}

function pauseSteering(sessionId: string, agentId: string) {
  return mutateSteering(sessionId, agentId, '/pause', 'POST');
}

function resumeSteering(sessionId: string, agentId: string) {
  return mutateSteering(sessionId, agentId, '/resume', 'POST');
}

function clearSteering(sessionId: string, agentId: string, expectedRevision?: number) {
  return mutateSteering(sessionId, agentId, '/clear', 'POST', {}, expectedRevision);
}

function removeAgentSteeringQueue(sessionId: string): void {
  const next = new Map(agentSteeringQueues);
  for (const key of next.keys()) if (key.startsWith(`${sessionId}:`)) next.delete(key);
  agentSteeringQueues = next;
}

// ─── Exported Store ─────────────────────────────────────────────────────────

export const agentStore = {
  get managerUsageRevision() {
    return managerOccupancyRevision;
  },
  /** Keyed by agentKey(sessionId, agentId). Read a chat's record with getAgent. */
  get agents() {
    return agents;
  },
  get agentList() {
    return [...agents.values()];
  },
  agentKey,
  getAgent,
  getSessionAgents,
  get agentThreadVersion() {
    return agentThreadVersion;
  },
  getManagerStatus,
  getManagerStatusForSession,
  getAgentStatusesForSession,
  isSessionRunning,
  isSessionWaiting,
  getContextUsage,
  spawnAgent,
  updateAgentStatus,
  updateAgentControls,
  appendAgentContent,
  appendAgentThinking,
  addToolCall,
  updateUsage,
  completeAgent,
  clearAgentContent,
  clearAgentStreamingState,
  discardThreadDraft,
  setManagerSessionId,
  bindManagerSession,
  removeAgent,
  clearNonManagerAgents,
  markSessionAgentsStopped,
  finalizeThreadThinking,
  recordThreadReasoningUsage,
  terminalizeSessionSubAgents,
  markAgentStopped,
  seedManagerUsage,
  beginManagerContextPreview,
  applyManagerContextPreview,
  clearManagerContextPreview,
  invalidateManagerContextUsage,
  setManagerContextWindow,
  getAgentThreadKey,
  setAgentThreadFeed,
  upsertAgentThreadEntry,
  accumulateAgentThreadEntry,
  closeAgentThreadTurn,
  completeAgentThreadEntry,
  mergeAgentThreadEntry,
  getAgentFeedLabel,
  getAgentThreadEntries,
  getAgentThreadFeed,
  ensureAgentThreadFeed,
  closeAgentCard,
  reopenAgentCard,
  loadAgentThreads,
  loadAgentThreadMessages,
  applySessionFeedVisibility,
  getAgentSteeringQueue,
  getSteeringSnapshot,
  noteAgentToolCall,
  noteAgentToolResult,
  isAgentToolInvocationLive,
  clearAgentToolCalls,
  getAgentCurrentTool,
  setAgentSteeringQueue,
  loadAgentSteeringQueue,
  editAgentSteering,
  deleteAgentSteering,
  reorderAgentSteering,
  sendAgentSteeringNow,
  retrySteering,
  dismissSteering,
  pauseSteering,
  resumeSteering,
  clearSteering,
  removeAgentSteeringQueue,
};
